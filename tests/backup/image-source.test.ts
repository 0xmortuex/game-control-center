import { randomBytes } from 'node:crypto'
import { duplexPair } from 'node:stream'
import { describe, expect, it } from 'vitest'
import type { BackupSetConfig } from '../../src/engine/backup'
import { BufferDevice, type BlockDevice } from '../../src/engine/device'
import { serveHelper } from '../../src/helper/core'
import { snapshotMethods } from '../../src/main/helper-entry'
import { openImageSource, type DiskReader, type SourceDeps } from '../../src/main/modules/backup/image-source'
import type { DiskFacts } from '../../src/main/modules/clone/protocol'
import { RemoteDevice } from '../../src/main/modules/clone/remote'
import type { WinDisk } from '../../src/main/windisks'
import { HelperClient } from '../../src/shared/client'

const MiB = 1024 * 1024
const ID = 'USBSTOR\\DISK&VEN_TEST&1'

/** 8 MiB disk: partition 1 at 1 MiB (2 MiB, C: NTFS), partition 2 at 4 MiB (3 MiB, no letter). */
function disk(over: Partial<WinDisk> = {}): WinDisk {
  return {
    number: 2,
    name: 'Test SSD',
    size: 8 * MiB,
    busType: 'NVMe',
    partitionStyle: 'GPT',
    sectorSize: 512,
    isSystem: false,
    isBoot: false,
    partitions: [
      { number: 1, offset: MiB, size: 2 * MiB, letter: 'C', label: 'Windows', fileSystem: 'NTFS', type: 'Basic' },
      { number: 2, offset: 4 * MiB, size: 3 * MiB, letter: null, label: null, fileSystem: null, type: 'Recovery' }
    ],
    ...over
  }
}

function facts(d: WinDisk, uniqueId = ID): Map<number, DiskFacts> {
  return new Map([
    [
      d.number,
      {
        identity: { uniqueId, guid: null, signature: null, serial: null },
        size: d.size,
        sectorSize: d.sectorSize,
        partitions: d.partitions.map((p) => ({ number: p.number, offset: p.offset, size: p.size, guid: null }))
      }
    ]
  ])
}

function set(partition: number | null): BackupSetConfig {
  return {
    id: '0123456789abcdef',
    name: 'Image',
    kind: 'image',
    image: { disk: 2, partition, uniqueId: ID, description: 'Disk 2' },
    sources: [],
    destination: 'E:\\Backups',
    mode: 'full',
    compression: true,
    encryption: false,
    excludes: [],
    retention: 0,
    schedule: null
  }
}

interface Fake {
  deps: SourceDeps
  log: string[]
  raw: Buffer
  shadow: Buffer
}

/** The raw disk and a snapshot of C: whose content differs (as a live volume would) but keeps the boot sector OEM id. */
function fake(d: WinDisk, opts: { uniqueId?: string; destDisk?: number | null; bitlocker?: boolean } = {}): Fake {
  const log: string[] = []
  const raw = randomBytes(d.size)
  const shadow = randomBytes(2 * MiB)
  raw.subarray(MiB + 3, MiB + 11).copy(shadow, 3)
  if (opts.bitlocker) shadow.write('NTFS    ', 3, 'latin1')
  if (opts.bitlocker) raw.write('-FVE-FS-', MiB + 3, 'latin1')
  const tracked = (dev: BlockDevice, name: string): BlockDevice => ({
    path: dev.path,
    size: dev.size,
    read: (o, l) => dev.read(o, l),
    close: async () => void log.push(`close ${name}`)
  })
  const reader: DiskReader = {
    disk: tracked(new BufferDevice(raw, 'disk2'), 'disk'),
    async snapshot(letter, size) {
      log.push(`snapshot ${letter} ${size}`)
      return { dev: tracked(new BufferDevice(shadow, `shadow-${letter}`), `shadow ${letter}`), release: async () => void log.push(`delete ${letter}`) }
    },
    close: async () => void log.push('close reader')
  }
  return {
    log,
    raw,
    shadow,
    deps: {
      listDisks: async () => [d],
      identities: async () => facts(d, opts.uniqueId),
      diskOfPath: async () => (opts.destDisk === undefined ? 5 : opts.destDisk),
      connect: async (path, size, sectorSize) => {
        log.push(`connect ${path} ${size} ${sectorSize}`)
        return reader
      }
    }
  }
}

