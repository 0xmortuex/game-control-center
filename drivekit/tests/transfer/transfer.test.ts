// PC Transfer engine tests. Network use is loopback only (127.0.0.1); temp folders are removed.

import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { appsFromRegistry, appsReport, mergeApps, parseRegQuery } from '../../src/engine/transfer/apps'
import { newPairingCode, normalizeCode } from '../../src/engine/transfer/code'
import { safeParts } from '../../src/engine/transfer/dest'
import { appsItem, scanFolder, uniqueLabel } from '../../src/engine/transfer/items'
import { isPrivateIPv4, parseAddress } from '../../src/engine/transfer/net'
import type { Offer, ReceiveResult } from '../../src/engine/transfer/protocol'
import { Receiver } from '../../src/engine/transfer/receiver'
import { sendTransfer, type SendItem } from '../../src/engine/transfer/sender'

let base: string
let src: string
let dest: string

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'dk-transfer-'))
  src = join(base, 'src')
  dest = join(base, 'dest')
  await mkdir(src)
  await mkdir(dest)
})

afterEach(async () => {
  await rm(base, { recursive: true, force: true })
})

type OnOffer = (r: Receiver, o: Offer) => void | Promise<void>

/** Starts a loopback receiver. `onOffer` decides; by default it accepts into `dest`. */
async function startReceiver(onOffer: OnOffer = (r) => r.accept(dest)) {
  let resolveDone!: (r: ReceiveResult) => void
  const done = new Promise<ReceiveResult>((res) => (resolveDone = res))
  const attempts: number[] = []
  const offerErrors: Error[] = []
  const r: Receiver = new Receiver({
    host: '127.0.0.1',
    port: 0,
    onOffer: (o) => {
      Promise.resolve(onOffer(r, o)).catch((e: Error) => offerErrors.push(e))
    },
    onDone: (d) => resolveDone(d),
    onAttempt: (a) => attempts.push(a.failures)
  })
  const { port, code } = await r.start()
  return { r, port, code, done, attempts, offerErrors }
}

function buf(...items: { rel: string; data: Buffer | string; size?: number }[]): SendItem {
  const files = items.map((i) => {
    const data = typeof i.data === 'string' ? Buffer.from(i.data) : i.data
    return { rel: i.rel, data, size: i.size ?? data.length, mtime: Date.now() }
  })
  return { kind: 'folder', label: 'Test', files, bytes: files.reduce((a, f) => a + f.size, 0), problems: [] }
}

async function listTree(dir: string): Promise<string[]> {
  const out: string[] = []
  const walk = async (d: string) => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      if (e.isDirectory()) await walk(p)
      else out.push(relative(dir, p).replace(/\\/g, '/'))
    }
  }
  await walk(dir)
  return out.sort()
}

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')

/**
 * Loopback man-in-the-middle: forwards records between sender and receiver and lets a test rewrite
 * the sender's records. Index 0 = hello, 1 = confirm, 2 = offer, 3+ = file messages.
 */
async function startProxy(targetPort: number, onRecord: (idx: number, rec: Buffer) => Buffer[]) {
  let fromSender = 0
  const sockets: Socket[] = []
  const server: Server = createServer((client) => {
    const up = createConnection({ host: '127.0.0.1', port: targetPort })
    sockets.push(client, up)
    let pending = Buffer.alloc(0)
    client.on('data', (d: Buffer) => {
      pending = Buffer.concat([pending, d])
      while (pending.length >= 4) {
        const len = pending.readUInt32BE(0)
        if (pending.length < 4 + len) break
        const rec = Buffer.from(pending.subarray(4, 4 + len))
        pending = pending.subarray(4 + len)
        for (const out of onRecord(fromSender++, rec)) {
          const head = Buffer.alloc(4)
          head.writeUInt32BE(out.length)
          up.write(Buffer.concat([head, out]))
        }
      }
    })
    up.on('data', (d: Buffer) => client.write(d))
    // Resets are the expected result of the attacks below; closing one side closes the other.
    client.on('error', () => up.destroy())
    up.on('error', () => client.destroy())
    client.on('close', () => up.destroy())
    up.on('close', () => client.destroy())
  })
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('no proxy port')
  return {
    port: addr.port,
    count: () => fromSender,
    close: () => {
      for (const s of sockets) s.destroy()
      return new Promise<void>((res) => server.close(() => res()))
    }
  }
}

