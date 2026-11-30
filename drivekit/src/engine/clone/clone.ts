// Copies a device onto another, chunk by chunk, with optional verification.

import { createHash, type Hash } from 'node:crypto'
import type { BlockDevice } from '../device'
import { checkGpt, relocateBackupGpt, type GptCheck, type GptRelocation } from './gpt'
import { planClone, type CloneMode, type CopyRange } from './plan'
import type { WritableDevice } from './writable'

export const DEFAULT_CHUNK = 4 * 1024 * 1024

export type ClonePhase = 'copy' | 'verify' | 'finish'

export interface CloneProgress {
  phase: ClonePhase
  /** Bytes done in this phase. */
  done: number
  /** Bytes this phase will process. */
  total: number
}

export interface CloneOptions {
  mode: CloneMode
  chunkSize?: number
  /** Re-read the target after copying and compare SHA-256 per chunk. */
  verify?: boolean
  /** Rebuild the backup GPT at the end of a target that differs in size (default true). */
  fixGpt?: boolean
  /** Hash the source as read, counting skipped gaps as zeros. Equals the image hash for a fresh, zero-filled image target. */
  hashWhole?: boolean
  signal?: AbortSignal
  onProgress?(p: CloneProgress): void
  /** Logical sector size of the source (for MBR math); default 512. */
  sourceSectorSize?: number
}

export interface ChunkHash {
  offset: number
  length: number
  sha256: string
}

export interface VerifyResult {
  chunks: number
  bytes: number
  /** Chunks whose target bytes differ from what was written. */
  mismatches: { offset: number; length: number }[]
  cancelled: boolean
}

export interface CloneResult {
  mode: CloneMode
  scheme: string
  sourceSize: number
  targetSize: number
  bytesCopied: number
  bytesSkipped: number
  ranges: CopyRange[]
  cancelled: boolean
  verify: VerifyResult | null
  gpt: { relocation: GptRelocation; check: GptCheck } | null
  /** SHA-256 of the source (skipped gaps as zeros), when hashWhole was set and the copy finished. */
  sha256: string | null
  /** SHA-256 per chunk of the source, for a later verifyClone. */
  chunks: ChunkHash[]
}

function chunkOf(size: number | undefined, sector: number): number {
  const c = size ?? DEFAULT_CHUNK
  if (!Number.isSafeInteger(c) || c < sector || c % sector !== 0) throw new Error(`Chunk size must be a multiple of the target sector size ${sector}`)
  return c
}

const ZEROS = Buffer.alloc(DEFAULT_CHUNK)

/** Chunks read ahead while the current one is hashed and written. At most READ_AHEAD + 1 chunks are held at once. */
export const READ_AHEAD = 2

/**
 * Keeps up to `depth` reads in flight ahead of the consumer and hands the results back strictly in
 * order. Only reads overlap: what the consumer does with each result (writing) stays sequential.
 * Call drain() before returning or throwing, so no read is still running once the caller moves on.
 */
class ReadAhead<T> {
  private pending: { item: T; data: Promise<Buffer> }[] = []
  private items: Iterator<T>
  private depth: number
  private read: (item: T) => Promise<Buffer>

  constructor(items: Iterable<T>, depth: number, read: (item: T) => Promise<Buffer>) {
    this.items = items[Symbol.iterator]()
    this.depth = depth
    this.read = read
  }

  private fill(): void {
    while (this.pending.length < this.depth) {
      const n = this.items.next()
      if (n.done) return
      const item = n.value
      const data = (async () => this.read(item))()
      // Marked handled at once: a read that fails while queued must not be an unhandled rejection.
      // next() still rethrows its error when the consumer reaches that item.
      data.catch(() => {})
      this.pending.push({ item, data })
    }
  }

  /** The next item and its bytes, in order; null when there are no more. Rethrows that item's read error. */
  async next(): Promise<{ item: T; data: Buffer } | null> {
    this.fill()
    const head = this.pending.shift()
    if (!head) return null
    this.fill()
    return { item: head.item, data: await head.data }
  }

  /** Waits for every read still in flight and discards it. Starts no new reads. */
  async drain(): Promise<void> {
    const left = this.pending
    this.pending = []
    await Promise.allSettled(left.map((p) => p.data))
  }
}

interface CopyChunk {
  offset: number
  length: number
  /** Skipped bytes (hashed as zeros) between the previous range and this chunk. */
  gap: number
}

/** The chunks of sorted, non-overlapping ranges, in order. */
function* copyChunks(ranges: CopyRange[], chunk: number): Generator<CopyChunk> {
  let pos = 0
  for (const r of ranges) {
    let gap = Math.max(r.offset - pos, 0)
    const end = r.offset + r.length
    for (let off = r.offset; off < end; off += chunk) {
      yield { offset: off, length: Math.min(chunk, end - off), gap }
      gap = 0
    }
    pos = end
  }
}

function hashZeros(h: Hash, n: number): void {
  while (n > 0) {
    const k = Math.min(n, ZEROS.length)
    h.update(ZEROS.subarray(0, k))
    n -= k
  }
}