describe('opening the source of a disk image set', () => {
  it('opens a whole data disk directly, with no snapshot', async () => {
    const f = fake(disk())
    const o = await openImageSource(set(null), f.deps)
    expect(o.source.info).toMatchObject({ kind: 'disk', disk: 2, partition: null, offset: 0, snapshots: [] })
    expect((await o.source.dev.read(0, 8 * MiB)).equals(f.raw)).toBe(true)
    await o.close()
    expect(f.log).toEqual(['connect \\\\.\\PhysicalDrive2 8388608 512', 'close reader'])
  })

  it('reads one partition as a slice of the disk', async () => {
    const f = fake(disk())
    const o = await openImageSource(set(2), f.deps)
    expect(o.source.dev.size).toBe(3 * MiB)
    expect(o.source.info).toMatchObject({ kind: 'partition', partition: 2, offset: 4 * MiB })
    expect((await o.source.dev.read(0, 3 * MiB)).equals(f.raw.subarray(4 * MiB, 7 * MiB))).toBe(true)
    await o.close()
  })

  it('reads the Windows volumes of the system disk from a shadow copy and releases everything in order', async () => {
    const f = fake(disk({ isSystem: true, isBoot: true }))
    const o = await openImageSource(set(null), f.deps)
    expect(o.source.info.snapshots).toEqual(['C'])
    const all = await o.source.dev.read(0, 8 * MiB)
    expect(all.subarray(0, MiB).equals(f.raw.subarray(0, MiB))).toBe(true)
    expect(all.subarray(MiB, 3 * MiB).equals(f.shadow)).toBe(true)
    expect(all.subarray(3 * MiB).equals(f.raw.subarray(3 * MiB))).toBe(true)
    await o.close()
    expect(f.log).toEqual(['connect \\\\.\\PhysicalDrive2 8388608 512', 'snapshot C 2097152', 'close shadow C', 'delete C', 'close reader'])
  })

  it('snapshots only volumes inside an imaged partition', async () => {
    const f = fake(disk({ isSystem: true }))
    const o = await openImageSource(set(2), f.deps)
    expect(o.source.info.snapshots).toEqual([])
    await o.close()
    expect(f.log.some((l) => l.startsWith('snapshot'))).toBe(false)
  })

  it('refuses a BitLocker volume and releases the snapshot and the disk', async () => {
    const f = fake(disk({ isSystem: true }), { bitlocker: true })
    await expect(openImageSource(set(null), f.deps)).rejects.toThrow(/BitLocker/)
    expect(f.log).toEqual(['connect \\\\.\\PhysicalDrive2 8388608 512', 'snapshot C 2097152', 'close shadow C', 'delete C', 'close reader'])
  })

  it('refuses a different disk under the same number, a moved partition and a destination on the imaged disk', async () => {
    await expect(openImageSource(set(null), fake(disk(), { uniqueId: 'OTHER' }).deps)).rejects.toThrow(/not the disk this set backs up/)
    const moved = fake(disk())
    moved.deps.identities = async () => {
      const m = facts(disk())
      m.get(2)!.partitions[1]!.offset += 512
      return m
    }
    await expect(openImageSource(set(2), moved.deps)).rejects.toThrow(/changed/)
    const same = fake(disk(), { destDisk: 2 })
    await expect(openImageSource(set(null), same.deps)).rejects.toThrow(/different disk/)
    expect(same.log).toEqual([])
    await expect(openImageSource(set(null), { ...fake(disk()).deps, listDisks: async () => [] })).rejects.toThrow(/not connected/)
  })
})

describe('shadow copies in the elevated helper', () => {
  it('opens a snapshot as a readable device, deletes only its own snapshots, and deletes leftovers when the app hangs up', async () => {
    const log: string[] = []
    const vol = randomBytes(MiB)
    let n = 0
    const methods = snapshotMethods({
      createSnapshot: async (letter) => {
        log.push(`create ${letter}`)
        return { id: `{00000000-0000-0000-0000-00000000000${++n}}`, device: '\\\\?\\GLOBALROOT\\Device\\HarddiskVolumeShadowCopy1' }
      },
      openSnapshot: async (_s, size) => new BufferDevice(vol.subarray(0, size)),
      deleteSnapshot: async (id) => void log.push(`delete ${id}`)
    })
    const [a, b] = duplexPair()
    const served = serveHelper(b, methods)
    const client = new HelperClient(a)
    await expect(client.request('snapshot-open', { letter: 'C:', size: MiB, sectorSize: 512 })).rejects.toThrow(/drive letter/)
    await expect(client.request('snapshot-open', { letter: 'c', size: MiB, sectorSize: 500 })).rejects.toThrow(/power of two/)
    const { result } = await client.request<{ deviceId: number; snapshotId: string }>('snapshot-open', { letter: 'c', size: MiB, sectorSize: 512 })
    const dev = new RemoteDevice(client, result.deviceId, 'shadow', MiB, false)
    expect((await dev.read(0, MiB)).equals(vol)).toBe(true)
    await dev.close()
    await expect(client.request('snapshot-delete', { snapshotId: '{11111111-1111-1111-1111-111111111111}' })).rejects.toThrow(/Unknown snapshot/)
    await client.request('snapshot-delete', { snapshotId: result.snapshotId })
    const second = await client.request<{ snapshotId: string }>('snapshot-open', { letter: 'D', size: MiB, sectorSize: 512 })
    a.destroy()
    await served
    expect(log).toEqual(['create C', `delete ${result.snapshotId}`, 'create D', `delete ${second.result.snapshotId}`])
  })

  it('the helper without these methods refuses them', async () => {
    const [a, b] = duplexPair()
    const served = serveHelper(b)
    const client = new HelperClient(a)
    await expect(client.request('snapshot-open', { letter: 'C', size: MiB, sectorSize: 512 })).rejects.toThrow(/Unknown method/)
    // Inherited object keys are not methods.
    await expect(client.request('toString', {})).rejects.toThrow(/Unknown method/)
    a.destroy()
    await served
  })
})