describe('pairing code and addresses', () => {
  it('makes 12-character codes and normalises what users type', () => {
    const c = newPairingCode()
    expect(c).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/)
    expect(normalizeCode(c.toLowerCase().replace(/-/g, ' '))).toBe(c.replace(/-/g, ''))
    expect(normalizeCode('abcd-efgh-oiLz')).toBe('ABCDEFGH011Z')
    expect(() => normalizeCode('ABCD-EFGH')).toThrow(/12 characters/)
    expect(() => normalizeCode('ABCD-EFGH-JKU!')).toThrow(/can't contain/)
  })

  it('accepts only private LAN (or loopback) addresses', () => {
    expect(isPrivateIPv4('192.168.1.5')).toBe(true)
    expect(isPrivateIPv4('172.20.0.1')).toBe(true)
    expect(isPrivateIPv4('172.32.0.1')).toBe(false)
    expect(isPrivateIPv4('8.8.8.8')).toBe(false)
    expect(parseAddress('192.168.1.20:5000', 48620)).toEqual({ host: '192.168.1.20', port: 5000 })
    expect(parseAddress(' 10.0.0.7 ', 48620)).toEqual({ host: '10.0.0.7', port: 48620 })
    expect(() => parseAddress('8.8.8.8:48620', 48620)).toThrow(/local network/)
    expect(() => parseAddress('example.com', 48620)).toThrow()
  })
})

describe('incoming path sanitising', () => {
  it('neutralises traversal, absolute paths and reserved names', () => {
    expect(safeParts('../../evil.txt')).toEqual({ dirs: ['_', '_'], name: 'evil.txt' })
    expect(safeParts('C:\\Windows\\System32\\evil.dll')).toEqual({ dirs: ['C_', 'Windows', 'System32'], name: 'evil.dll' })
    expect(safeParts('/etc/passwd')).toEqual({ dirs: ['etc'], name: 'passwd' })
    expect(safeParts('\\\\server\\share\\x')).toEqual({ dirs: ['server', 'share'], name: 'x' })
    expect(safeParts('a/con.txt').name).toBe('_con.txt')
    expect(safeParts('a/..')).toEqual({ dirs: ['a'], name: '_' })
  })
})

describe('send and receive over loopback', () => {
  it('transfers a folder tree byte-identical, never overwriting existing files', async () => {
    const big = randomBytes(3 * 1024 * 1024 + 123)
    await mkdir(join(src, 'Taxes', '2025', 'deep'), { recursive: true })
    await writeFile(join(src, 'readme.txt'), 'hello')
    await writeFile(join(src, 'empty.bin'), Buffer.alloc(0))
    await writeFile(join(src, 'Taxes', 'big.bin'), big)
    await writeFile(join(src, 'Taxes', '2025', 'Ünïcødé ✓.txt'), 'unicode name')
    await writeFile(join(src, 'Taxes', '2025', 'deep', 'x.json'), '{"a":1}')
    // Already on the new PC: must survive untouched, the incoming copy gets " (1)".
    await mkdir(join(dest, 'Documents'))
    await writeFile(join(dest, 'Documents', 'readme.txt'), 'keep me')

    const item = await scanFolder(src, 'Documents')
    expect(item.files.length).toBe(5)
    const rcv = await startReceiver()
    const progress: number[] = []
    const res = await sendTransfer({ host: '127.0.0.1', port: rcv.port, code: rcv.code, from: 'OLD-PC', items: [item], onProgress: (p) => progress.push(p.files) })
    const got = await rcv.done
    expect(res.outcome).toBe('done')
    expect(res.sent).toBe(5)
    expect(res.receiverFailed).toEqual([])
    expect(got.outcome).toBe('done')
    expect(got.received).toBe(5)
    expect(got.renamed).toBe(1)
    expect(got.bytes).toBe(big.length + 5 + 12 + 7)
    expect(progress.at(-1)).toBe(5)

    expect(await readFile(join(dest, 'Documents', 'readme.txt'), 'utf8')).toBe('keep me')
    expect(await readFile(join(dest, 'Documents', 'readme (1).txt'), 'utf8')).toBe('hello')
    for (const f of item.files) {
      const rel = f.rel === 'Documents/readme.txt' ? 'Documents/readme (1).txt' : f.rel
      expect(sha(await readFile(join(dest, rel)))).toBe(sha(await readFile(f.abs!)))
    }
    const st = await stat(join(dest, 'Documents', 'Taxes', 'big.bin'))
    expect(Math.abs(st.mtimeMs - (await stat(join(src, 'Taxes', 'big.bin'))).mtimeMs)).toBeLessThan(2000)
    expect(rcv.r.state).toBe('finished')
  })

  it('sends the installed-apps report as a file', async () => {
    const rcv = await startReceiver()
    const item = appsItem([{ name: 'App', version: '1', publisher: 'P', installDate: '', scope: 'All users' }], 'OLD-PC')
    await sendTransfer({ host: '127.0.0.1', port: rcv.port, code: rcv.code, from: 'OLD-PC', items: [item] })
    await rcv.done
    expect(await readFile(join(dest, 'Installed apps', 'Installed apps on OLD-PC.txt'), 'utf8')).toMatch(/does not copy programs[\s\S]*App/)
  })

  it('a receiver that rejects the offer gets nothing but the offer', async () => {
    const rcv = await startReceiver((r) => r.reject('No thanks'))
    const proxy = await startProxy(rcv.port, (_i, rec) => [rec])
    const res = await sendTransfer({ host: '127.0.0.1', port: proxy.port, code: rcv.code, from: 'OLD', items: [buf({ rel: 'a.txt', data: 'secret' })] })
    expect(res.outcome).toBe('rejected')
    expect(res.reason).toBe('No thanks')
    expect(res.sent).toBe(0)
    expect((await rcv.done).outcome).toBe('rejected')
    // hello, confirm, offer: no file records after the rejection.
    expect(proxy.count()).toBe(3)
    expect(await listTree(dest)).toEqual([])
    await proxy.close()
  })
})

