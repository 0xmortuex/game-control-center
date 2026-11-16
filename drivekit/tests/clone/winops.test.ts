import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { planClone } from '../../src/engine/clone/plan'
import { BufferDevice } from '../../src/engine/device'
import { answerWorkerAuth, buildWorkerLauncher } from '../../src/main/modules/clone/launcher'
import { authProof, checkAuthProof } from '../../src/main/modules/clone/protocol'
import {
  diskOfAccessPath,
  expectEnv,
  isLocalHost,
  parseAccessPaths,
  parseDiskInfo,
  parseIdentities,
  parseTargetState,
  prepareScript,
  releaseScript,
  uncHost
} from '../../src/main/modules/clone/winops'
import { makeMbrWithLogical } from './fixtures'

describe('which disk holds an image (finding 4)', () => {
  const parts = parseAccessPaths(
    JSON.stringify([
      { DiskNumber: 0, AccessPaths: ['C:\\', '\\\\?\\Volume{aaaaaaaa-0000-0000-0000-000000000000}\\'] },
      { DiskNumber: 2, AccessPaths: ['C:\\mnt\\data\\', '\\\\?\\Volume{bbbbbbbb-0000-0000-0000-000000000000}\\'] },
      { DiskNumber: 3, AccessPaths: 'D:\\' },
      { DiskNumber: 1, AccessPaths: null }
    ])
  )

  it('resolves drive letters, folder mount points and volume GUID paths by the longest access path', () => {
    expect(diskOfAccessPath('C:\\images\\a.img', parts)).toBe(0)
    expect(diskOfAccessPath('c:\\MNT\\Data\\sub\\a.img', parts)).toBe(2)
    expect(diskOfAccessPath('C:\\mnt\\database.img', parts)).toBe(0)
    expect(diskOfAccessPath('\\\\?\\Volume{BBBBBBBB-0000-0000-0000-000000000000}\\a.img', parts)).toBe(2)
    expect(diskOfAccessPath('\\\\?\\D:\\a.img', parts)).toBe(3)
  })

  it('never answers "not on that disk" when it cannot tell', () => {
    expect(() => diskOfAccessPath('Q:\\a.img', parts)).toThrow(/Could not find which disk/)
    const spanned = [...parts, { disk: 5, paths: ['D:\\'] }]
    expect(() => diskOfAccessPath('D:\\a.img', spanned)).toThrow(/spans disks/)
    expect(() => parseAccessPaths('not json')).toThrow()
    expect(() => parseAccessPaths(JSON.stringify([{ DiskNumber: 'x', AccessPaths: [] }]))).toThrow()
    expect(() => parseAccessPaths(JSON.stringify({ DiskNumber: 1 }))).toThrow()
  })

  it('recognises UNC paths and those that point back at this computer', () => {
    expect(uncHost('\\\\localhost\\C$\\a.img')).toBe('localhost')
    expect(uncHost('\\\\?\\UNC\\nas\\share\\a.img')).toBe('nas')
    expect(uncHost('//nas/share/a.img')).toBe('nas')
    expect(uncHost('C:\\a.img')).toBeNull()
    expect(uncHost('\\\\?\\C:\\a.img')).toBeNull()
    expect(uncHost('\\\\?\\Volume{bbbbbbbb-0000-0000-0000-000000000000}\\a.img')).toBeNull()
    const me = { hostname: 'MYPC', addresses: ['192.168.1.5', 'fe80::1'] }
    for (const h of ['localhost', 'LOCALHOST', '127.0.0.1', '127.1.2.3', '::1', '[::1]', 'mypc', 'MyPC.corp.example', '192.168.1.5', 'localhost@SSL', 'fe80--1.ipv6-literal.net', '.']) {
      expect(isLocalHost(h, me, []), h).toBe(true)
    }
    expect(isLocalHost('alias', me, ['127.0.0.1'])).toBe(true)
    expect(isLocalHost('alias', me, ['192.168.1.5'])).toBe(true)
    expect(isLocalHost('nas', me, ['192.168.1.20'])).toBe(false)
    expect(isLocalHost('10.0.0.7', me, [])).toBe(false)
  })
})

