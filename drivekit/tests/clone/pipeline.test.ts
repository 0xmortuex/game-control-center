// The copy and verify passes read ahead while a chunk is hashed and written. These tests pin down
// that the overlap changes nothing observable: bytes, write order, hashes, progress, cancellation
// and errors behave exactly as the strictly sequential loop did.

import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { duplexPair } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cloneDevice, READ_AHEAD, verifyClone, type CloneProgress } from '../../src/engine/clone/clone'
import type { WritableDevice } from '../../src/engine/clone/writable'
import { BufferDevice, type BlockDevice } from '../../src/engine/device'
import { serveHelper } from '../../src/helper/core'
import { openRemoteDisk } from '../../src/main/modules/clone/remote'
import { HelperClient } from '../../src/shared/client'
import { MIB, noise, SS, standardGpt, tempDir } from './fixtures'

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
const tick = () => new Promise((r) => setTimeout(r, 2))

/** In-memory target that logs every write and can be slowed down. */
class MemTarget implements WritableDevice {
  readonly path = 'mem-target'
  readonly sectorSize = SS
  buf: Buffer
  writes: { offset: number; length: number; at: number }[] = []
  activeWrites = 0
  maxActiveWrites = 0
  writeDelay = 0
  failWriteAt: number | null = null

  constructor(size: number, fill = 0) {
    this.buf = Buffer.alloc(size, fill)
  }

  get size(): number {
    return this.buf.length
  }

  async read(offset: number, length: number): Promise<Buffer> {
    return Buffer.from(this.buf.subarray(offset, Math.min(offset + length, this.buf.length)))
  }

  async write(offset: number, data: Buffer): Promise<void> {
    this.activeWrites++
    this.maxActiveWrites = Math.max(this.maxActiveWrites, this.activeWrites)
    try {
      if (this.writeDelay) await new Promise((r) => setTimeout(r, this.writeDelay))
      if (this.failWriteAt === offset) throw new Error(`write failed at ${offset}`)
      data.copy(this.buf, offset)
      this.writes.push({ offset, length: data.length, at: Date.now() })
    } finally {
      this.activeWrites--
    }
  }

  async flush(): Promise<void> {}
  async close(): Promise<void> {}
}

/** Source whose reads are slow, counted, and can fail or come up short at chosen offsets. */
class SlowSource implements BlockDevice {
  readonly path = 'slow-source'
  private inner: BufferDevice
  active = 0
  maxActive = 0
  started: number[] = []
  /** Length of each read in `started`, same order. */
  lengths: number[] = []
  settled = 0
  delay: (offset: number) => number = () => 3
  fail = new Map<number, Error>()
  short = new Set<number>()

  constructor(data: Buffer) {
    this.inner = new BufferDevice(data)
  }

  get size(): number {
    return this.inner.size
  }

  async read(offset: number, length: number): Promise<Buffer> {
    this.active++
    this.maxActive = Math.max(this.maxActive, this.active)
    this.started.push(offset)
    this.lengths.push(length)
    try {
      await new Promise((r) => setTimeout(r, this.delay(offset)))
      const err = this.fail.get(offset)
      if (err) throw err
      const b = await this.inner.read(offset, length)
      return this.short.has(offset) ? b.subarray(0, b.length - SS) : b
    } finally {
      this.active--
      this.settled++
    }
  }

  async close(): Promise<void> {}
}

/** Collects unhandled rejections while a test runs. */
function watchUnhandled(): { list: unknown[]; stop(): void } {
  const list: unknown[] = []
  const on = (e: unknown) => list.push(e)
  process.on('unhandledRejection', on)
  return { list, stop: () => process.off('unhandledRejection', on) }
}

function checkProgress(events: CloneProgress[], phase: CloneProgress['phase'], total: number, chunk: number): void {
  const ps = events.filter((p) => p.phase === phase)
  expect(ps[0]).toEqual({ phase, done: 0, total })
  expect(ps.at(-1)).toEqual({ phase, done: total, total })
  for (let i = 1; i < ps.length; i++) {
    expect(ps[i]!.total).toBe(total)
    expect(ps[i]!.done).toBeGreaterThan(ps[i - 1]!.done)
    expect(ps[i]!.done - ps[i - 1]!.done).toBeLessThanOrEqual(chunk)
  }
}