/** Throws a clear error when the target cannot hold the source. */
export function assertFits(requiredSize: number, target: { size: number; path: string }): void {
  if (target.size < requiredSize) {
    throw new Error(`The target is too small: it has ${target.size} bytes but ${requiredSize} are needed (${target.path})`)
  }
}

/** Copies `source` onto `target`. Never writes past what the plan names; refuses a too-small target before writing. */
export async function cloneDevice(source: BlockDevice, target: WritableDevice, opts: CloneOptions): Promise<CloneResult> {
  const plan = await planClone(source, opts.mode, target.size, { sectorSize: opts.sourceSectorSize })
  assertFits(plan.requiredSize, target)
  const chunk = chunkOf(opts.chunkSize, target.sectorSize)
  const whole = opts.hashWhole ? createHash('sha256') : null
  const keepHashes = opts.verify === true
  const chunks: ChunkHash[] = []
  const signal = opts.signal
  const total = plan.bytesToCopy
  let copied = 0
  let cancelled = false
  let pos = 0
  opts.onProgress?.({ phase: 'copy', done: 0, total })

  const ahead = new ReadAhead(copyChunks(plan.ranges, chunk), READ_AHEAD, (c) => source.read(c.offset, c.length))
  try {
    for (;;) {
      if (signal?.aborted) {
        cancelled = true
        break
      }
      const next = await ahead.next()
      if (!next) break
      const { offset: off, length: len, gap } = next.item
      const data = next.data
      if (data.length !== len) throw new Error(`Short read from ${source.path} at byte ${off}: got ${data.length} of ${len}`)
      // Writes stay one at a time and in order; the hashing runs while this one is in progress.
      const written = target.write(off, data)
      const sha256 = keepHashes ? createHash('sha256').update(data).digest('hex') : null
      if (whole) {
        if (gap > 0) hashZeros(whole, gap)
        whole.update(data)
      }
      await written
      if (sha256 !== null) chunks.push({ offset: off, length: len, sha256 })
      copied += len
      pos = off + len
      opts.onProgress?.({ phase: 'copy', done: copied, total })
    }
  } finally {
    await ahead.drain()
  }
  await target.flush()

  const base = {
    mode: opts.mode,
    scheme: plan.scheme,
    sourceSize: source.size,
    targetSize: target.size,
    bytesCopied: copied,
    bytesSkipped: plan.mode === 'used' ? source.size - plan.bytesToCopy : 0,
    ranges: plan.ranges,
    chunks
  }
  if (cancelled) return { ...base, cancelled, verify: null, gpt: null, sha256: null }

  if (whole && source.size > pos) hashZeros(whole, source.size - pos)
  // Verify before touching the GPT: relocation rewrites the primary header on purpose.
  const verify = opts.verify ? await verifyClone(target, chunks, { signal, onProgress: opts.onProgress }) : null
  if (verify?.cancelled) return { ...base, cancelled: true, verify, gpt: null, sha256: null }

  let gpt: CloneResult['gpt'] = null
  if (plan.needsGptRelocation) {
    if (opts.fixGpt === false && target.size < source.size) throw new Error('A used-space clone to a smaller disk must rebuild the backup GPT')
    if (opts.fixGpt !== false) {
      opts.onProgress?.({ phase: 'finish', done: 0, total: 1 })
      const relocation = await relocateBackupGpt(target)
      const check = await checkGpt(target)
      if (check.problems.length) throw new Error(`The rebuilt GPT does not validate: ${check.problems.join('; ')}`)
      gpt = { relocation, check }
      opts.onProgress?.({ phase: 'finish', done: 1, total: 1 })
    }
  }
  return { ...base, cancelled: false, verify, gpt, sha256: whole ? whole.digest('hex') : null }
}

/** Re-reads every chunk from `target` and compares its SHA-256 with the hash taken while copying. */
export async function verifyClone(
  target: BlockDevice,
  chunks: ChunkHash[],
  opts: { signal?: AbortSignal; onProgress?(p: CloneProgress): void } = {}
): Promise<VerifyResult> {
  const total = chunks.reduce((s, c) => s + c.length, 0)
  const mismatches: VerifyResult['mismatches'] = []
  let bytes = 0
  let n = 0
  opts.onProgress?.({ phase: 'verify', done: 0, total })
  const ahead = new ReadAhead(chunks, READ_AHEAD, (c) => target.read(c.offset, c.length))
  try {
    for (;;) {
      if (opts.signal?.aborted) return { chunks: n, bytes, mismatches, cancelled: true }
      const next = await ahead.next()
      if (!next) break
      const { item: c, data } = next
      const h = createHash('sha256').update(data).digest('hex')
      if (data.length !== c.length || h !== c.sha256) mismatches.push({ offset: c.offset, length: c.length })
      bytes += c.length
      n++
      opts.onProgress?.({ phase: 'verify', done: bytes, total })
    }
  } finally {
    await ahead.drain()
  }
  return { chunks: n, bytes, mismatches, cancelled: false }
}