describe('cancelling', () => {
  it('a sender cancelling mid-file leaves no partial file on the new PC', async () => {
    await writeFile(join(src, 'big.bin'), randomBytes(40 * 1024 * 1024))
    const item = await scanFolder(src, 'Docs')
    const rcv = await startReceiver()
    const ctl = new AbortController()
    const res = await sendTransfer({
      host: '127.0.0.1',
      port: rcv.port,
      code: rcv.code,
      from: 'X',
      items: [item],
      signal: ctl.signal,
      onProgress: (p) => p.bytes > 2 * 1024 * 1024 && ctl.abort()
    })
    expect(res.outcome).toBe('cancelled')
    const got = await rcv.done
    expect(['cancelled', 'failed']).toContain(got.outcome)
    expect(got.received).toBe(0)
    expect(await listTree(dest)).toEqual([])
  })

  it('the receiver stopping mid-transfer stops the sender', async () => {
    await writeFile(join(src, 'big.bin'), randomBytes(40 * 1024 * 1024))
    const item = await scanFolder(src, 'Docs')
    let stopped = false
    const rcv = await startReceiver((r) => r.accept(dest))
    const res = sendTransfer({
      host: '127.0.0.1',
      port: rcv.port,
      code: rcv.code,
      from: 'X',
      items: [item],
      onProgress: (p) => {
        if (p.bytes > 2 * 1024 * 1024 && !stopped) {
          stopped = true
          void rcv.r.stop()
        }
      }
    })
    await expect(res).rejects.toThrow(/stopped|closed/i)
    const got = await rcv.done
    expect(got.outcome).toBe('cancelled')
    expect(await listTree(dest)).toEqual([])
  })
})

