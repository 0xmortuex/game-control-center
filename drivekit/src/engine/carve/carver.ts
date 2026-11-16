import { CachedReader, type BlockDevice } from '../device'
import { SIGNATURES, type LengthResult, type Signature } from './signatures'

export interface CarvedHit {
  offset: number
  length: number
  ext: string
  /** The file runs past the end of the scanned area, so its tail is missing. */
  truncated: boolean
}

export interface CarveOptions {
  signal?: AbortSignal
  onFound(hit: CarvedHit): void
  onProgress?(done: number, total: number): void
  /** Files start on sector boundaries; 512 matches every common file system. */
  step?: number
  signatures?: Signature[]
  /**
   * Sees each chunk as it is read: `buf` holds the bytes from `pos`, and its first `lim` bytes are
   * new (the rest overlaps the next chunk). Lets other searches share this pass over the device.
   * Every chunk is passed, including ones lying wholly inside a file that was already measured
   * (those are read only because this hook is set; they are not searched for headers).
   */
  onChunk?(pos: number, buf: Buffer, lim: number): void
}

const CHUNK = 8 * 1024 * 1024
const HEAD = 4096
/** Open-ended files bigger than this are not searched for their footer. */
const TRIM_MAX = 64 * 1024 * 1024

type Index = Map<number, (Signature[] | undefined)[]>

function buildIndex(sigs: Signature[]): Index {
  const idx: Index = new Map()
  for (const s of sigs) {
    let arr = idx.get(s.at)
    if (!arr) idx.set(s.at, (arr = new Array(256)))
    const b = s.magic[0]!
    ;(arr[b] ??= []).push(s)
  }
  return idx
}

function candidates(idx: Index, buf: Buffer, o: number): Signature[] {
  const out: Signature[] = []
  for (const [at, arr] of idx) {
    const p = o + at
    const bucket = arr[buf[p]!]
    if (!bucket) continue
    for (const s of bucket) {
      if (p + s.magic.length <= buf.length && buf.compare(s.magic, 0, s.magic.length, p, p + s.magic.length) === 0) out.push(s)
    }
  }
  return out
}

/**
 * Deep Scan: walks the device sector by sector looking for known file headers.
 * When a file's length is known it skips over the file, so pictures embedded inside
 * documents are not reported twice.
 */
export async function carve(dev: BlockDevice, opts: CarveOptions): Promise<{ cancelled: boolean; count: number }> {
  const step = opts.step ?? 512
  const end = dev.size
  const reader = new CachedReader(dev)
  const idx = buildIndex(opts.signatures ?? SIGNATURES)
  const maxAt = Math.max(...[...idx.keys()])
  // `structured`: the format has a length parser that could not finish, so reaching the end of
  // the device means the file was cut off. Open-ended formats (no parser) just end there.
  let pending: { offset: number; sig: Signature; ext: string; structured: boolean } | null = null
  let skipUntil = 0
  let count = 0

  const emit = (h: CarvedHit) => {
    count++
    opts.onFound(h)
  }

  const closePending = async (stopAt: number, atDeviceEnd: boolean) => {
    if (!pending) return
    const p = pending
    pending = null
    let len = Math.min(stopAt - p.offset, p.sig.maxSize)
    if (p.sig.trim && len <= TRIM_MAX) len = p.sig.trim(await reader.read(p.offset, len))
    const truncated = atDeviceEnd && p.structured && p.offset + len === end
    if (len > 0) emit({ offset: p.offset, length: len, ext: p.ext, truncated })
  }

  for (let pos = 0; pos < end; pos += CHUNK) {
    if (opts.signal?.aborted) {
      await closePending(pos, false)
      return { cancelled: true, count }
    }
    const lim = Math.min(CHUNK, end - pos)
    const covered = skipUntil >= pos + lim
    if (covered && !opts.onChunk) {
      opts.onProgress?.(pos + lim, end)
      continue
    }
    const buf = await dev.read(pos, Math.min(CHUNK + maxAt + 16, end - pos))
    opts.onChunk?.(pos, buf, lim)
    // The chunk lies inside a file that was already measured: the hook saw it, nothing to search.
    if (covered) {
      opts.onProgress?.(pos + lim, end)
      continue
    }
    for (let o = 0; o < lim; o += step) {
      const abs = pos + o
      if (abs < skipUntil) continue
      for (const sig of candidates(idx, buf, o)) {
        // A length parser can read a lot, so a chunk full of candidates must not delay a cancel.
        if (opts.signal?.aborted) {
          await closePending(abs, false)
          return { cancelled: true, count }
        }
        const head = o + HEAD <= buf.length ? buf.subarray(o, o + HEAD) : await reader.read(abs, HEAD)
        const ext0 = sig.probe ? sig.probe(head) : sig.ext
        if (!ext0) continue
        const max = Math.min(sig.maxSize, end - abs)
        let res: LengthResult = sig.length ? await sig.length(reader, abs, max, head) : { kind: 'unknown' }
        if (res.kind === 'ok' && (!Number.isSafeInteger(res.len) || res.len <= 0)) res = { kind: 'invalid' }
        // Backstop for every parser: a length beyond the format's limit means the header is bogus.
        if (res.kind === 'ok' && res.len > sig.maxSize) res = { kind: 'invalid' }
        if (res.kind === 'invalid') continue
        await closePending(abs, false)
        if (res.kind === 'ok') {
          const truncated = res.len > end - abs
          const len = truncated ? end - abs : res.len
          emit({ offset: abs, length: len, ext: res.ext ?? ext0, truncated })
          skipUntil = abs + len
        } else {
          pending = { offset: abs, sig, ext: res.ext ?? ext0, structured: sig.length !== undefined }
        }
        break
      }
    }
    opts.onProgress?.(pos + lim, end)
  }
  await closePending(end, true)
  return { cancelled: false, count }
}
