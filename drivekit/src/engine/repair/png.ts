// PNG repair: chunk checksums, missing IEND, trailing garbage and broken/cut-off image data.
//
// A PNG is an 8-byte signature and chunks of (length, type, data, CRC-32 over type+data). The
// pixel data is one zlib stream split over IDAT chunks; inflated it is a series of scanlines,
// each one filter byte followed by the row's pixel bytes. Zero-filled scanlines (filter 0) are
// always valid, which is how we pad an image whose data is cut off.

import { crc32, deflateSync, inflateSync, constants as zc } from 'node:zlib'
import type { Analysis, RepairResult } from './types'

export const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }
const ADAM7: [number, number, number, number][] = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2]
]
const IDAT_PIECE = 256 * 1024
/** Largest decoded image DriveKit repairs; repairing allocates (and recompresses) the whole image. */
export const MAX_RAW = 512 * 1024 * 1024

export interface PngChunk {
  type: string
  data: Buffer
  crcOk: boolean
  /** True when the file ended inside this chunk (data is what was left). */
  cut: boolean
}

export interface Ihdr {
  width: number
  height: number
  bitDepth: number
  colorType: number
  interlace: number
}

interface PngWalk {
  sigOk: boolean
  chunks: PngChunk[]
  iend: boolean
  /** Offset after the last complete chunk that was read. */
  end: number
  /** Why reading stopped before IEND, if it did. */
  stopReason: string | null
}

const isChunkType = (b: Buffer, at: number) => {
  for (let i = at; i < at + 4; i++) {
    const c = b[i]!
    if (!((c >= 65 && c <= 90) || (c >= 97 && c <= 122))) return false
  }
  return true
}

export function chunkCrc(type: string, data: Buffer): number {
  return crc32(data, crc32(Buffer.from(type, 'latin1')))
}

export function walkPng(buf: Buffer): PngWalk {
  const w: PngWalk = { sigOk: buf.subarray(0, 8).equals(PNG_SIG), chunks: [], iend: false, end: 8, stopReason: null }
  let p = 8
  while (p < buf.length) {
    if (p + 8 > buf.length) {
      w.stopReason = `The file ends inside a chunk header at offset ${p}`
      break
    }
    const len = buf.readUInt32BE(p)
    if (!isChunkType(buf, p + 4) || len > 0x7fffffff) {
      w.stopReason = `Unreadable data at offset ${p} (not a valid chunk)`
      break
    }
    const type = buf.toString('latin1', p + 4, p + 8)
    if (p + 12 + len > buf.length) {
      w.chunks.push({ type, data: buf.subarray(p + 8, Math.min(buf.length, p + 8 + len)), crcOk: false, cut: true })
      w.stopReason = `The file is cut off inside the ${type} chunk at offset ${p}`
      p = buf.length
      break
    }
    const data = buf.subarray(p + 8, p + 8 + len)
    w.chunks.push({ type, data, crcOk: buf.readUInt32BE(p + 8 + len) === chunkCrc(type, data), cut: false })
    p += 12 + len
    w.end = p
    if (type === 'IEND') {
      w.iend = true
      break
    }
  }
  return w
}

export function parseIhdr(data: Buffer): Ihdr {
  if (data.length < 13) throw new Error('The IHDR chunk is too short')
  const h: Ihdr = { width: data.readUInt32BE(0), height: data.readUInt32BE(4), bitDepth: data[8]!, colorType: data[9]!, interlace: data[12]! }
  if (!h.width || !h.height || h.width > 0x7fffffff || h.height > 0x7fffffff) throw new Error(`Invalid image size ${h.width}x${h.height} in IHDR`)
  if (CHANNELS[h.colorType] === undefined) throw new Error(`Invalid color type ${h.colorType} in IHDR`)
  if (![1, 2, 4, 8, 16].includes(h.bitDepth)) throw new Error(`Invalid bit depth ${h.bitDepth} in IHDR`)
  if (h.interlace > 1) throw new Error(`Invalid interlace method ${h.interlace} in IHDR`)
  return h
}

/** Bytes per scanline for `width` pixels, excluding the filter byte. */
export function rowBytes(h: Ihdr, width = h.width): number {
  return Math.ceil((width * CHANNELS[h.colorType]! * h.bitDepth) / 8)
}

/** Lengths (incl. filter byte) and counts of the scanlines in the inflated stream, in order. */
function scanlines(h: Ihdr): { rows: number; len: number }[] {
  if (!h.interlace) return [{ rows: h.height, len: rowBytes(h) + 1 }]
  const out: { rows: number; len: number }[] = []
  for (const [x0, y0, dx, dy] of ADAM7) {
    const w = Math.ceil((h.width - x0) / dx)
    const rows = Math.ceil((h.height - y0) / dy)
    if (w > 0 && rows > 0) out.push({ rows, len: rowBytes(h, w) + 1 })
  }
  return out
}

