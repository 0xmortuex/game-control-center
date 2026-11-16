// MP4/MOV repair: top-level box sizes, cut-off media data and trailing garbage.
//
// An MP4 is a list of boxes (32-bit size + 4-letter type, size 1 = 64-bit size follows, size 0 =
// to the end of the file). The media itself is in 'mdat'; 'moov' is the index that says where
// every frame is. Without moov the frames can only be found again with the index of a healthy
// video from the same camera, which DriveKit does not do yet, so that case is reported, not faked.

import type { Analysis, RepairResult } from './types'

interface Box {
  type: string
  start: number
  size: number
  header: number
}

interface Plan {
  boxes: Box[]
  /** New sizes for boxes whose size field is wrong, keyed by box start. */
  sizeFixes: Map<number, number>
  cutAt: number | null
  problems: string[]
  actions: string[]
  /** Set when the file cannot be repaired. */
  fatal: string | null
}

const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'dinf'])

function isFourCC(buf: Buffer, at: number): boolean {
  for (let i = at; i < at + 4; i++) {
    const c = buf[i]!
    if (c < 0x20 || c > 0x7e) return false
  }
  return true
}

type Header = { type: string; size: number; header: number } | { error: string }

function readHeader(buf: Buffer, p: number, end: number): Header {
  if (p + 8 > end) return { error: 'short' }
  if (!isFourCC(buf, p + 4)) return { error: 'garbage' }
  const type = buf.toString('latin1', p + 4, p + 8)
  const s32 = buf.readUInt32BE(p)
  if (s32 === 1) {
    if (p + 16 > end) return { error: 'short' }
    const big = buf.readBigUInt64BE(p + 8)
    if (big < 16n || big > BigInt(Number.MAX_SAFE_INTEGER)) return { error: 'garbage' }
    return { type, size: Number(big), header: 16 }
  }
  if (s32 === 0) return { type, size: end - p, header: 8 }
  if (s32 < 8) return { error: 'garbage' }
  return { type, size: s32, header: 8 }
}

/** Highest sample-chunk offset listed in moov's stco/co64 tables (where media data is still referenced). */
export function maxChunkOffset(buf: Buffer, start: number, end: number): number {
  let max = -1
  // Iterative walk with an explicit stack: deeply nested containers in a hostile file would overflow the call stack.
  const stack: [number, number][] = [[start, end]]
  while (stack.length) {
    const [from, to] = stack.pop()!
    max = Math.max(max, scanLevel(buf, from, to, stack))
  }
  return max
}

/** Scans the boxes of one level; pushes containers onto `stack` and returns the highest offset found at this level. */
function scanLevel(buf: Buffer, start: number, end: number, stack: [number, number][]): number {
  let max = -1
  for (let p = start; p < end; ) {
    const h = readHeader(buf, p, end)
    if ('error' in h || p + h.size > end) break
    const body = p + h.header
    if (CONTAINERS.has(h.type)) stack.push([body, p + h.size])
    else if ((h.type === 'stco' || h.type === 'co64') && body + 8 <= p + h.size) {
      const n = buf.readUInt32BE(body + 4)
      const w = h.type === 'stco' ? 4 : 8
      for (let i = 0; i < n && body + 8 + (i + 1) * w <= p + h.size; i++) {
        const at = body + 8 + i * w
        max = Math.max(max, w === 4 ? buf.readUInt32BE(at) : Number(buf.readBigUInt64BE(at)))
      }
    }
    p += h.size
  }
  return max
}

/** Finds a real moov box at or after `from` (its first child is mvhd, or cmov in old QuickTime). */
function findMoov(buf: Buffer, from: number): number {
  for (let q = buf.indexOf('moov', from + 4, 'latin1'); q !== -1; q = buf.indexOf('moov', q + 1, 'latin1')) {
    const start = q - 4
    const size = buf.readUInt32BE(start)
    const child = buf.toString('latin1', q + 8, q + 12)
    if (size >= 16 && start + size <= buf.length && (child === 'mvhd' || child === 'cmov')) return start
  }
  return -1
}