describe('read-ahead copy pipeline', () => {
  it('writes the same bytes, in order, one at a time, with the same hashes as a sequential copy', async () => {
    const chunk = 64 * 1024
    // Not a whole number of chunks: the last one is short.
    const data = noise(37 * chunk + 3 * SS, 7)
    const src = new SlowSource(data)
    src.delay = (o) => ((o / chunk) % 3) + 1 // reads finish out of order
    const tgt = new MemTarget(data.length)
    tgt.writeDelay = 2
    const events: CloneProgress[] = []
    const res = await cloneDevice(src, tgt, { mode: 'sector', chunkSize: chunk, verify: true, hashWhole: true, onProgress: (p) => events.push(p) })

    expect(tgt.buf.equals(data)).toBe(true)
    expect(res.sha256).toBe(sha(data))
    const expected = []
    for (let off = 0; off < data.length; off += chunk) {
      const length = Math.min(chunk, data.length - off)
      expected.push({ offset: off, length, sha256: sha(data.subarray(off, off + length)) })
    }
    expect(res.chunks).toEqual(expected)
    expect(tgt.writes.map(({ offset, length }) => ({ offset, length }))).toEqual(expected.map(({ offset, length }) => ({ offset, length })))
    expect(tgt.maxActiveWrites).toBe(1)
    // Reads really overlap, but never more than the chunk being waited for plus the read-ahead.
    expect(src.maxActive).toBeGreaterThan(1)
    expect(src.maxActive).toBeLessThanOrEqual(READ_AHEAD + 1)
    expect(res.bytesCopied).toBe(data.length)
    expect(res.verify).toEqual({ chunks: expected.length, bytes: data.length, mismatches: [], cancelled: false })
    checkProgress(events, 'copy', data.length, chunk)
    checkProgress(events, 'verify', data.length, chunk)
    // Copy progress all comes before verify progress.
    const phases = events.map((p) => p.phase)
    expect(phases.indexOf('verify')).toBeGreaterThan(phases.lastIndexOf('copy'))
  })

  it('used mode hashes skipped gaps as zeros exactly as before', async () => {
    const img = standardGpt()
    const tgt = new MemTarget(img.length)
    const res = await cloneDevice(new BufferDevice(img), tgt, { mode: 'used', chunkSize: 256 * 1024, hashWhole: true })
    expect(res.bytesSkipped).toBeGreaterThan(0)
    // A fresh zero-filled target holds exactly the bytes the whole-image hash covers.
    expect(res.sha256).toBe(sha(tgt.buf))
    // Writes follow the plan's ranges in order.
    const offs = tgt.writes.map((w) => w.offset)
    expect([...offs].sort((a, b) => a - b)).toEqual(offs)
    expect(tgt.writes.reduce((s, w) => s + w.length, 0)).toBe(res.bytesCopied)
  })

  it('cancelling mid-pipeline stops after the current chunk, waits for in-flight reads, and writes nothing later', async () => {
    const chunk = 64 * 1024
    const data = noise(40 * chunk, 3)
    const src = new SlowSource(data)
    const tgt = new MemTarget(data.length)
    const ctrl = new AbortController()
    const res = await cloneDevice(src, tgt, {
      mode: 'sector',
      chunkSize: chunk,
      hashWhole: true,
      signal: ctrl.signal,
      onProgress: (p) => {
        if (p.phase === 'copy' && p.done === 5 * chunk) ctrl.abort()
      }
    })
    expect(res.cancelled).toBe(true)
    expect(res.bytesCopied).toBe(5 * chunk)
    expect(res.sha256).toBeNull()
    expect(tgt.writes.map((w) => w.offset)).toEqual([0, 1, 2, 3, 4].map((i) => i * chunk))
    // Every read that was started has finished by the time cloneDevice resolved.
    expect(src.active).toBe(0)
    expect(src.settled).toBe(src.started.length)
    // The plan first probes the partition table and file system (small reads near the start); after
    // those come exactly the 5 written chunks and the read-ahead, and nothing else.
    const copyReads = Array.from({ length: 5 + READ_AHEAD }, (_, i) => i * chunk)
    expect(src.started.slice(-copyReads.length)).toEqual(copyReads)
    // The probes must be small reads near the start, not a large read that just happens to begin there.
    const probes = src.started.slice(0, -copyReads.length).map((o, i) => [o, src.lengths[i]!] as const)
    expect(probes.length).toBeGreaterThan(0)
    for (const [o, len] of probes) {
      expect(o).toBeLessThan(chunk)
      expect(len).toBeLessThanOrEqual(64 * 1024)
    }
    const writes = tgt.writes.length
    await new Promise((r) => setTimeout(r, 30))
    expect(tgt.writes.length).toBe(writes)
    expect(tgt.buf.subarray(5 * chunk).every((b) => b === 0)).toBe(true)
  })

  it('cancelling from outside while reads are in flight leaves no writes after it resolves', async () => {
    const chunk = 64 * 1024
    const data = noise(40 * chunk, 4)
    const src = new SlowSource(data)
    src.delay = () => 5
    const tgt = new MemTarget(data.length)
    const ctrl = new AbortController()
    const run = cloneDevice(src, tgt, { mode: 'sector', chunkSize: chunk, signal: ctrl.signal })
    while (tgt.writes.length < 3) await tick()
    ctrl.abort()
    const res = await run
    expect(res.cancelled).toBe(true)
    expect(res.bytesCopied).toBe(tgt.writes.length * chunk)
    expect(src.active).toBe(0)
    const writes = tgt.writes.length
    await new Promise((r) => setTimeout(r, 30))
    expect(tgt.writes.length).toBe(writes)
  })

  it('a read error in a chunk that is still queued surfaces once, after the chunks before it, and nothing after it is written', async () => {
    const chunk = 64 * 1024
    const data = noise(20 * chunk, 5)
    const src = new SlowSource(data)
    // Chunk 6 fails at once, long before chunks 0..5 have been written; chunk 7 fails too.
    src.delay = (o) => (o === 6 * chunk || o === 7 * chunk ? 0 : 3)
    src.fail.set(6 * chunk, new Error('Bad sector at chunk 6'))
    src.fail.set(7 * chunk, new Error('Bad sector at chunk 7'))
    const tgt = new MemTarget(data.length)
    tgt.writeDelay = 3
    const unhandled = watchUnhandled()
    const events: CloneProgress[] = []
    try {
      await expect(cloneDevice(src, tgt, { mode: 'sector', chunkSize: chunk, verify: true, onProgress: (p) => events.push(p) })).rejects.toThrow(
        'Bad sector at chunk 6'
      )
      expect(tgt.writes.map((w) => w.offset)).toEqual([0, 1, 2, 3, 4, 5].map((i) => i * chunk))
      expect(src.active).toBe(0)
      expect(src.settled).toBe(src.started.length)
      expect(events.at(-1)).toEqual({ phase: 'copy', done: 6 * chunk, total: data.length })
      await new Promise((r) => setTimeout(r, 30))
      expect(tgt.writes.length).toBe(6)
      expect(unhandled.list).toEqual([])
    } finally {
      unhandled.stop()
    }
  })

  it('a write error surfaces, waits for queued reads, and leaves no unhandled rejections', async () => {
    const chunk = 64 * 1024
    const data = noise(20 * chunk, 6)
    const src = new SlowSource(data)
    src.delay = () => 1
    src.fail.set(5 * chunk, new Error('read error that is never reached'))
    const tgt = new MemTarget(data.length)
    tgt.writeDelay = 5
    tgt.failWriteAt = 3 * chunk
    const unhandled = watchUnhandled()
    try {
      await expect(cloneDevice(src, tgt, { mode: 'sector', chunkSize: chunk })).rejects.toThrow(`write failed at ${3 * chunk}`)
      expect(tgt.writes.map((w) => w.offset)).toEqual([0, 1, 2].map((i) => i * chunk))
      expect(src.active).toBe(0)
      await new Promise((r) => setTimeout(r, 30))
      expect(unhandled.list).toEqual([])
    } finally {
      unhandled.stop()
    }
  })

  it('a short read reports the short chunk, not a later one', async () => {
    const chunk = 64 * 1024
    const data = noise(10 * chunk, 8)
    const src = new SlowSource(data)
    src.short.add(4 * chunk)
    src.delay = (o) => (o === 4 * chunk ? 6 : 1)
    src.fail.set(5 * chunk, new Error('later error'))
    const tgt = new MemTarget(data.length)
    await expect(cloneDevice(src, tgt, { mode: 'sector', chunkSize: chunk })).rejects.toThrow(
      `Short read from slow-source at byte ${4 * chunk}: got ${chunk - SS} of ${chunk}`
    )
    expect(tgt.writes.length).toBe(4)
    expect(src.active).toBe(0)
  })
})