describe('pairing security', () => {
  it('rejects wrong codes and locks out the 6th attempt even with the right code', async () => {
    const rcv = await startReceiver()
    const wrong = rcv.code.startsWith('0') ? '1111-1111-1111' : '0000-0000-0000'
    for (let i = 1; i <= 5; i++) {
      await expect(sendTransfer({ host: '127.0.0.1', port: rcv.port, code: wrong, from: 'X', items: [buf({ rel: 'a', data: 'x' })] })).rejects.toThrow(/Wrong pairing code/)
    }
    expect(rcv.attempts).toEqual([1, 2, 3, 4, 5])
    expect(rcv.r.locked).toBe(true)
    await expect(sendTransfer({ host: '127.0.0.1', port: rcv.port, code: rcv.code, from: 'X', items: [buf({ rel: 'a', data: 'x' })] })).rejects.toThrow(/Too many wrong codes/)
    expect(await listTree(dest)).toEqual([])
    // A new code works again.
    const fresh = rcv.r.newCode()
    const res = await sendTransfer({ host: '127.0.0.1', port: rcv.port, code: fresh, from: 'X', items: [buf({ rel: 'a.txt', data: 'x' })] })
    expect(res.outcome).toBe('done')
    await rcv.done
  })

  it('the code is single-use: once paired, nobody else can connect', async () => {
    const rcv = await startReceiver(() => undefined) // leave the offer pending
    const first = sendTransfer({ host: '127.0.0.1', port: rcv.port, code: rcv.code, from: 'A', items: [buf({ rel: 'a', data: 'x' })] })
    while (rcv.r.state !== 'offer') await new Promise((r) => setTimeout(r, 20))
    await expect(sendTransfer({ host: '127.0.0.1', port: rcv.port, code: rcv.code, from: 'B', items: [buf({ rel: 'a', data: 'x' })] })).rejects.toThrow(/refused|closed|busy/i)
    rcv.r.reject()
    expect((await first).outcome).toBe('rejected')
  })

  it('a tampered ciphertext aborts the session and leaves no partial file', async () => {
    const rcv = await startReceiver()
    const proxy = await startProxy(rcv.port, (i, rec) => {
      if (i === 4) rec[rec.length - 20] ^= 0x01 // first data record of a.bin
      return [rec]
    })
    await expect(sendTransfer({ host: '127.0.0.1', port: proxy.port, code: rcv.code, from: 'X', items: [buf({ rel: 'a.bin', data: randomBytes(5000) })] })).rejects.toThrow()
    const got = await rcv.done
    expect(got.outcome).toBe('failed')
    expect(got.error).toMatch(/integrity/)
    expect(await listTree(dest)).toEqual([])
    await proxy.close()
  })

  it('a replayed frame is rejected', async () => {
    const rcv = await startReceiver()
    const proxy = await startProxy(rcv.port, (i, rec) => (i === 4 ? [rec, rec] : [rec]))
    await expect(sendTransfer({ host: '127.0.0.1', port: proxy.port, code: rcv.code, from: 'X', items: [buf({ rel: 'a.txt', data: 'hello' })] })).rejects.toThrow()
    const got = await rcv.done
    expect(got.outcome).toBe('failed')
    expect(got.error).toMatch(/integrity/)
    expect(got.received).toBe(0)
    await proxy.close()
  })

  it('reordered frames are rejected', async () => {
    const rcv = await startReceiver()
    let held: Buffer | null = null
    const proxy = await startProxy(rcv.port, (i, rec) => {
      if (i === 3) {
        held = rec
        return []
      }
      if (i === 4 && held) return [rec, held]
      return [rec]
    })
    await expect(sendTransfer({ host: '127.0.0.1', port: proxy.port, code: rcv.code, from: 'X', items: [buf({ rel: 'a.txt', data: 'hello' })] })).rejects.toThrow()
    const got = await rcv.done
    expect(got.outcome).toBe('failed')
    expect(got.error).toMatch(/integrity/)
    expect(await listTree(dest)).toEqual([])
    await proxy.close()
  })
})