export function expectedRawSize(h: Ihdr): number {
  return scanlines(h).reduce((s, p) => s + p.rows * p.len, 0)
}

/** Offset of the first scanline whose filter byte is invalid (> 4), or -1. */
function badFilterAt(raw: Buffer, h: Ihdr): number {
  let p = 0
  for (const pass of scanlines(h)) {
    for (let r = 0; r < pass.rows; r++, p += pass.len) {
      if (p >= raw.length) return -1
      if (raw[p]! > 4) return p
    }
  }
  return -1
}

const tooLarge = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE'

/**
 * Inflates as much of the zlib stream as possible, but never more than `limit` bytes (pass the
 * expected size + 1: one byte more already shows the data is too long). A cut-off stream inflates
 * partially with a sync flush; for a stream corrupted in the middle, or one that inflates past the
 * limit, we binary-search the longest prefix that inflates within the limit.
 */
export function inflatePartial(z: Buffer, limit: number): { raw: Buffer; complete: boolean; error: string | null } {
  const opts = { maxOutputLength: limit }
  try {
    return { raw: inflateSync(z, opts), complete: true, error: null }
  } catch (e) {
    const error = tooLarge(e) ? 'the data decompresses to more than the image size' : (e as Error).message
    if (!tooLarge(e)) {
      try {
        return { raw: inflateSync(z, { ...opts, finishFlush: zc.Z_SYNC_FLUSH }), complete: false, error }
      } catch {
        // Corrupt in the middle, not just cut off: `error` above is what we report; the search below finds the usable part.
      }
    }
    let lo = 0
    let hi = z.length
    let best = Buffer.alloc(0)
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2)
      try {
        best = inflateSync(z.subarray(0, mid), { ...opts, finishFlush: zc.Z_SYNC_FLUSH })
        lo = mid
      } catch {
        // This prefix already contains the corruption (or inflates past the limit): search shorter prefixes.
        hi = mid - 1
      }
    }
    return { raw: best, complete: false, error }
  }
}

interface Diagnosis {
  walk: PngWalk
  ihdr: Ihdr | null
  ihdrError: string | null
  badCrc: string[]
  raw: { raw: Buffer; complete: boolean; error: string | null } | null
  expected: number
  badFilter: number
  trailing: number
}

function diagnose(buf: Buffer): Diagnosis {
  const walk = walkPng(buf)
  let ihdr: Ihdr | null = null
  let ihdrError: string | null = null
  const first = walk.chunks[0]
  if (!first || first.type !== 'IHDR') ihdrError = 'The IHDR chunk (image size and format) is missing'
  else {
    try {
      ihdr = parseIhdr(first.data)
    } catch (e) {
      ihdrError = (e as Error).message
    }
  }
  const badCrc = walk.chunks.filter((c) => !c.crcOk && !c.cut).map((c) => c.type)
  const idat = walk.chunks.filter((c) => c.type === 'IDAT')
  const expected = ihdr ? expectedRawSize(ihdr) : 0
  if (ihdr && expected > MAX_RAW) {
    ihdrError = `The image is too large to repair (${ihdr.width}x${ihdr.height}, ${Math.round(expected / 1024 / 1024)} MB of pixel data; DriveKit repairs up to ${MAX_RAW / 1024 / 1024} MB)`
    ihdr = null
  }
  // Without a usable IHDR the image cannot be repaired, so its data is not inflated at all (only noted as present).
  const raw = !idat.length ? null : ihdr ? inflatePartial(Buffer.concat(idat.map((c) => c.data)), expected + 1) : { raw: Buffer.alloc(0), complete: true, error: null }
  const badFilter = ihdr && raw ? badFilterAt(raw.raw, ihdr) : -1
  const trailing = walk.iend ? buf.length - walk.end : 0
  return { walk, ihdr, ihdrError, badCrc, raw, expected, badFilter, trailing }
}

function dataBroken(d: Diagnosis): boolean {
  return !!d.raw && (!d.raw.complete || d.raw.raw.length !== d.expected || d.badFilter >= 0)
}

