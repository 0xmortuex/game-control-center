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

  outer: for (const r of plan.ranges) {
    if (whole && r.offset > pos) hashZeros(whole, r.offset - pos)
    const end = r.offset + r.length
    for (let off = r.offset; off < end; off += chunk) {
      if (signal?.aborted) {
        cancelled = true
        break outer
      }
      const len = Math.min(chunk, end - off)
      const data = await source.read(off, len)
      if (data.length !== len) throw new Error(`Short read from ${source.path} at byte ${off}: got ${data.length} of ${len}`)
      await target.write(off, data)
      if (keepHashes) chunks.push({ offset: off, length: len, sha256: createHash('sha256').update(data).digest('hex') })
      whole?.update(data)
      copied += len
      opts.onProgress?.({ phase: 'copy', done: copied, total })
    }
    pos = end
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
  for (const c of chunks) {
    if (opts.signal?.aborted) return { chunks: n, bytes, mismatches, cancelled: true }
    const data = await target.read(c.offset, c.length)
    const h = createHash('sha256').update(data).digest('hex')
    if (data.length !== c.length || h !== c.sha256) mismatches.push({ offset: c.offset, length: c.length })
    bytes += c.length
    n++
    opts.onProgress?.({ phase: 'verify', done: bytes, total })
  }
  return { chunks: n, bytes, mismatches, cancelled: false }
}