describe('a modified sender cannot escape the destination or its limits', () => {
  it('keeps traversal, absolute, UNC, reserved and junction paths inside the destination', async () => {
    const outside = join(base, 'outside')
    await mkdir(outside)
    await symlink(outside, join(dest, 'link'), 'junction')
    const evil = buf(
      { rel: '../../evil1.txt', data: '1' },
      { rel: 'C:\\Windows\\evil2.txt', data: '2' },
      { rel: '/abs/evil3.txt', data: '3' },
      { rel: '\\\\server\\share\\evil4.txt', data: '4' },
      { rel: 'con.txt', data: '5' },
      { rel: 'sub/../../../evil6.txt', data: '6' },
      { rel: 'link/evil7.txt', data: '7' },
      { rel: 'link\\..\\..\\evil8.txt', data: '8' }
    )
    const rcv = await startReceiver()
    const res = await sendTransfer({ host: '127.0.0.1', port: rcv.port, code: rcv.code, from: 'X', items: [evil] })
    const got = await rcv.done
    expect(res.outcome).toBe('done')
    // Both "link/..." paths land under the junction (sanitising turns '..' into '_'), so both are refused.
    expect(got.received).toBe(6)
    expect(got.failed.map((f) => f.path)).toEqual(['link/evil7.txt', 'link\\..\\..\\evil8.txt'])
    for (const f of got.failed) expect(f.error).toMatch(/redirects outside/)
    expect(res.receiverFailed.length).toBe(2)
    expect(await readdir(outside)).toEqual([])
    expect((await readdir(base)).sort()).toEqual(['dest', 'outside', 'src'])
    expect(existsSync(join(tmpdir(), 'evil1.txt'))).toBe(false)
    expect(await listTree(dest)).toEqual(['C_/Windows/evil2.txt', '_/_/evil1.txt', '_con.txt', 'abs/evil3.txt', 'link', 'server/share/evil4.txt', 'sub/_/_/_/evil6.txt'])
  })

  it('stops a sender that sends more than the accepted size', async () => {
    const rcv = await startReceiver()
    const data = randomBytes(10_000)
    const res = sendTransfer({
      host: '127.0.0.1',
      port: rcv.port,
      code: rcv.code,
      from: 'X',
      items: [buf({ rel: 'a.bin', data })],
      // Claims 100 bytes in the offer; the file header then announces 10 000.
      tamperOffer: (o) => ({ ...o, totalBytes: 100, items: o.items.map((i) => ({ ...i, bytes: 100 })) })
    })
    await expect(res).rejects.toThrow(/more data than you accepted/)
    const got = await rcv.done
    expect(got.outcome).toBe('failed')
    expect(await listTree(dest)).toEqual([])
  })

  it('stops a sender whose file data is larger than its header', async () => {
    const rcv = await startReceiver()
    const res = sendTransfer({ host: '127.0.0.1', port: rcv.port, code: rcv.code, from: 'X', items: [buf({ rel: 'a.bin', data: randomBytes(5000), size: 10 })] })
    await expect(res).rejects.toThrow()
    const got = await rcv.done
    expect(got.outcome).toBe('failed')
    expect(got.error).toMatch(/more data for a\.bin than it announced/)
    expect(await listTree(dest)).toEqual([])
  })

  it('refuses to accept an offer bigger than the free space', async () => {
    const rcv = await startReceiver(async (r) => {
      await expect(r.accept(dest)).rejects.toThrow(/Not enough free space/)
      r.reject('Not enough space')
    })
    const res = await sendTransfer({
      host: '127.0.0.1',
      port: rcv.port,
      code: rcv.code,
      from: 'X',
      items: [buf({ rel: 'a.bin', data: 'x' })],
      tamperOffer: (o) => ({ ...o, totalBytes: 2 ** 52, items: o.items.map((i) => ({ ...i, bytes: 2 ** 52 })) })
    })
    expect(res.outcome).toBe('rejected')
    expect(rcv.offerErrors).toEqual([])
  })
})

describe('installed apps report', () => {
  it('parses reg query output and keeps only real apps', async () => {
    const raw = (await readFile(join(__dirname, 'fixtures', 'reg-uninstall.txt'), 'utf8')).replace(/\r?\n/g, '\r\n')
    const keys = parseRegQuery(raw)
    expect(keys.length).toBe(8)
    expect(keys[0]!.values.DisplayName).toEqual({ type: 'REG_SZ', data: '7-Zip 24.08 (x64)' })
    expect(keys[6]!.values.Comments).toEqual({ type: 'REG_SZ', data: '' })
    expect(keys[6]!.values['Display Icon Extra']!.type).toBe('REG_EXPAND_SZ')
    const hklm = appsFromRegistry(keys, 'All users')
    expect(hklm.map((a) => a.name)).toEqual(['7-Zip 24.08 (x64)', 'Mozilla Firefox (x64 en-US)', 'Bürotools Masaüstü'])
    expect(hklm[0]).toEqual({ name: '7-Zip 24.08 (x64)', version: '24.08', publisher: 'Igor Pavlov', installDate: '2025-01-14', scope: 'All users' })
    const wow = appsFromRegistry(parseRegQuery('HKEY_LOCAL_MACHINE\\SOFTWARE\\WOW6432Node\\X\\{a}\r\n    DisplayName    REG_SZ    7-zip 24.08 (X64)\r\n    DisplayVersion    REG_SZ    24.08\r\n'), 'All users')
    const merged = mergeApps([hklm, wow])
    expect(merged.map((a) => a.name)).toEqual(['7-Zip 24.08 (x64)', 'Bürotools Masaüstü', 'Mozilla Firefox (x64 en-US)'])
    const report = appsReport(merged, 'OLD-PC', new Date('2026-11-07T10:00:00Z'))
    expect(report).toMatch(/^Installed apps on OLD-PC\r\n/)
    expect(report).toMatch(/2026-11-07/)
    expect(report).toMatch(/3 apps/)
    expect(report).toMatch(/Mozilla Firefox \(x64 en-US\)\s+131\.0\s+All users\s+Mozilla/)
  })

  it('gives custom folders distinct names', () => {
    const taken = new Set<string>(['documents'])
    expect(uniqueLabel('Photos', taken)).toBe('Photos')
    expect(uniqueLabel('photos', taken)).toBe('photos (2)')
    expect(uniqueLabel('Documents', taken)).toBe('Documents (2)')
  })
})