export function analyze(buf: Buffer): Analysis {
  const d = diagnose(buf)
  const problems: string[] = []
  if (!d.walk.sigOk) problems.push('The PNG signature is damaged')
  if (d.ihdrError) problems.push(d.ihdrError)
  if (d.ihdr && d.ihdr.colorType === 3 && !d.walk.chunks.some((c) => c.type === 'PLTE')) problems.push('The palette (PLTE) of this palette image is missing')
  if (d.badCrc.length) problems.push(`${d.badCrc.length} chunk checksum(s) are wrong (${[...new Set(d.badCrc)].join(', ')})`)
  if (d.walk.stopReason) problems.push(d.walk.stopReason)
  if (!d.walk.iend) problems.push('The end chunk (IEND) is missing')
  if (d.trailing > 0) problems.push(`${d.trailing} bytes of extra data after the end chunk`)
  if (!d.raw) problems.push('There is no image data (IDAT)')
  else if (d.ihdr) {
    if (d.raw.error) problems.push(`The compressed image data is damaged or cut off (${d.raw.error})`)
    if (d.raw.raw.length < d.expected) problems.push(`Only ${Math.round((100 * d.raw.raw.length) / d.expected)}% of the image data could be read`)
    if (d.raw.raw.length > d.expected) problems.push('The image data is longer than the image size says')
    if (d.badFilter >= 0) problems.push(`The image data is corrupt from row data offset ${d.badFilter} (invalid filter byte)`)
  }
  const fatal = !!d.ihdrError || !d.raw || (d.ihdr?.colorType === 3 && !d.walk.chunks.some((c) => c.type === 'PLTE'))
  return { ok: problems.length === 0, problems, repairable: problems.length > 0 && !fatal }
}

function chunkBytes(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(data.length, 0)
  head.write(type, 4, 'latin1')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(chunkCrc(type, data), 0)
  return Buffer.concat([head, data, crc])
}

export function repair(buf: Buffer): RepairResult {
  const d = diagnose(buf)
  if (d.ihdrError) throw new Error(`Cannot repair: ${d.ihdrError}`)
  if (!d.raw) throw new Error('Cannot repair: the file has no image data')
  const h = d.ihdr!
  if (h.colorType === 3 && !d.walk.chunks.some((c) => c.type === 'PLTE')) throw new Error('Cannot repair: the palette of this palette image is missing')
  const actions: string[] = []
  if (!d.walk.sigOk) actions.push('Restored the PNG signature')
  if (d.badCrc.length) actions.push(`Recomputed ${d.badCrc.length} wrong chunk checksum(s)`)

  let newIdat: Buffer[] | null = null
  if (dataBroken(d)) {
    let raw = d.raw.raw
    if (d.badFilter >= 0) {
      raw = raw.subarray(0, d.badFilter)
      actions.push('Dropped image rows after the first corrupt row')
    }
    if (raw.length > d.expected) {
      raw = raw.subarray(0, d.expected)
      actions.push('Dropped extra image data beyond the image size')
    }
    if (raw.length < d.expected) {
      const pct = Math.round((100 * raw.length) / d.expected)
      // Zero bytes are valid scanlines (filter 0, black/transparent pixels), interlaced or not.
      raw = Buffer.concat([raw, Buffer.alloc(d.expected - raw.length)])
      actions.push(`Recovered ${pct}% of the image data and filled the missing rows with black/transparent pixels`)
    }
    const z = deflateSync(raw)
    newIdat = []
    for (let i = 0; i < z.length; i += IDAT_PIECE) newIdat.push(z.subarray(i, i + IDAT_PIECE))
    actions.push('Rebuilt the image data (IDAT) as a valid compressed stream')
  }

  const parts: Buffer[] = [PNG_SIG]
  let idatWritten = false
  for (const c of d.walk.chunks) {
    if (c.type === 'IEND') continue
    if (c.type === 'IDAT') {
      if (newIdat) {
        if (!idatWritten) for (const piece of newIdat) parts.push(chunkBytes('IDAT', piece))
        idatWritten = true
        continue
      }
      if (c.cut) throw new Error('Internal error: a cut-off IDAT chunk was not rebuilt')
    } else if (c.cut) {
      actions.push(`Dropped the cut-off ${c.type} chunk`)
      continue
    }
    parts.push(chunkBytes(c.type, c.data))
  }
  if (d.walk.stopReason && !d.walk.chunks.some((c) => c.cut)) actions.push('Dropped unreadable data after the last valid chunk')
  if (!d.walk.iend) actions.push('Added the missing end chunk (IEND)')
  if (d.trailing > 0) actions.push(`Removed ${d.trailing} bytes of extra data after the end chunk`)
  parts.push(chunkBytes('IEND', Buffer.alloc(0)))
  if (!actions.length) throw new Error('Nothing to repair: the image has no problems DriveKit can detect')
  return { data: Buffer.concat(parts), actions }
}
