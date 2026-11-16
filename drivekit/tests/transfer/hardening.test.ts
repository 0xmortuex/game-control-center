// PC Transfer hardening tests (review findings). Network use is loopback only (127.0.0.1).

import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isInside, PART_SUFFIX } from '../../src/engine/transfer/dest'
import type { Offer, ReceiveResult } from '../../src/engine/transfer/protocol'
import { Receiver } from '../../src/engine/transfer/receiver'
import { sendTransfer, type SendItem } from '../../src/engine/transfer/sender'
import { encodeRecord, MAX_QUEUED_BYTES, RecordSocket } from '../../src/engine/transfer/wire'

let base: string
let dest: string

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'dk-transfer-h-'))
  dest = join(base, 'dest')
  await mkdir(dest)
})

afterEach(async () => {
  await rm(base, { recursive: true, force: true })
})

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function until(cond: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const end = Date.now() + ms
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await sleep(10)
  }
}

async function startReceiver(opts: { handshakeTimeoutMs?: number; onOffer?: (r: Receiver, o: Offer) => unknown } = {}) {
  let resolveDone!: (r: ReceiveResult) => void
  const done = new Promise<ReceiveResult>((res) => (resolveDone = res))
  const attempts: string[] = []
  const offers: Offer[] = []
  const r: Receiver = new Receiver({
    host: '127.0.0.1',
    port: 0,
    handshakeTimeoutMs: opts.handshakeTimeoutMs,
    onOffer: (o) => {
      offers.push(o)
      void Promise.resolve((opts.onOffer ?? ((rr: Receiver) => rr.accept(dest)))(r, o)).catch(() => undefined)
    },
    onDone: (d) => resolveDone(d),
    onAttempt: (a) => attempts.push(a.message)
  })
  const { port, code } = await r.start()
  return { r, port, code, done, attempts, offers }
}

