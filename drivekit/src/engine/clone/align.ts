// SSD alignment check: partitions should start on a 1 MiB boundary so file-system clusters line
// up with flash pages and erase blocks. Misaligned partitions (old XP-era 63-sector starts) cost
// write speed and wear.

export const ALIGN_BOUNDARY = 1024 * 1024

export interface AlignInput {
  index: number
  offset: number
  size: number
  label?: string
}

export interface AlignItem extends AlignInput {
  aligned: boolean
  /** Bytes past the previous 1 MiB boundary (0 when aligned). */
  remainder: number
  /** Also aligned to 4 KiB (the minimum for 4K-sector drives). */
  aligned4k: boolean
}

export interface AlignReport {
  boundary: number
  allAligned: boolean
  items: AlignItem[]
  misaligned: AlignItem[]
}

export function alignmentReport(parts: AlignInput[], boundary = ALIGN_BOUNDARY): AlignReport {
  if (!Number.isSafeInteger(boundary) || boundary <= 0) throw new Error(`Invalid alignment boundary ${boundary}`)
  const items = parts.map((p) => {
    const remainder = p.offset % boundary
    return { ...p, aligned: remainder === 0, remainder, aligned4k: p.offset % 4096 === 0 }
  })
  const misaligned = items.filter((i) => !i.aligned)
  return { boundary, allAligned: misaligned.length === 0, items, misaligned }
}