describe('target scripts (findings 1, 6, 9)', () => {
  it('prepare checks the identity and the partition before Set-Disk and Clear-Disk, and reports the original state', () => {
    const s = prepareScript(2, true)
    const check = s.indexOf('-cne [string]$want.uniqueId')
    expect(check).toBeGreaterThan(0)
    expect(check).toBeLessThan(s.indexOf('Set-Disk'))
    expect(check).toBeLessThan(s.indexOf('Clear-Disk'))
    expect(s.indexOf('$want.range')).toBeLessThan(s.indexOf('Set-Disk'))
    expect(s.indexOf('$state =')).toBeLessThan(s.indexOf('Set-Disk'))
    expect(s.trim().split('\n').at(-1)).toBe('ConvertTo-Json -Compress $state')
    // Free text only reaches the script through the environment.
    expect(s).not.toMatch(/uid-/)
    expect(() => prepareScript(1000, true)).toThrow()
  })

  it('expectations travel as JSON, GUIDs without braces', () => {
    const e = JSON.parse(expectEnv({ identity: { uniqueId: "a'b\"c$(x)", guid: '{ABCDEF01-0000-0000-0000-000000000000}', signature: null, serial: null }, size: 10, sectorSize: 512, range: { offset: 1, length: 2 }, partGuid: '{11111111-2222-3333-4444-555555555555}' }))
    expect(e).toEqual({ uniqueId: "a'b\"c$(x)", guid: 'abcdef01-0000-0000-0000-000000000000', signature: '', serial: '', size: 10, sectorSize: 512, range: { offset: 1, length: 2 }, partGuid: '11111111-2222-3333-4444-555555555555' })
  })

  it('release restores only what was there before', () => {
    expect(releaseScript(2, { online: true, readOnly: false })).toMatch(/IsOffline \$false/)
    expect(releaseScript(2, { online: true, readOnly: false })).not.toMatch(/IsReadOnly/)
    const back = releaseScript(2, { online: false, readOnly: true })
    expect(back).not.toMatch(/IsOffline/)
    expect(back).toMatch(/IsReadOnly \$true/)
    expect(back.indexOf('-cne [string]$want.uniqueId')).toBeLessThan(back.indexOf('Set-Disk'))
    expect(parseTargetState('WARNING: x\n{"readOnly":true,"offline":false}\n')).toEqual({ readOnly: true, offline: false })
    expect(() => parseTargetState('')).toThrow()
  })

  it('parses identities from Get-Disk and Get-Partition', () => {
    const ids = parseIdentities(
      JSON.stringify({
        disks: [
          { Number: 1, Size: 100, LogicalSectorSize: 512, UniqueId: 'USBSTOR\\X', Guid: '{AAAAAAAA-0000-0000-0000-000000000000}', Signature: null, SerialNumber: '  S123  ' },
          { Number: 2, Size: 200, LogicalSectorSize: 4096, UniqueId: 'Y', Guid: '', Signature: 3735928559, SerialNumber: null }
        ],
        partitions: [{ DiskNumber: 1, PartitionNumber: 1, Offset: 1048576, Size: 50, Guid: '{BBBBBBBB-0000-0000-0000-000000000000}' }]
      })
    )
    expect(ids.get(1)).toEqual({ identity: { uniqueId: 'USBSTOR\\X', guid: '{aaaaaaaa-0000-0000-0000-000000000000}', signature: null, serial: 'S123' }, size: 100, sectorSize: 512, partitions: [{ number: 1, offset: 1048576, size: 50, guid: '{bbbbbbbb-0000-0000-0000-000000000000}' }] })
    expect(ids.get(2)!.identity).toEqual({ uniqueId: 'Y', guid: null, signature: 3735928559, serial: null })
    const info = parseDiskInfo(JSON.stringify({ Number: 2, FriendlyName: 'x', Size: 200, LogicalSectorSize: 4096, IsReadOnly: true, IsOffline: true, Style: 'MBR', UniqueId: 'Y', Guid: '', Signature: 3735928559 }))
    expect(info).toMatchObject({ isReadOnly: true, isOffline: true, identity: ids.get(2)!.identity })
  })
})

describe('worker launch and handshake (findings 3, 10)', () => {
  it('detects a declined UAC prompt by Win32 error 1223, not by English text', () => {
    const s = buildWorkerLauncher('C:\\app\\drivekit.exe', ['--drivekit-clone-worker', '\\\\.\\pipe\\drivekit-0', 'ab'])
    expect(s).toMatch(/NativeErrorCode -eq 1223\) \{ exit 1223 \}/)
    expect(s).not.toMatch(/cancel/i)
  })

  it('answers the worker only when its token is right, with an HMAC of its nonce', () => {
    const token = randomBytes(32)
    const nonce = randomBytes(32).toString('hex')
    const proof = answerWorkerAuth({ auth: token.toString('hex'), nonce }, token)
    expect(proof).toBe(authProof(token.toString('hex'), nonce))
    expect(checkAuthProof(proof, token.toString('hex'), nonce)).toBe(true)
    expect(checkAuthProof(proof, token.toString('hex'), randomBytes(32).toString('hex'))).toBe(false)
    expect(answerWorkerAuth({ auth: randomBytes(32).toString('hex'), nonce }, token)).toBeNull()
    expect(answerWorkerAuth({ auth: token.toString('hex') }, token)).toBeNull()
    expect(answerWorkerAuth({ auth: token.toString('hex'), nonce: 'xyz' }, token)).toBeNull()
  })
})

describe('used-space plans use the source sector size (finding 7)', () => {
  it('refuses an MBR disk with 4096-byte sectors in used mode, and plans it in sector mode', async () => {
    const { img } = makeMbrWithLogical()
    const dev = new BufferDevice(img)
    await expect(planClone(dev, 'used', img.length, { sectorSize: 4096 })).rejects.toThrow(/4096-byte sectors are not supported yet; use sector-by-sector/)
    expect((await planClone(dev, 'sector', img.length, { sectorSize: 4096 })).bytesToCopy).toBe(img.length)
    expect((await planClone(dev, 'used', img.length, { sectorSize: 512 })).mode).toBe('used')
  })
})