function buf(...items: { rel: string; data: Buffer | string; size?: number; mtime?: number }[]): SendItem {
  const files = items.map((i) => {
    const data = typeof i.data === 'string' ? Buffer.from(i.data) : i.data
    return { rel: i.rel, data, size: i.size ?? data.length, mtime: i.mtime ?? Date.now() }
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

/** Loopback proxy that can hold back sender records and inject them later. Index 0 = hello, 1 = confirm, 2 = offer, 3+ = files. */
async function startProxy(targetPort: number, onRecord: (idx: number, rec: Buffer) => Buffer[]) {
  let fromSender = 0
  const sockets: Socket[] = []
  let upstream: Socket | null = null
  const server: Server = createServer((client) => {
    const up = createConnection({ host: '127.0.0.1', port: targetPort })
    upstream = up
    sockets.push(client, up)
    let pending = Buffer.alloc(0)
    client.on('data', (d: Buffer) => {
      pending = Buffer.concat([pending, d])
      while (pending.length >= 4) {
        const len = pending.readUInt32BE(0)
        if (pending.length < 4 + len) break
        const rec = Buffer.from(pending.subarray(4, 4 + len))
        pending = pending.subarray(4 + len)
        for (const out of onRecord(fromSender++, rec)) up.write(encodeRecord(out))
      }
    })
    up.on('data', (d: Buffer) => client.write(d))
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
    inject: (rec: Buffer) => upstream!.write(encodeRecord(rec)),
    close: () => {
      for (const s of sockets) s.destroy()
      return new Promise<void>((res) => server.close(() => res()))
    }
  }
}

function rawConnect(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = createConnection({ host: '127.0.0.1', port }, () => resolve(s))
    s.once('error', reject)
  })
}

function closed(s: Socket): Promise<void> {
  return new Promise((res) => (s.destroyed ? res() : s.once('close', () => res())))
}

describe('pre-pairing memory (finding 1)', () => {
  it('RecordSocket pauses the socket while records wait, instead of queueing without bound', async () => {
    let rs!: RecordSocket
    const server = createServer((s) => (rs = new RecordSocket(s)))
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', res))
    const port = (server.address() as { port: number }).port
    const client = await rawConnect(port)
    await until(() => rs !== undefined)
    const n = 50_000
    const body = Buffer.alloc(200, 7)
    // ~10 MB of small, valid records, written as fast as the socket takes them.
    const writer = (async () => {
      for (let i = 0; i < n; i++) {
        const rec = Buffer.concat([Buffer.from([i & 0xff, (i >> 8) & 0xff, (i >> 16) & 0xff]), body])
        if (!client.write(encodeRecord(rec))) await new Promise((r) => client.once('drain', r))
      }
    })()
    await sleep(500)
    // Nobody called next(): the reader must be paused with only a little parsed.
    expect(rs.socket.isPaused()).toBe(true)
    expect(rs.queued.bytes).toBeLessThan(1024 * 1024)
    expect(rs.queued.bytes).toBeLessThan(MAX_QUEUED_BYTES)
    // Consuming resumes reading and everything arrives in order.
    let maxQueued = 0
    for (let i = 0; i < n; i++) {
      const rec = await rs.next(5000)
      expect(rec[0]! | (rec[1]! << 8) | (rec[2]! << 16)).toBe(i)
      maxQueued = Math.max(maxQueued, rs.queued.bytes)
    }
    await writer
    expect(maxQueued).toBeLessThan(1024 * 1024)
    client.destroy()
    await new Promise<void>((res) => server.close(() => res()))
  }, 30_000)

  it('a "busy" connection that keeps streaming is not read and gets closed', async () => {
    const rcv = await startReceiver({ handshakeTimeoutMs: 20_000 })
    const holder = await rawConnect(rcv.port) // holds the handshake slot, sends nothing
    holder.on('error', () => undefined)
    await sleep(100)
    const busy = await rawConnect(rcv.port)
    busy.on('error', () => undefined)
    let reply = Buffer.alloc(0)
    busy.on('data', (d: Buffer) => (reply = Buffer.concat([reply, d])))
    const gone = closed(busy)
    let isGone = false
    void gone.then(() => (isGone = true))
    // Stream small valid records until the receiver hangs up (or give up after 5 s).
    const rec = encodeRecord(Buffer.alloc(1000, 1))
    let accepted = 0
    const end = Date.now() + 5000
    while (!isGone && Date.now() < end) {
      if (busy.write(rec)) accepted += rec.length
      else await Promise.race([new Promise((r) => busy.once('drain', r)), gone, sleep(200)])
    }
    expect(isGone).toBe(true)
    expect(reply.length).toBeGreaterThan(4)
    expect(JSON.parse(reply.subarray(4, 4 + reply.readUInt32BE(0)).toString('utf8'))).toMatchObject({ t: 'error', code: 'busy' })
    // Without reading, only what fits in the OS socket buffers was ever accepted.
    expect(accepted).toBeLessThan(64 * 1024 * 1024)
    holder.destroy()
    await rcv.r.stop()
  }, 15_000)
})

describe('stopping during the handshake (finding 2)', () => {
  for (const [what, held] of [
    ['before the code is checked', 1],
    ['after pairing, before the offer', 2]
  ] as const) {
    it(`stop() ${what} never pairs or shows an offer`, async () => {
      const rcv = await startReceiver()
      let hold: Buffer | null = null
      const proxy = await startProxy(rcv.port, (i, rec) => {
        if (i === held) {
          hold = rec
          return []
        }
        return [rec]
      })
      const res = sendTransfer({ host: '127.0.0.1', port: proxy.port, code: rcv.code, from: 'X', items: [buf({ rel: 'a.txt', data: 'x' })] })
      res.catch(() => undefined)
      await until(() => hold !== null)
      await sleep(held === 1 ? 300 : 50) // let scrypt finish so only the held record is missing
      await rcv.r.stop()
      proxy.inject(hold!)
      await expect(res).rejects.toThrow()
      await sleep(200)
      expect(rcv.offers).toEqual([])
      expect(rcv.r.state).toBe('finished')
      expect(rcv.r.offer).toBeNull()
      expect(await listTree(dest)).toEqual([])
      await proxy.close()
    })
  }
})

describe('handshake slot budget (finding 3)', () => {
  it('stalled and dropped handshakes count against the code; then a new code is needed', async () => {
    const rcv = await startReceiver({ handshakeTimeoutMs: 200 })
    for (let i = 0; i < 5; i++) {
      const s = await rawConnect(rcv.port)
      s.on('error', () => undefined)
      if (i % 2) s.destroy() // drops at once
      // otherwise: silent until the overall deadline closes it
      await until(() => rcv.attempts.length === i + 1)
      await closed(s)
    }
    expect(rcv.r.failures).toBe(5)
    expect(rcv.r.locked).toBe(true)
    await expect(sendTransfer({ host: '127.0.0.1', port: rcv.port, code: rcv.code, from: 'X', items: [buf({ rel: 'a', data: 'x' })] })).rejects.toThrow(/Too many wrong codes/)
    const fresh = rcv.r.newCode()
    const res = await sendTransfer({ host: '127.0.0.1', port: rcv.port, code: fresh, from: 'X', items: [buf({ rel: 'a.txt', data: 'x' })] })
    expect(res.outcome).toBe('done')
    await rcv.done
  })

  it('a sender that trickles its handshake is cut off by one overall deadline', async () => {
    const rcv = await startReceiver({ handshakeTimeoutMs: 400 })
    const s = await rawConnect(rcv.port)
    s.on('error', () => undefined)
    const t0 = Date.now()
    // Sends a byte of the length prefix every 100 ms: each read makes progress, none completes a record.
    const timer = setInterval(() => !s.destroyed && s.write(Buffer.from([0])), 100)
    await closed(s)
    clearInterval(timer)
    expect(Date.now() - t0).toBeLessThan(2000)
    expect(rcv.r.failures).toBe(1)
    await rcv.r.stop()
  })
})

describe('drive-root destinations (finding 5)', () => {
  it('treats a root that ends in a separator correctly', () => {
    expect(isInside('D:\\', 'D:\\')).toBe(true)
    expect(isInside('D:\\', 'D:\\Documents')).toBe(true)
    expect(isInside('D:\\', 'D:\\Documents\\Taxes')).toBe(true)
    expect(isInside('D:\\', 'E:\\Documents')).toBe(false)
    expect(isInside('D:\\Docs', 'D:\\Docs\\a')).toBe(true)
    expect(isInside('D:\\Docs', 'D:\\Docs2\\a')).toBe(false)
    expect(isInside('D:\\Docs', 'D:\\Docs')).toBe(true)
  })
})

describe('temporary files until verified (finding 7)', () => {
  it('writes to a .dkpart file and only gives it its real name after the checksum matches', async () => {
    const data = randomBytes(5000)
    const rcv = await startReceiver()
    const held: Buffer[] = []
    // 0 hello, 1 confirm, 2 offer, 3 file, 4 data, 5 end, 6 done: hold back from "end" on.
    const proxy = await startProxy(rcv.port, (i, rec) => {
      if (i >= 5) {
        held.push(rec)
        return []
      }
      return [rec]
    })
    const res = sendTransfer({ host: '127.0.0.1', port: proxy.port, code: rcv.code, from: 'X', items: [buf({ rel: 'a.bin', data })] })
    await until(async () => {
      if (!held.length) return false
      const t = await listTree(dest)
      return t.length === 1 && (await stat(join(dest, t[0]!))).size === data.length
    })
    const mid = await listTree(dest)
    expect(mid[0]).toMatch(new RegExp(`^\\.a\\.bin\\.[0-9a-f]{8}\\${PART_SUFFIX}$`))
    expect(existsSync(join(dest, 'a.bin'))).toBe(false)
    for (const rec of held.splice(0)) proxy.inject(rec)
    await until(() => proxy.count() === 7)
    for (const rec of held.splice(0)) proxy.inject(rec)
    expect((await res).outcome).toBe('done')
    expect((await rcv.done).received).toBe(1)
    expect(await listTree(dest)).toEqual(['a.bin'])
    expect((await readFile(join(dest, 'a.bin'))).equals(data)).toBe(true)
    await proxy.close()
  })

  it('removes the temporary file when a file fails, and never overwrites an existing name', async () => {
    await writeFile(join(dest, 'keep.txt'), 'keep me')
    const rcv = await startReceiver()
    // short.bin claims 10 bytes but sends 3: it fails its size check.
    const res = await sendTransfer({ host: '127.0.0.1', port: rcv.port, code: rcv.code, from: 'X', items: [buf({ rel: 'short.bin', data: 'abc', size: 10 }, { rel: 'keep.txt', data: 'new' })] })
    const got = await rcv.done
    expect(res.outcome).toBe('done')
    expect(got.failed.map((f) => f.path)).toEqual(['short.bin'])
    expect(got.renamed).toBe(1)
    expect(await listTree(dest)).toEqual(['keep (1).txt', 'keep.txt'])
    expect(await readFile(join(dest, 'keep.txt'), 'utf8')).toBe('keep me')
    expect(await readFile(join(dest, 'keep (1).txt'), 'utf8')).toBe('new')
  })
})

describe('bad dates and skips from a modified sender (findings 8, 9)', () => {
  it('an impossible mtime keeps the file and records a note instead of failing', async () => {
    const rcv = await startReceiver()
    const res = await sendTransfer({
      host: '127.0.0.1',
      port: rcv.port,
      code: rcv.code,
      from: 'X',
      items: [buf({ rel: 'huge.txt', data: 'one', mtime: 1e300 }, { rel: 'neg.txt', data: 'two', mtime: -5 }, { rel: 'ok.txt', data: 'three', mtime: Date.UTC(2020, 0, 1) })]
    })
    const got = await rcv.done
    expect(res.outcome).toBe('done')
    expect(got.outcome).toBe('done')
    expect(got.received).toBe(3)
    expect(got.notes).toHaveLength(2)
    expect(got.notes[0]).toMatch(/huge\.txt.*impossible date/)
    expect(await readFile(join(dest, 'huge.txt'), 'utf8')).toBe('one')
    expect(Math.abs((await stat(join(dest, 'ok.txt'))).mtimeMs - Date.UTC(2020, 0, 1))).toBeLessThan(2000)
  })

  it('skip messages count against the offered number of files', async () => {
    const rcv = await startReceiver()
    const missing = (i: number) => ({ rel: `m${i}.txt`, size: 0, abs: join(base, `missing-${i}`) })
    const item: SendItem = { kind: 'folder', label: 'T', files: [missing(1), missing(2), missing(3)], bytes: 0, problems: [] }
    const res = sendTransfer({
      host: '127.0.0.1',
      port: rcv.port,
      code: rcv.code,
      from: 'X',
      items: [item],
      // Offers one file, then "skips" three.
      tamperOffer: (o) => ({ ...o, totalFiles: 1, items: o.items.map((i) => ({ ...i, files: 1 })) })
    })
    res.catch(() => undefined)
    const got = await rcv.done
    expect(got.outcome).toBe('failed')
    expect(got.error).toMatch(/more files than it offered/)
    expect(got.failed).toHaveLength(1)
  })
})