describe('read-ahead verify pass', () => {
  it('finds the same mismatches and reports monotonic progress', async () => {
    const chunk = 32 * 1024
    const data = noise(30 * chunk + SS, 9)
    const tgt = new MemTarget(data.length)
    const res = await cloneDevice(new BufferDevice(data), tgt, { mode: 'sector', chunkSize: chunk, verify: true })
    tgt.buf[7 * chunk + 11]! ^= 0xff
    tgt.buf[30 * chunk]! ^= 0x01
    const events: CloneProgress[] = []
    const v = await verifyClone(tgt, res.chunks, { onProgress: (p) => events.push(p) })
    expect(v).toEqual({
      chunks: 31,
      bytes: data.length,
      mismatches: [
        { offset: 7 * chunk, length: chunk },
        { offset: 30 * chunk, length: SS }
      ],
      cancelled: false
    })
    checkProgress(events, 'verify', data.length, chunk)
  })

  it('stops on cancel with the counts so far and no read still running', async () => {
    const chunk = 32 * 1024
    const data = noise(30 * chunk, 10)
    const tgt = new MemTarget(data.length)
    const res = await cloneDevice(new BufferDevice(data), tgt, { mode: 'sector', chunkSize: chunk, verify: true })
    const slow = new SlowSource(tgt.buf)
    const ctrl = new AbortController()
    const v = await verifyClone(slow, res.chunks, {
      signal: ctrl.signal,
      onProgress: (p) => {
        if (p.done === 4 * chunk) ctrl.abort()
      }
    })
    expect(v).toEqual({ chunks: 4, bytes: 4 * chunk, mismatches: [], cancelled: true })
    expect(slow.active).toBe(0)
  })

  it('surfaces the first read error once, with no unhandled rejections', async () => {
    const chunk = 32 * 1024
    const data = noise(12 * chunk, 11)
    const tgt = new MemTarget(data.length)
    const res = await cloneDevice(new BufferDevice(data), tgt, { mode: 'sector', chunkSize: chunk, verify: true })
    const slow = new SlowSource(tgt.buf)
    slow.delay = (o) => (o >= 3 * chunk ? 0 : 3)
    slow.fail.set(3 * chunk, new Error('target read failed at 3'))
    slow.fail.set(4 * chunk, new Error('target read failed at 4'))
    const unhandled = watchUnhandled()
    try {
      await expect(verifyClone(slow, res.chunks)).rejects.toThrow('target read failed at 3')
      expect(slow.active).toBe(0)
      await new Promise((r) => setTimeout(r, 20))
      expect(unhandled.list).toEqual([])
    } finally {
      unhandled.stop()
    }
  })
})

describe('read-ahead through the scan helper', () => {
  let tmp: Awaited<ReturnType<typeof tempDir>>
  beforeEach(async () => {
    tmp = await tempDir()
  })
  afterEach(async () => {
    await tmp.cleanup()
  })

  it('matches every reply to its request when several helper reads are in flight', async () => {
    const data = noise(9 * MIB + 5 * SS, 12)
    const p = tmp.file('disk.img')
    await writeFile(p, data)
    const [a, b] = duplexPair()
    const served = serveHelper(b)
    const dev = await openRemoteDisk(new HelperClient(a), p, data.length, SS, true)
    const tgt = new MemTarget(data.length)
    const res = await cloneDevice(dev, tgt, { mode: 'sector', chunkSize: MIB, verify: true, hashWhole: true })
    await dev.close()
    await served
    expect(tgt.buf.equals(data)).toBe(true)
    expect(res.sha256).toBe(sha(data))
    expect(res.verify!.mismatches).toEqual([])
  })
})