function plan(buf: Buffer): Plan {
  const pl: Plan = { boxes: [], sizeFixes: new Map(), cutAt: null, problems: [], actions: [], fatal: null }
  const len = buf.length
  const moovBox = () => pl.boxes.find((b) => b.type === 'moov')
  const fixSize = (b: Box, size: number, why: string) => {
    pl.problems.push(why)
    pl.actions.push(`Set the size of the ${b.type} box to ${size} bytes`)
    pl.sizeFixes.set(b.start, size)
    b.size = size
  }
  let p = 0
  while (p < len) {
    const h = readHeader(buf, p, len)
    if ('error' in h) {
      const prev = pl.boxes[pl.boxes.length - 1]
      const moov = moovBox()
      if (!moov && prev?.type === 'mdat') {
        // The mdat size is too small and the real moov follows somewhere after it.
        const m = findMoov(buf, p)
        if (m !== -1) {
          fixSize(prev, m - prev.start, 'The media data (mdat) box size is wrong')
          p = m
          continue
        }
      }
      if (moov && prev?.type === 'mdat' && maxChunkOffset(buf, moov.start + moov.header, moov.start + moov.size) >= p) {
        fixSize(prev, len - prev.start, 'The media data (mdat) box size is too small: the index refers to data after it')
        break
      }
      if (moov && maxChunkOffset(buf, moov.start + moov.header, moov.start + moov.size) >= p) {
        pl.fatal = `Unreadable data at offset ${p} is still used by the video index; this cannot be repaired`
        pl.problems.push(pl.fatal)
        break
      }
      pl.problems.push(`${len - p} bytes of unreadable data at the end of the file (from offset ${p})`)
      pl.actions.push(`Removed ${len - p} bytes of unreadable data from the end`)
      pl.cutAt = p
      break
    }
    const box: Box = { type: h.type, start: p, size: h.size, header: h.header }
    if (p + h.size > len) {
      if (h.type === 'mdat') {
        const m = moovBox() ? -1 : findMoov(buf, p + h.header)
        if (m !== -1) {
          pl.boxes.push(box)
          fixSize(box, m - p, 'The media data (mdat) box size is wrong (it runs over the index)')
          p = m
          continue
        }
        pl.boxes.push(box)
        fixSize(box, len - p, 'The file is cut off inside the media data (mdat): the box size is larger than the file')
        break
      }
      if (h.type === 'moov') {
        pl.fatal = 'The video index (moov) is cut off. Rebuilding it needs a healthy reference video from the same camera, which is not supported yet'
        pl.problems.push(pl.fatal)
        break
      }
      pl.problems.push(`The ${h.type} box at offset ${p} is cut off`)
      pl.actions.push(`Removed the cut-off ${h.type} box`)
      pl.cutAt = p
      break
    }
    pl.boxes.push(box)
    p += h.size
  }
  if (!pl.boxes.length || pl.boxes[0]!.type !== 'ftyp') pl.problems.push('No file type box (ftyp) at the start; older QuickTime files may lack it and most players still accept that (not changed)')
  if (!pl.fatal && !moovBox()) {
    pl.fatal = 'The video index (moov) is missing. Rebuilding it needs a healthy reference video from the same camera, which is not supported yet'
    pl.problems.push(pl.fatal)
  }
  if (!pl.boxes.some((b) => b.type === 'mdat')) pl.problems.push('There is no media data (mdat) box')
  return pl
}

export function analyze(buf: Buffer): Analysis {
  const pl = plan(buf)
  return { ok: pl.problems.length === 0, problems: pl.problems, repairable: !pl.fatal && pl.actions.length > 0 }
}

/**
 * Repairs `buf` IN PLACE: the box size fields are patched in the given buffer and the result is a
 * view of it, not a copy (videos can be 2 GB, and a copy doubled the memory). Callers that still
 * need the original bytes must copy them first.
 */
export function repair(buf: Buffer): RepairResult {
  const pl = plan(buf)
  if (pl.fatal) throw new Error(`Cannot repair: ${pl.fatal}`)
  if (!pl.actions.length) throw new Error('Nothing to repair: DriveKit found no box problems it can fix')
  const out = pl.cutAt === null ? buf : buf.subarray(0, pl.cutAt)
  for (const [start, size] of pl.sizeFixes) {
    if (out.readUInt32BE(start) === 1) out.writeBigUInt64BE(BigInt(size), start + 8)
    else if (size > 0xffffffff) throw new Error('Internal error: box size does not fit its 32-bit size field')
    else out.writeUInt32BE(size, start)
  }
  return { data: out, actions: pl.actions }
}

/** Top-level box layout, for tests and diagnostics. */
export function topLevelBoxes(buf: Buffer): { type: string; start: number; size: number }[] {
  const out: { type: string; start: number; size: number }[] = []
  for (let p = 0; p < buf.length; ) {
    const h = readHeader(buf, p, buf.length)
    if ('error' in h) throw new Error(`Invalid box at offset ${p}`)
    if (p + h.size > buf.length) throw new Error(`Box ${h.type} at offset ${p} runs past the end of the file`)
    out.push({ type: h.type, start: p, size: h.size })
    p += h.size
  }
  return out
}
