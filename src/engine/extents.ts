import type { BlockDevice } from './device'
import type { Extent } from '../shared/types'

export function extentsLength(extents: Extent[]): number {
  return extents.reduce((n, e) => n + e.length, 0)
}

/** Reads bytes [offset, offset+length) of the file made by concatenating `extents`. Sparse runs read as zeros. */
export async function readLogical(dev: BlockDevice, extents: Extent[], offset: number, length: number): Promise<Buffer> {
  const total = extentsLength(extents)
  const want = Math.max(0, Math.min(length, total - offset))
  const out = Buffer.alloc(want)
  let pos = 0
  for (const e of extents) {
    const eStart = pos
    const eEnd = pos + e.length
    pos = eEnd
    if (eEnd <= offset) continue
    if (eStart >= offset + want) break
    if (e.offset < 0) continue
    const from = Math.max(offset, eStart)
    const to = Math.min(offset + want, eEnd)
    const at = e.offset + (from - eStart)
    const b = await dev.read(at, to - from)
    if (b.length < to - from) throw new Error(`Short read at device offset ${at}: got ${b.length} of ${to - from} bytes`)
    b.copy(out, from - offset)
  }
  return out
}

/** Merges adjacent extents. */
export function mergeExtents(extents: Extent[]): Extent[] {
  const out: Extent[] = []
  for (const e of extents) {
    const last = out[out.length - 1]
    if (last && last.offset >= 0 && e.offset >= 0 && last.offset + last.length === e.offset) last.length += e.length
    else if (last && last.offset < 0 && e.offset < 0) last.length += e.length
    else out.push({ ...e })
  }
  return out
}

/** Cuts a run list down to `size` bytes. */
export function trimExtents(extents: Extent[], size: number): Extent[] {
  const out: Extent[] = []
  let left = size
  for (const e of extents) {
    if (left <= 0) break
    const len = Math.min(e.length, left)
    out.push({ offset: e.offset, length: len })
    left -= len
  }
  return out
}

/** Shifts real (non-sparse) extents by `delta` bytes, e.g. partition-relative to disk-absolute. */
export function shiftExtents(extents: Extent[], delta: number): Extent[] {
  return extents.map((e) => (e.offset < 0 ? { ...e } : { offset: e.offset + delta, length: e.length }))
}
