// File signatures for Deep Scan (file carving).
//
// Each signature recognises the start of a file and, where the format allows it, works out the
// file's exact length by walking its internal structure (chunks, boxes, segments, headers).
// Formats with no reliable length are "open-ended": the carver ends them where the next file starts.

import { crc32 } from 'node:zlib'
import type { Reader } from '../device'

export type LengthResult =
  | { kind: 'ok'; len: number; ext?: string }
  | { kind: 'unknown'; ext?: string }
  | { kind: 'invalid' }

export interface Signature {
  /** Default extension; `probe`/`length` may refine it (zip -> docx, ole -> doc, ...). */
  ext: string
  magic: Buffer
  /** Offset of `magic` from the start of the file. */
  at: number
  maxSize: number
  /** Checks the first bytes (up to 4 KiB). Returns the extension, or null to reject a false positive. */
  probe?(head: Buffer): string | null
  length?(r: Reader, start: number, max: number, head: Buffer): Promise<LengthResult>
  /** For open-ended formats: given the candidate region, returns where the file really ends. */
  trim?(region: Buffer): number
}

const KB = 1024
const MB = 1024 * KB
const GB = 1024 * MB
const TB = 1024 * GB

const ok = (len: number, ext?: string): LengthResult => ({ kind: 'ok', len, ext })
const UNKNOWN: LengthResult = { kind: 'unknown' }
const INVALID: LengthResult = { kind: 'invalid' }

const hex = (s: string): Buffer => Buffer.from(s.replace(/\s+/g, ''), 'hex')
const ascii = (s: string): Buffer => Buffer.from(s, 'latin1')

function isPrintable4(b: Buffer, at: number): boolean {
  if (b.length < at + 4) return false
  for (let i = at; i < at + 4; i++) {
    const c = b[i]!
    if (c < 0x20 || c > 0x7e) return false
  }
  return true
}

async function byteAt(r: Reader, p: number): Promise<number> {
  const b = await r.read(p, 1)
  return b.length ? b[0]! : -1
}

/** Finds `needle` at or after `p`, before `limit`. Returns the absolute position or -1. */
async function scanFor(r: Reader, p: number, limit: number, needle: Buffer): Promise<number> {
  const BS = MB
  while (p < limit) {
    const buf = await r.read(p, Math.min(BS + needle.length - 1, limit - p))
    if (buf.length < needle.length) return -1
    const i = buf.indexOf(needle)
    if (i >= 0) return p + i
    p += buf.length - needle.length + 1
  }
  return -1
}

/** Calls `check` with the absolute position of each `needle` at or after `p`, before `limit`, until it returns true. */
async function scanEach(r: Reader, p: number, limit: number, needle: Buffer, check: (at: number) => Promise<boolean>): Promise<boolean> {
  const BS = MB
  while (p < limit) {
    const buf = await r.read(p, Math.min(BS + needle.length - 1, limit - p))
    if (buf.length < needle.length) return false
    for (let i = buf.indexOf(needle); i >= 0; i = buf.indexOf(needle, i + 1)) if (await check(p + i)) return true
    p += buf.length - needle.length + 1
  }
  return false
}

/** Unsigned 64-bit field as a number, or -1 when it does not fit in a safe integer. */
function u64(b: Buffer, at: number, le = true): number {
  const v = le ? b.readBigUInt64LE(at) : b.readBigUInt64BE(at)
  return v > BigInt(Number.MAX_SAFE_INTEGER) ? -1 : Number(v)
}

/** A GUID in its on-disk (mixed-endian) byte order. */
function guid(s: string): Buffer {
  const b = Buffer.from(s.replace(/-/g, ''), 'hex')
  b.subarray(0, 4).reverse()
  b.subarray(4, 6).reverse()
  b.subarray(6, 8).reverse()
  return b
}

// ---------------------------------------------------------------- images

/** Next JPEG marker after entropy-coded data (skips stuffed 0xFF00 and restart markers). */
async function jpegNextMarker(r: Reader, p: number, limit: number): Promise<number> {
  while (p < limit) {
    const buf = await r.read(p, Math.min(64 * KB + 1, limit - p))
    if (buf.length < 2) return -1
    let i = buf.indexOf(0xff)
    while (i !== -1 && i < buf.length - 1) {
      const m = buf[i + 1]!
      if (m !== 0x00 && m !== 0xff && !(m >= 0xd0 && m <= 0xd7)) return p + i
      i = buf.indexOf(0xff, i + 1)
    }
    p += buf.length - 1
  }
  return -1
}

const jpeg: Signature = {
  ext: 'jpg',
  magic: hex('ffd8ff'),
  at: 0,
  maxSize: 64 * MB,
  probe(h) {
    const m = h[3]!
    return (m >= 0xe0 && m <= 0xef) || m === 0xdb || m === 0xfe || m === 0xc0 || m === 0xc4 ? 'jpg' : null
  },
  async length(r, start, max) {
    const limit = start + max
    let p = start + 2
    let sawScan = false
    for (let guard = 0; guard < 200000; guard++) {
      if (p + 2 > limit) return UNKNOWN
      const h = await r.read(p, 4)
      if (h.length < 2 || h[0] !== 0xff) return sawScan ? UNKNOWN : INVALID
      const m = h[1]!
      if (m === 0xff) {
        p += 1
        continue
      }
      if (m === 0xd9) return ok(p + 2 - start)
      if ((m >= 0xd0 && m <= 0xd7) || m === 0x01) {
        p += 2
        continue
      }
      if (m === 0xd8 || m === 0x00 || h.length < 4) return sawScan ? UNKNOWN : INVALID
      const segLen = h.readUInt16BE(2)
      if (segLen < 2) return INVALID
      p += 2 + segLen
      if (m === 0xda) {
        sawScan = true
        const q = await jpegNextMarker(r, p, limit)
        if (q < 0) return UNKNOWN
        p = q
      }
    }
    return UNKNOWN
  }
}

const png: Signature = {
  ext: 'png',
  magic: hex('89504e470d0a1a0a'),
  at: 0,
  maxSize: 256 * MB,
  probe: (h) => (h.toString('latin1', 12, 16) === 'IHDR' ? 'png' : null),
  async length(r, start, max) {
    let p = start + 8
    for (let guard = 0; guard < 1000000; guard++) {
      if (p + 12 - start > max) return UNKNOWN
      const h = await r.read(p, 8)
      if (h.length < 8) return UNKNOWN
      const len = h.readUInt32BE(0)
      const type = h.toString('latin1', 4, 8)
      if (!/^[A-Za-z]{4}$/.test(type) || len > 0x7fffffff) return p === start + 8 ? INVALID : UNKNOWN
      p += 12 + len
      if (type === 'IEND') return len === 0 && p - start <= max ? ok(p - start) : INVALID
    }
    return UNKNOWN
  }
}

async function gifSkipSubBlocks(r: Reader, p: number, limit: number): Promise<number> {
  for (let guard = 0; guard < 10000000 && p < limit; guard++) {
    const n = await byteAt(r, p)
    if (n < 0) return -1
    p += 1
    if (n === 0) return p
    p += n
  }
  return -1
}

const gif: Signature = {
  ext: 'gif',
  magic: ascii('GIF8'),
  at: 0,
  maxSize: 64 * MB,
  probe: (h) => ((h[4] === 0x37 || h[4] === 0x39) && h[5] === 0x61 ? 'gif' : null),
  async length(r, start, max) {
    const limit = start + max
    const lsd = await r.read(start + 6, 7)
    if (lsd.length < 7) return INVALID
    let p = start + 13
    if (lsd[4]! & 0x80) p += 3 * (1 << ((lsd[4]! & 7) + 1))
    for (let guard = 0; guard < 1000000; guard++) {
      if (p >= limit) return UNKNOWN
      const b = await byteAt(r, p)
      if (b === 0x3b) return ok(p + 1 - start)
      if (b === 0x21) {
        p = await gifSkipSubBlocks(r, p + 2, limit)
      } else if (b === 0x2c) {
        const d = await r.read(p, 10)
        if (d.length < 10) return UNKNOWN
        p += 10
        if (d[9]! & 0x80) p += 3 * (1 << ((d[9]! & 7) + 1))
        p = await gifSkipSubBlocks(r, p + 1, limit)
      } else {
        return guard === 0 ? INVALID : UNKNOWN
      }
      if (p < 0) return UNKNOWN
    }
    return UNKNOWN
  }
}

const bmp: Signature = {
  ext: 'bmp',
  magic: ascii('BM'),
  at: 0,
  maxSize: 512 * MB,
  probe(h) {
    if (h.length < 30) return null
    const size = h.readUInt32LE(2)
    const dataOff = h.readUInt32LE(10)
    const dib = h.readUInt32LE(14)
    if (h.readUInt32LE(6) !== 0) return null
    if (![12, 40, 52, 56, 108, 124].includes(dib)) return null
    if (dataOff < 14 + dib || dataOff >= size || size < 30) return null
    return 'bmp'
  },
  length: async (_r, _s, max, h) => {
    const size = h.readUInt32LE(2)
    return size <= max ? ok(size) : INVALID
  }
}

// TIFF and the camera RAW formats built on it (CR2, NEF, ARW, DNG, ORF, RW2). The length is the end of
// the furthest thing the IFDs point at: IFDs, out-of-line tag values, strips, tiles and JPEG previews.

const TIFF_TYPE_SIZE = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8, 4]
const TIFF_MAX = 512 * MB
/** Tags whose values the walk needs: data offsets/lengths and pointers to further IFDs. */
const TIFF_ARRAY_TAGS = new Set([0x0111, 0x0117, 0x0144, 0x0145, 0x014a, 0x0201, 0x0202, 0x8769, 0x8825, 0xa005])
const TIFF_EXTENTS: [number, number][] = [[0x0111, 0x0117], [0x0144, 0x0145], [0x0201, 0x0202]]

interface TiffWalk {
  end: number
  /** Some data block has no recorded length (e.g. a RAW strip with byte count 0), so the end is unknown. */
  open: boolean
  make: string
  dng: boolean
  sr2: boolean
  subIfds: boolean
}

/** Walks every reachable IFD. Returns null when the first IFD is not a plausible TIFF directory. */
async function tiffWalk(r: Reader, start: number, le: boolean, roots: number[]): Promise<TiffWalk | null> {
  const u16 = (b: Buffer, o: number) => (le ? b.readUInt16LE(o) : b.readUInt16BE(o))
  const u32 = (b: Buffer, o: number) => (le ? b.readUInt32LE(o) : b.readUInt32BE(o))
  const w: TiffWalk = { end: 8, open: false, make: '', dng: false, sr2: false, subIfds: false }
  const queue = [...roots]
  const seen = new Set<number>()
  let first = true
  while (queue.length > 0 && seen.size < 256) {
    const off = queue.shift()!
    if (seen.has(off)) continue
    seen.add(off)
    if (off < 8) {
      if (first) return null
      continue
    }
    const nb = await r.read(start + off, 2)
    const n = nb.length < 2 ? 0 : u16(nb, 0)
    if (nb.length < 2 && !first) {
      w.open = true
      continue
    }
    if (n === 0 || n > 4096) {
      if (first) return null
      continue
    }
    const ifd = await r.read(start + off + 2, n * 12 + 4)
    if (ifd.length < n * 12 + 4) {
      if (first) return null
      w.open = true
      continue
    }
    w.end = Math.max(w.end, off + 2 + n * 12 + 4)
    const arrays = new Map<number, number[]>()
    let prevTag = -1
    for (let i = 0; i < n; i++) {
      const e = i * 12
      const tag = u16(ifd, e)
      const type = u16(ifd, e + 2)
      const count = u32(ifd, e + 4)
      // The spec requires ascending tags; checking it in the first IFD rejects random bytes.
      if (first && (tag <= prevTag || type < 1 || type > 13)) return null
      prevTag = tag
      if (type < 1 || type > 13) continue
      const size = TIFF_TYPE_SIZE[type]! * count
      let vals = ifd.subarray(e + 8, e + 12)
      if (size > 4) {
        const vo = u32(ifd, e + 8)
        w.end = Math.max(w.end, vo + size)
        if (TIFF_ARRAY_TAGS.has(tag) || tag === 0x010f) {
          vals = size <= 4 * MB ? await r.read(start + vo, size) : Buffer.alloc(0)
          if (vals.length < size) {
            w.open = true
            continue
          }
        }
      }
      if (tag === 0x010f && type === 2) w.make = vals.toString('latin1', 0, size).split('\0')[0]!.trim()
      else if (tag === 0xc612) w.dng = true
      else if (tag === 0xc634) w.sr2 = true
      if (TIFF_ARRAY_TAGS.has(tag) && (type === 3 || type === 4 || type === 13)) {
        const sz = TIFF_TYPE_SIZE[type]!
        const arr: number[] = []
        for (let k = 0; k < count && (k + 1) * sz <= vals.length; k++) arr.push(sz === 2 ? u16(vals, k * 2) : u32(vals, k * 4))
        arrays.set(tag, arr)
      }
    }
    const next = u32(ifd, n * 12)
    if (next) queue.push(next)
    if (arrays.has(0x014a)) w.subIfds = true
    for (const t of [0x014a, 0x8769, 0x8825, 0xa005]) for (const o of arrays.get(t) ?? []) if (o) queue.push(o)
    for (const [offTag, lenTag] of TIFF_EXTENTS) {
      const lens = arrays.get(lenTag) ?? []
      ;(arrays.get(offTag) ?? []).forEach((o, k) => {
        const l = lens[k] ?? 0
        if (!o) return
        if (l === 0) w.open = true
        else w.end = Math.max(w.end, o + l)
      })
    }
    first = false
  }
  return w
}

function tiffSig(magic: string, le: boolean, ext: string): Signature {
  return {
    ext,
    magic: hex(magic),
    at: 0,
    maxSize: TIFF_MAX,
    async length(r, start, _max, h) {
      if (h.length < 16) return INVALID // cut-off header (the CR2 raw IFD pointer is at 12)
      const roots = [le ? h.readUInt32LE(4) : h.readUInt32BE(4)]
      const cr2 = le && h.toString('latin1', 8, 10) === 'CR'
      if (cr2) roots.push(h.readUInt32LE(12)) // the raw IFD
      const w = await tiffWalk(r, start, le, roots)
      if (!w) return INVALID
      let e = ext
      if (ext === 'tif') {
        if (cr2) e = 'cr2'
        else if (w.dng) e = 'dng'
        else if (/^nikon/i.test(w.make) && w.subIfds) e = 'nef'
        else if (/^sony/i.test(w.make) && w.sr2) e = 'arw'
      }
      if (w.open || w.end > TIFF_MAX) return { kind: 'unknown', ext: e }
      return ok(w.end, e)
    }
  }
}

const tiffLE = tiffSig('49492a00', true, 'tif')
const tiffBE = tiffSig('4d4d002a', false, 'tif')
const orfLE = tiffSig('4949524f', true, 'orf') // IIRO
const orfLE2 = tiffSig('49495253', true, 'orf') // IIRS
const orfBE = tiffSig('4d4d4f52', false, 'orf') // MMOR
const rw2 = tiffSig('49495500', true, 'rw2') // IIU\0

/** Fujifilm RAF: a fixed header pointing at the JPEG preview, the CFA header and the CFA data. */
const raf: Signature = {
  ext: 'raf',
  magic: ascii('FUJIFILMCCD-RAW '),
  at: 0,
  maxSize: GB,
  probe: (h) => (h.length >= 0x6c && /^\d{4}$/.test(h.toString('latin1', 16, 20)) ? 'raf' : null),
  length: async (_r, _s, _max, h) => {
    if (h.readUInt32BE(0x54) < 0x5c || h.readUInt32BE(0x58) === 0) return INVALID
    let end = 0x6c
    for (const at of [0x54, 0x5c, 0x64]) {
      const off = h.readUInt32BE(at)
      const len = h.readUInt32BE(at + 4)
      if (off && len) end = Math.max(end, off + len)
    }
    return ok(end)
  }
}

/** Photoshop PSD/PSB: four length-prefixed sections, then the merged image (raw or RLE has a computable size). */
const psd: Signature = {
  ext: 'psd',
  magic: ascii('8BPS'),
  at: 0,
  maxSize: 8 * GB,
  probe(h) {
    if (h.length < 26) return null
    const ver = h.readUInt16BE(4)
    if ((ver !== 1 && ver !== 2) || h.readUIntBE(6, 6) !== 0) return null
    const ch = h.readUInt16BE(12)
    if (ch < 1 || ch > 56 || ![1, 8, 16, 32].includes(h.readUInt16BE(22)) || h.readUInt16BE(24) > 9) return null
    return ver === 2 ? 'psb' : 'psd'
  },
  async length(r, start, max, h) {
    const psb = h.readUInt16BE(4) === 2
    const ext = psb ? 'psb' : 'psd'
    const ch = h.readUInt16BE(12)
    const rows = h.readUInt32BE(14)
    const cols = h.readUInt32BE(18)
    const depth = h.readUInt16BE(22)
    if (rows === 0 || cols === 0) return INVALID
    let p = 26
    // Colour mode data, image resources, layer and mask info (8-byte length in PSB).
    for (const wide of [false, false, psb]) {
      const w = wide ? 8 : 4
      const b = await r.read(start + p, w)
      if (b.length < w) return UNKNOWN
      const n = wide ? u64(b, 0, false) : b.readUInt32BE(0)
      if (n < 0) return INVALID
      p += w + n
      if (p + 2 > max) return UNKNOWN
    }
    const c = await r.read(start + p, 2)
    if (c.length < 2) return UNKNOWN
    const comp = c.readUInt16BE(0)
    p += 2
    const rowBytes = depth === 1 ? Math.ceil(cols / 8) : cols * (depth / 8)
    if (comp === 0) return ok(p + ch * rows * rowBytes, ext)
    if (comp === 1) {
      const w = psb ? 4 : 2
      const n = ch * rows
      if (n * w > 64 * MB) return { kind: 'unknown', ext }
      const t = await r.read(start + p, n * w)
      if (t.length < n * w) return UNKNOWN
      let sum = 0
      for (let k = 0; k < n; k++) sum += psb ? t.readUInt32BE(k * 4) : t.readUInt16BE(k * 2)
      return ok(p + n * w + sum, ext)
    }
    return comp === 2 || comp === 3 ? { kind: 'unknown', ext } : INVALID // ZIP-compressed image data has no stored size
  }
}

// ---------------------------------------------------------------- ISO base media (mp4, mov, heic, ...)

const ISO_TOP = new Set([
  'ftyp', 'moov', 'mdat', 'free', 'skip', 'wide', 'uuid', 'meta', 'pdin', 'moof', 'mfra', 'styp',
  'sidx', 'junk', 'pnot', 'prfl', 'PICT', 'beam', 'udta', 'emsg', 'prft', 'ssix'
])

function isoBrandExt(h: Buffer): string | null {
  const size = h.readUInt32BE(0)
  if (size < 12 || size > 512 || !isPrintable4(h, 8)) return null
  const brand = h.toString('latin1', 8, 12)
  const compat = h.toString('latin1', 16, Math.min(size, h.length))
  if (brand === 'qt  ') return 'mov'
  if (brand === 'M4A ' || brand === 'M4B ') return 'm4a'
  if (brand.startsWith('M4V')) return 'm4v'
  if (brand.startsWith('3g2')) return '3g2'
  if (brand.startsWith('3g')) return '3gp'
  if (brand === 'avif' || brand === 'avis') return 'avif'
  if (brand === 'mif1' && compat.includes('avif')) return 'avif'
  if (['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1'].includes(brand)) return 'heic'
  if (brand === 'crx ') return 'cr3'
  if (brand === 'f4v ') return 'f4v'
  return 'mp4'
}

/**
 * Walks the top-level boxes. `bare` is for old QuickTime files with no `ftyp` box: they are only
 * accepted when both the movie header (`moov`) and the media data (`mdat`) are present.
 */
async function isoLength(r: Reader, start: number, max: number, bare: boolean): Promise<LengthResult> {
  let p = start
  let boxes = 0
  let sawData = false
  const types = new Set<string>()
  for (let guard = 0; guard < 100000; guard++) {
    if (p - start >= max) break
    const h = await r.read(p, 16)
    if (h.length < 8) break
    let size = h.readUInt32BE(0)
    const type = h.toString('latin1', 4, 8)
    if (!ISO_TOP.has(type)) break
    if (size === 1) {
      if (h.length < 16) break
      const big = h.readBigUInt64BE(8)
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) return INVALID
      size = Number(big)
    } else if (size === 0) {
      if (bare && !types.has('moov')) return INVALID
      return boxes > 0 ? UNKNOWN : INVALID
    }
    if (size < 8) break
    if (type === 'mdat' || type === 'moov' || type === 'meta' || type === 'moof') sawData = true
    types.add(type)
    p += size
    boxes++
  }
  if (bare && !(types.has('moov') && types.has('mdat'))) return INVALID
  if (boxes < 2 || !sawData) return boxes ? UNKNOWN : INVALID
  if (p - start > max) return UNKNOWN
  return ok(p - start)
}

const isoMedia: Signature = {
  ext: 'mp4',
  magic: ascii('ftyp'),
  at: 4,
  maxSize: 64 * GB,
  probe: isoBrandExt,
  length: (r, start, max) => isoLength(r, start, max, false)
}

const bareMov = (box: string): Signature => ({
  ext: 'mov',
  magic: ascii(box),
  at: 4,
  maxSize: 64 * GB,
  probe: (h) => (h.readUInt32BE(0) >= 8 ? 'mov' : null),
  length: (r, start, max) => isoLength(r, start, max, true)
})
const movMoov = bareMov('moov')
const movMdat = bareMov('mdat')
const movWide = bareMov('wide')

// ---------------------------------------------------------------- RIFF (avi, wav, webp), AIFF

const riff: Signature = {
  ext: 'avi',
  magic: ascii('RIFF'),
  at: 0,
  maxSize: 64 * GB,
  probe(h) {
    const t = h.toString('latin1', 8, 12)
    if (t === 'AVI ') return 'avi'
    if (t === 'WAVE') return 'wav'
    if (t === 'WEBP') return 'webp'
    return null
  },
  length: async (r, start, max, h) => {
    let len = h.readUInt32LE(4) + 8
    if (len < 12 || len > max) return INVALID
    if (h.toString('latin1', 8, 12) !== 'AVI ') return ok(len)
    // OpenDML (AVI 2.0) files over 1 GB continue in further RIFF 'AVIX' chunks.
    for (let guard = 0; guard < 100000; guard++) {
      const x = await r.read(start + len, 12)
      if (x.length < 12 || x.toString('latin1', 0, 4) !== 'RIFF' || x.toString('latin1', 8, 12) !== 'AVIX') break
      len += x.readUInt32LE(4) + 8
    }
    return ok(len)
  }
}

/** RF64 / BW64: WAV with 64-bit sizes; the real RIFF size is in the 'ds64' chunk. */
const rf64 = (magic: string): Signature => ({
  ext: 'wav',
  magic: ascii(magic),
  at: 0,
  maxSize: 64 * GB,
  probe: (h) => (h.length >= 28 && h.toString('latin1', 8, 16) === 'WAVEds64' ? 'wav' : null),
  length: async (_r, _s, _max, h) => {
    const n = u64(h, 20)
    return n >= 28 ? ok(n + 8) : INVALID
  }
})
const wavRf64 = rf64('RF64')
const wavBw64 = rf64('BW64')

/** Sony Wave64: GUID-tagged chunks whose 64-bit size includes the 24-byte chunk header. */
const W64_WAVE = hex('77617665 f3acd311 8cd100c0 4f8edb8a')
const w64: Signature = {
  ext: 'w64',
  magic: hex('72696666 2e91cf11 a5d628db 04c10000'),
  at: 0,
  maxSize: 64 * GB,
  probe: (h) => (h.subarray(24, 40).equals(W64_WAVE) ? 'w64' : null),
  length: async (_r, _s, _max, h) => {
    const n = u64(h, 16)
    return n >= 40 ? ok(n) : INVALID
  }
}

const aiff: Signature = {
  ext: 'aif',
  magic: ascii('FORM'),
  at: 0,
  maxSize: 4 * GB,
  probe: (h) => (['AIFF', 'AIFC'].includes(h.toString('latin1', 8, 12)) ? 'aif' : null),
  length: async (_r, _s, max, h) => {
    const len = h.readUInt32BE(4) + 8
    return len >= 12 && len <= max ? ok(len) : INVALID
  }
}

// ---------------------------------------------------------------- audio

const BR_V1 = [
  [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]
]
const BR_V2 = [
  [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
  [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]
]
const SR: Record<number, number[]> = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] }

/** Length of the MPEG audio frame whose 4-byte header is `f`, or -1. */
export function mpegFrameLength(f: Buffer): number {
  if (f.length < 4 || f[0] !== 0xff || (f[1]! & 0xe0) !== 0xe0) return -1
  const ver = (f[1]! >> 3) & 3
  const layerBits = (f[1]! >> 1) & 3
  const brIdx = f[2]! >> 4
  const srIdx = (f[2]! >> 2) & 3
  if (ver === 1 || layerBits === 0 || brIdx === 0 || brIdx === 15 || srIdx === 3) return -1
  const layer = 4 - layerBits // 1, 2 or 3
  const kbps = (ver === 3 ? BR_V1 : BR_V2)[layer - 1]![brIdx]!
  const sr = SR[ver]![srIdx]!
  const pad = (f[2]! >> 1) & 1
  const br = kbps * 1000
  if (layer === 1) return (Math.floor((12 * br) / sr) + pad) * 4
  if (layer === 3 && ver !== 3) return Math.floor((72 * br) / sr) + pad
  return Math.floor((144 * br) / sr) + pad
}

const syncsafe = (b: Buffer, at: number): number =>
  ((b[at]! & 0x7f) << 21) | ((b[at + 1]! & 0x7f) << 14) | ((b[at + 2]! & 0x7f) << 7) | (b[at + 3]! & 0x7f)

const mp3: Signature = {
  ext: 'mp3',
  magic: ascii('ID3'),
  at: 0,
  maxSize: 512 * MB,
  probe(h) {
    if (h.length < 10 || h[3]! < 2 || h[3]! > 4) return null
    for (let i = 6; i < 10; i++) if (h[i]! & 0x80) return null
    return 'mp3'
  },
  async length(r, start, max, h) {
    let p = start + 10 + syncsafe(h, 6) + (h[5]! & 0x10 ? 10 : 0)
    let frames = 0
    for (let guard = 0; guard < 5000000; guard++) {
      if (p - start >= max) break
      const fl = mpegFrameLength(await r.read(p, 4))
      if (fl <= 0) break
      p += fl
      frames++
    }
    if (frames < 2) return UNKNOWN
    const tag = await r.read(p, 3)
    if (tag.toString('latin1') === 'TAG') p += 128
    return p - start <= max ? ok(p - start) : UNKNOWN
  }
}

const ogg: Signature = {
  ext: 'ogg',
  magic: ascii('OggS'),
  at: 0,
  maxSize: 4 * GB,
  probe(h) {
    if (h[4] !== 0 || !(h[5]! & 0x02)) return null // version 0, first page has BOS
    const payload = 27 + h[26]!
    const id = h.toString('latin1', payload, payload + 8)
    if (id.startsWith('OpusHead')) return 'opus'
    if (id.slice(1, 7) === 'theora') return 'ogv'
    if (id.slice(1, 5) === 'FLAC') return 'oga'
    return 'ogg'
  },
  async length(r, start, max) {
    let p = start
    const open = new Set<number>()
    let pages = 0
    for (let guard = 0; guard < 10000000; guard++) {
      if (p - start > max) return UNKNOWN
      const h = await r.read(p, 27)
      if (h.length < 27 || h.toString('latin1', 0, 4) !== 'OggS') break
      const nseg = h[26]!
      const segs = await r.read(p + 27, nseg)
      if (segs.length < nseg) break
      let body = 0
      for (const s of segs) body += s
      const flags = h[5]!
      const serial = h.readUInt32LE(14)
      if (flags & 0x02) open.add(serial)
      p += 27 + nseg + body
      pages++
      if (p - start > max) return UNKNOWN
      if (flags & 0x04) {
        open.delete(serial)
        if (open.size === 0) return ok(p - start)
      }
    }
    return pages > 1 && p - start <= max ? ok(p - start) : INVALID
  }
}

// FLAC frames carry no length, so FLAC stays open-ended; the probe insists on a STREAMINFO block first.
const flac: Signature = {
  ext: 'flac',
  magic: ascii('fLaC'),
  at: 0,
  maxSize: 2 * GB,
  probe: (h) => (h.length >= 8 && (h[4]! & 0x7f) === 0 && h.readUIntBE(5, 3) === 34 ? 'flac' : null)
}

// AMR speech (phone voice memos): a text magic, then frames whose size follows from the frame type.
// A header byte with the quality bit clear (as in zero-filled slack) ends the walk.
const AMR_NB = [12, 13, 15, 17, 19, 20, 26, 31, 5, -1, -1, -1, -1, -1, -1, 0]
const AMR_WB = [17, 23, 32, 36, 40, 46, 50, 58, 60, 5, -1, -1, -1, -1, 0, 0]

const amr = (magic: string, sizes: number[]): Signature => ({
  ext: 'amr',
  magic: ascii(magic),
  at: 0,
  maxSize: 256 * MB,
  async length(r, start, max) {
    let p = start + magic.length
    let frames = 0
    const limit = start + max
    while (p < limit) {
      const buf = await r.read(p, Math.min(64 * KB, limit - p))
      if (buf.length === 0) break
      let i = 0
      while (i < buf.length) {
        const b = buf[i]!
        const size = sizes[(b >> 3) & 0x0f]!
        if (b & 0x83 || !(b & 0x04) || size < 0) return frames > 0 ? ok(p + i - start) : INVALID
        if (i + 1 + size > buf.length && buf.length === 64 * KB) break // frame straddles the read: reread from it
        i += 1 + size
        frames++
      }
      if (i === 0) break
      p += i
    }
    return UNKNOWN
  }
})
const amrNb = amr('#!AMR\n', AMR_NB)
const amrWb = amr('#!AMR-WB\n', AMR_WB)

const midi: Signature = {
  ext: 'mid',
  magic: ascii('MThd'),
  at: 0,
  maxSize: 64 * MB,
  probe: (h) => (h.length >= 14 && h.readUInt32BE(4) === 6 ? 'mid' : null),
  async length(r, start, max, h) {
    const tracks = h.readUInt16BE(10)
    let p = start + 14
    for (let i = 0; i < tracks; i++) {
      const c = await r.read(p, 8)
      if (c.length < 8 || c.toString('latin1', 0, 4) !== 'MTrk') return i === 0 ? INVALID : ok(p - start)
      p += 8 + c.readUInt32BE(4)
      if (p - start > max) return UNKNOWN
    }
    return ok(p - start)
  }
}

// ---------------------------------------------------------------- video containers

interface Vint {
  len: number
  value: number
  unknown: boolean
}

export function readVint(b: Buffer, pos: number): Vint | null {
  const first = b[pos]
  if (first === undefined || first === 0) return null
  let len = 1
  let mask = 0x80
  while (!(first & mask)) {
    mask >>= 1
    len++
  }
  if (pos + len > b.length) return null
  let value = first & (mask - 1)
  let allOnes = value === mask - 1
  for (let i = 1; i < len; i++) {
    value = value * 256 + b[pos + i]!
    if (b[pos + i] !== 0xff) allOnes = false
  }
  return { len, value, unknown: allOnes }
}

const ebml: Signature = {
  ext: 'mkv',
  magic: hex('1a45dfa3'),
  at: 0,
  maxSize: 64 * GB,
  async length(_r, _start, max, h) {
    const hs = readVint(h, 4)
    if (!hs) return INVALID
    const bodyStart = 4 + hs.len
    const bodyEnd = bodyStart + hs.value
    if (bodyEnd + 12 > h.length) return INVALID
    let ext = 'mkv'
    const dt = h.indexOf(hex('4282'), bodyStart)
    if (dt >= 0 && dt < bodyEnd) {
      const s = readVint(h, dt + 2)
      if (s && h.toString('latin1', dt + 2 + s.len, dt + 2 + s.len + s.value) === 'webm') ext = 'webm'
    }
    if (h.readUInt32BE(bodyEnd) !== 0x18538067) return INVALID
    const ss = readVint(h, bodyEnd + 4)
    if (!ss) return INVALID
    if (ss.unknown) return { kind: 'unknown', ext }
    const len = bodyEnd + 4 + ss.len + ss.value
    return len <= max ? ok(len, ext) : { kind: 'unknown', ext }
  }
}

const ASF_HEADER = hex('3026b2758e66cf11a6d900aa0062ce6c')
const ASF_TOP = [ASF_HEADER, hex('3626b2758e66cf11a6d900aa0062ce6c'), hex('90080033b1e5cf1189f400a0c90349cb'), hex('d329e2d6da35d111903400a0c90349be')]
const ASF_VIDEO = hex('c0ef19bc4d5bcf11a8fd00805f5c442b')

const asf: Signature = {
  ext: 'wmv',
  magic: ASF_HEADER,
  at: 0,
  maxSize: 16 * GB,
  probe: (h) => (h.includes(ASF_VIDEO) ? 'wmv' : 'wma'),
  async length(r, start, max) {
    let p = start
    let n = 0
    for (let guard = 0; guard < 1000; guard++) {
      const h = await r.read(p, 24)
      if (h.length < 24) break
      const g = h.subarray(0, 16)
      if (!ASF_TOP.some((t) => t.equals(g))) break
      const big = h.readBigUInt64LE(16)
      if (big < 24n || big > BigInt(Number.MAX_SAFE_INTEGER)) break
      p += Number(big)
      n++
      if (p - start > max) return UNKNOWN
    }
    return n >= 2 ? ok(p - start) : n === 1 ? UNKNOWN : INVALID
  }
}

const flv: Signature = {
  ext: 'flv',
  magic: ascii('FLV'),
  at: 0,
  maxSize: 8 * GB,
  probe: (h) => (h.length >= 9 && h[3] === 1 && h.readUInt32BE(5) === 9 ? 'flv' : null),
  async length(r, start, max) {
    let p = start + 9 + 4
    let tags = 0
    for (let guard = 0; guard < 50000000; guard++) {
      if (p - start > max) return UNKNOWN
      const t = await r.read(p, 11)
      if (t.length < 11 || ![8, 9, 18].includes(t[0]! & 0x1f)) break
      const dataSize = t.readUIntBE(1, 3)
      p += 11 + dataSize + 4
      tags++
    }
    return tags > 0 ? ok(p - start) : INVALID
  }
}

/**
 * MPEG transport stream: fixed-size packets that each start with the sync byte 0x47. Plain TS uses
 * 188-byte packets; AVCHD/Blu-ray (.mts/.m2ts) prefix each with a 4-byte timestamp (192 bytes).
 * The probe needs every packet in the first 4 KiB to be in sync; the walk ends where sync is lost.
 */
const mpegTs = (stride: number, at: number, ext: string): Signature => ({
  ext,
  magic: hex('47'),
  at,
  maxSize: 64 * GB,
  probe(h) {
    if (h.length < 8 * stride) return null
    for (let i = at; i < h.length; i += stride) if (h[i] !== 0x47) return null
    // A run of a single repeated byte is not a stream.
    for (let i = 1; i < 16; i++) if (h[i] !== h[0]) return ext
    return null
  },
  async length(r, start, max) {
    const limit = start + max
    const per = Math.floor(MB / stride)
    let p = start
    while (p < limit) {
      const buf = await r.read(p, Math.min(per * stride, limit - p))
      const whole = Math.floor(buf.length / stride)
      for (let k = 0; k < whole; k++) if (buf[k * stride + at] !== 0x47) return ok(p + k * stride - start)
      if (whole === 0) break
      p += whole * stride
    }
    return UNKNOWN
  }
})
const ts = mpegTs(188, 0, 'ts')
const m2ts = mpegTs(192, 4, 'mts')

const mpegPs: Signature = {
  ext: 'mpg',
  magic: hex('000001ba'),
  at: 0,
  maxSize: 8 * GB,
  probe: (h) => ((h[4]! & 0xc4) === 0x44 || (h[4]! & 0xf1) === 0x21 ? 'mpg' : null)
}

// ---------------------------------------------------------------- documents

const pdf: Signature = {
  ext: 'pdf',
  magic: ascii('%PDF-'),
  at: 0,
  maxSize: 512 * MB,
  probe: (h) => (h[5]! >= 0x31 && h[5]! <= 0x39 ? 'pdf' : null),
  trim(region) {
    const i = region.lastIndexOf('%%EOF')
    if (i < 0) return region.length
    let e = i + 5
    if (region[e] === 0x0d) e++
    if (region[e] === 0x0a) e++
    return e
  }
}

const rtf: Signature = {
  ext: 'rtf',
  magic: ascii('{\\rtf1'),
  at: 0,
  maxSize: 256 * MB,
  trim(region) {
    const i = region.lastIndexOf('}')
    return i < 0 ? region.length : i + 1
  }
}

const EOCD = hex('504b0506')

function parseCdNames(cd: Buffer, limit = 5000): string[] {
  const names: string[] = []
  let p = 0
  while (p + 46 <= cd.length && names.length < limit) {
    if (cd.readUInt32LE(p) !== 0x02014b50) break
    const n = cd.readUInt16LE(p + 28)
    const e = cd.readUInt16LE(p + 30)
    const c = cd.readUInt16LE(p + 32)
    names.push(cd.toString('utf8', p + 46, p + 46 + n))
    p += 46 + n + e + c
  }
  return names
}

async function zipSubtype(r: Reader, start: number, names: string[]): Promise<string> {
  const has = (prefix: string) => names.some((n) => n.startsWith(prefix))
  if (names.includes('[Content_Types].xml')) {
    if (has('word/')) return 'docx'
    if (has('xl/')) return 'xlsx'
    if (has('ppt/')) return 'pptx'
    if (has('visio/')) return 'vsdx'
  }
  if (names[0] === 'mimetype' || names.includes('mimetype')) {
    const lh = await r.read(start, 30)
    const n = lh.readUInt16LE(26)
    const e = lh.readUInt16LE(28)
    const csize = lh.readUInt32LE(18)
    const nm = (await r.read(start + 30, n)).toString('latin1')
    if (nm === 'mimetype' && csize < 200) {
      const mt = (await r.read(start + 30 + n + e, csize)).toString('latin1')
      if (mt === 'application/epub+zip') return 'epub'
      if (mt === 'application/vnd.oasis.opendocument.text') return 'odt'
      if (mt === 'application/vnd.oasis.opendocument.spreadsheet') return 'ods'
      if (mt === 'application/vnd.oasis.opendocument.presentation') return 'odp'
      if (mt === 'application/vnd.oasis.opendocument.graphics') return 'odg'
    }
  }
  if (names.includes('AndroidManifest.xml') && names.includes('classes.dex')) return 'apk'
  if (names.some((n) => /^Payload\/[^/]+\.app\//.test(n))) return 'ipa'
  if (names.includes('META-INF/MANIFEST.MF')) return 'jar'
  return 'zip'
}

/**
 * Checks that the EOCD record at `eocd` belongs to an archive starting at `start`: its central directory
 * (or the ZIP64 one) must end exactly where the EOCD (or the ZIP64 EOCD record) begins. Returns the
 * central directory's offset and size, or null.
 */
async function zipEocdFits(r: Reader, start: number, eocd: number, e: Buffer): Promise<{ cdOff: number; cdSize: number } | null> {
  const cdSize = e.readUInt32LE(12)
  const cdOff = e.readUInt32LE(16)
  if (cdOff !== 0xffffffff && cdSize !== 0xffffffff && e.readUInt16LE(10) !== 0xffff) {
    return start + cdOff + cdSize === eocd ? { cdOff, cdSize } : null
  }
  if (eocd - 20 < start) return null
  const loc = await r.read(eocd - 20, 20)
  if (loc.length < 20 || loc.readUInt32LE(0) !== 0x07064b50) return null
  const rel = u64(loc, 8)
  if (rel < 0) return null
  const z = await r.read(start + rel, 56)
  if (z.length < 56 || z.readUInt32LE(0) !== 0x06064b50) return null
  const size64 = u64(z, 40)
  const off64 = u64(z, 48)
  return size64 >= 0 && off64 >= 0 && off64 + size64 === rel ? { cdOff: off64, cdSize: size64 } : null
}

const zip: Signature = {
  ext: 'zip',
  magic: hex('504b0304'),
  at: 0,
  maxSize: 16 * GB,
  probe: (h) => (h.length >= 30 && h.readUInt16LE(4) <= 63 && h.readUInt16LE(26) > 0 ? 'zip' : null),
  async length(r, start, max) {
    const limit = start + max
    let p = start
    let eocd = -1
    const local: string[] = []
    for (let guard = 0; guard < 2000000; guard++) {
      const h = await r.read(p, 30)
      if (h.length < 30) return UNKNOWN
      const sig = h.readUInt32LE(0)
      if (sig === 0x04034b50) {
        const flags = h.readUInt16LE(6)
        const csize = h.readUInt32LE(18)
        if (local.length < 5000) local.push((await r.read(p + 30, h.readUInt16LE(26))).toString('utf8'))
        if (flags & 0x08 || csize === 0xffffffff) {
          eocd = await scanFor(r, p + 30, limit, EOCD)
          break
        }
        p += 30 + h.readUInt16LE(26) + h.readUInt16LE(28) + csize
        if (p > limit) return UNKNOWN
        continue
      }
      if (sig === 0x02014b50 || sig === 0x06064b50 || sig === 0x06054b50) {
        eocd = await scanFor(r, p, limit, EOCD)
        break
      }
      return p === start ? INVALID : UNKNOWN
    }
    // The first EOCD found may belong to a stored ZIP inside this one, or (when this header is a
    // fragment of an archive whose start is gone) to a later, unrelated archive. Only an EOCD whose
    // central directory ends right before it is this archive's.
    let e: Buffer | null = null
    let fit: { cdOff: number; cdSize: number } | null = null
    for (let tries = 0; eocd >= 0 && tries < 64; tries++) {
      e = await r.read(eocd, 22)
      if (e.length < 22) break
      fit = await zipEocdFits(r, start, eocd, e)
      if (fit) break
      eocd = await scanFor(r, eocd + 4, limit, EOCD)
    }
    if (!fit || !e) return { kind: 'unknown', ext: await zipSubtype(r, start, local) }
    const len = eocd + 22 + e.readUInt16LE(20) - start
    if (len > max) return UNKNOWN
    const names = fit.cdSize < 64 * MB ? parseCdNames(await r.read(start + fit.cdOff, fit.cdSize)) : local
    return ok(len, await zipSubtype(r, start, names))
  }
}

const MSI_CLSID = guid('000C1084-0000-0000-C000-000000000046')

const ole2: Signature = {
  ext: 'doc',
  magic: hex('d0cf11e0a1b11ae1'),
  at: 0,
  maxSize: 2 * GB,
  async length(r, start, max, h) {
    if (h.length < 512) return INVALID // cut-off header (the DIFAT array runs to byte 512)
    const shift = h.readUInt16LE(30)
    if (shift !== 9 && shift !== 12) return INVALID
    const ss = 1 << shift
    const per = ss / 4
    const nFat = h.readUInt32LE(44)
    const dirStart = h.readUInt32LE(48)
    let difat = h.readUInt32LE(68)
    const nDifat = h.readUInt32LE(72)
    if (nFat === 0 || nFat > 4000000) return INVALID
    const fatSecs: number[] = []
    for (let i = 0; i < 109 && fatSecs.length < nFat; i++) fatSecs.push(h.readUInt32LE(76 + 4 * i))
    for (let k = 0; k < nDifat && fatSecs.length < nFat && difat < 0xfffffffa; k++) {
      const d = await r.read(start + (difat + 1) * ss, ss)
      if (d.length < ss) return UNKNOWN
      for (let i = 0; i < per - 1 && fatSecs.length < nFat; i++) fatSecs.push(d.readUInt32LE(4 * i))
      difat = d.readUInt32LE(ss - 4)
    }
    const fat: number[] = []
    let maxUsed = -1
    for (const s of fatSecs) {
      if (s >= 0xfffffffa) return INVALID
      if ((s + 2) * ss > max) return UNKNOWN
      const d = await r.read(start + (s + 1) * ss, ss)
      if (d.length < ss) return UNKNOWN
      for (let i = 0; i < per; i++) {
        const v = d.readUInt32LE(4 * i)
        if (v !== 0xffffffff) maxUsed = fat.length
        fat.push(v)
      }
    }
    if (maxUsed < 0) return INVALID
    const len = (maxUsed + 2) * ss
    if (len > max) return UNKNOWN
    // Name the file by the streams in its root directory.
    const names: string[] = []
    let rootClsid: Buffer | null = null
    let s = dirStart
    for (let n = 0; n < 32 && s < fat.length; n++) {
      const d = await r.read(start + (s + 1) * ss, ss)
      if (n === 0 && d.length >= 96) rootClsid = d.subarray(80, 96) // CLSID of the root entry
      for (let e = 0; e + 128 <= d.length; e += 128) {
        const nl = d.readUInt16LE(e + 64)
        if (nl >= 2 && nl <= 64) names.push(d.toString('utf16le', e, e + nl - 2))
      }
      s = fat[s]!
    }
    let ext = 'ole'
    if (names.includes('WordDocument')) ext = 'doc'
    else if (names.includes('Workbook') || names.includes('Book')) ext = 'xls'
    else if (names.includes('PowerPoint Document')) ext = 'ppt'
    else if (names.some((n) => n.startsWith('__substg1.0_'))) ext = 'msg'
    else if (names.includes('VisioDocument')) ext = 'vsd'
    else if (rootClsid?.equals(MSI_CLSID)) ext = 'msi' // MSI stream names are encoded, so go by the CLSID
    return ok(len, ext)
  }
}

// ---------------------------------------------------------------- archives

const sevenZip: Signature = {
  ext: '7z',
  magic: hex('377abcaf271c'),
  at: 0,
  maxSize: 64 * GB,
  // The start header (next-header offset, size and CRC) has its own CRC.
  probe: (h) => (h.length >= 32 && crc32(h.subarray(12, 32)) === h.readUInt32LE(8) ? '7z' : null),
  length: async (_r, _s, max, h) => {
    const off = h.readBigUInt64LE(12)
    const size = h.readBigUInt64LE(20)
    const len = 32n + off + size
    if (size === 0n || len > BigInt(max)) return INVALID
    return ok(Number(len))
  }
}

/** RAR 5 variable-length integer: 7 bits per byte, low bits first. */
function rarVint(b: Buffer, p: number): { value: number; len: number } | null {
  let value = 0
  for (let i = 0; i < 10 && p + i < b.length; i++) {
    const c = b[p + i]!
    value += (c & 0x7f) * 2 ** (7 * i)
    if (!(c & 0x80)) return Number.isSafeInteger(value) ? { value, len: i + 1 } : null
  }
  return null
}

/** RAR 5: blocks of CRC32, header size, header (type, flags, optional extra/data sizes), data. */
async function rar5Length(r: Reader, start: number, max: number): Promise<LengthResult> {
  let p = start + 8
  for (let guard = 0; guard < 1000000; guard++) {
    if (p - start >= max) return UNKNOWN
    const pre = await r.read(p, 7)
    if (pre.length < 7) return UNKNOWN
    const hs = rarVint(pre, 4)
    if (!hs || hs.value < 2 || hs.value > 2 * MB) return guard === 0 ? INVALID : UNKNOWN
    const head = await r.read(p + 4, hs.len + hs.value)
    if (head.length < hs.len + hs.value) return UNKNOWN
    if (crc32(head) !== pre.readUInt32LE(0)) return guard === 0 ? INVALID : UNKNOWN
    let q = hs.len
    const type = rarVint(head, q)
    if (!type) return INVALID
    q += type.len
    const flags = rarVint(head, q)
    if (!flags) return INVALID
    q += flags.len
    if (flags.value & 1) {
      const x = rarVint(head, q)
      if (!x) return INVALID
      q += x.len
    }
    let data = 0
    if (flags.value & 2) {
      const d = rarVint(head, q)
      if (!d) return INVALID
      data = d.value
    }
    if (guard === 0 && type.value !== 1) return INVALID // the main archive header comes first
    p += 4 + hs.len + hs.value + data
    if (type.value === 5) return ok(p - start) // end of archive
    if (type.value === 4 || type.value < 1 || type.value > 5) return UNKNOWN // 4: the remaining headers are encrypted
  }
  return UNKNOWN
}

/** RAR 1.5-4.x: blocks of CRC16, type, flags, header size, then (for long blocks) a data size. */
async function rar4Length(r: Reader, start: number, max: number): Promise<LengthResult> {
  let p = start + 7
  let files = 0
  for (let guard = 0; guard < 1000000; guard++) {
    if (p - start >= max) return UNKNOWN
    const h = await r.read(p, 7)
    if (h.length < 7) return UNKNOWN
    const type = h[2]!
    const flags = h.readUInt16LE(3)
    const size = h.readUInt16LE(5)
    // Archives from before RAR 3 may have no end block: they end where the blocks stop.
    const stop = (): LengthResult => (files > 0 ? ok(p - start) : guard === 0 ? INVALID : UNKNOWN)
    if (type < 0x73 || type > 0x7b || size < 7) return stop()
    const head = await r.read(p, size)
    if (head.length < size) return UNKNOWN
    if ((crc32(head.subarray(2)) & 0xffff) !== head.readUInt16LE(0)) return stop()
    if (guard === 0 && type !== 0x73) return INVALID // the main archive header comes first
    if (type === 0x73 && flags & 0x0080) return UNKNOWN // encrypted headers
    let data = 0
    if (flags & 0x8000 && size >= 11) data = head.readUInt32LE(7)
    if (type === 0x74 && flags & 0x0100 && size >= 36) data += head.readUInt32LE(32) * 2 ** 32
    if (type === 0x74) files++
    p += size + data
    if (type === 0x7b) return ok(p - start)
  }
  return UNKNOWN
}

const rar: Signature = {
  ext: 'rar',
  magic: hex('526172211a07'),
  at: 0,
  maxSize: 8 * GB,
  probe: (h) => (h[6] === 0x00 || (h[6] === 0x01 && h[7] === 0x00) ? 'rar' : null),
  length: (r, start, max, h) => (h[6] === 0x01 ? rar5Length(r, start, max) : rar4Length(r, start, max))
}

// gzip has no stored length (the ISIZE trailer is at the end), so it stays open-ended.
const gzip: Signature = {
  ext: 'gz',
  magic: hex('1f8b08'),
  at: 0,
  maxSize: 8 * GB,
  probe: (h) => ((h[3]! & 0xe0) === 0 && [0, 2, 4].includes(h[8]!) && (h[9]! <= 13 || h[9] === 255) ? 'gz' : null)
}
const bzip2: Signature = { ext: 'bz2', magic: ascii('BZh'), at: 0, maxSize: 8 * GB, probe: (h) => (h.length >= 8 && h[3]! >= 0x31 && h[3]! <= 0x39 && h.readUInt32BE(4) === 0x31415926 ? 'bz2' : null) }
/**
 * xz: the stream ends with a 12-byte footer (CRC32, backward size, flags, "YZ") at a 4-byte aligned
 * position. A footer only counts when its CRC is right, its flags repeat the header's, and the
 * backward size points at an index (which starts with a 0x00 byte).
 */
const xz: Signature = {
  ext: 'xz',
  magic: hex('fd377a585a00'),
  at: 0,
  maxSize: 8 * GB,
  probe: (h) => (h.length >= 12 && h[6] === 0 && (h[7]! & 0xf0) === 0 && crc32(h.subarray(6, 8)) === h.readUInt32LE(8) ? 'xz' : null),
  async length(r, start, max, h) {
    const flags = h.subarray(6, 8)
    let end = -1
    await scanEach(r, start + 22, start + max, ascii('YZ'), async (q) => {
      const f = q - 10
      if ((f - start) % 4 !== 0) return false
      const ft = await r.read(f, 12)
      if (ft.length < 12 || !ft.subarray(8, 10).equals(flags) || crc32(ft.subarray(4, 10)) !== ft.readUInt32LE(0)) return false
      const idx = f - (ft.readUInt32LE(4) + 1) * 4
      if (idx < start + 12 || (await byteAt(r, idx)) !== 0) return false
      end = f + 12
      return true
    })
    return end < 0 ? UNKNOWN : ok(end - start)
  }
}

/**
 * Zstandard: frame header, then blocks with 3-byte headers (last flag, type, size) and an optional
 * 4-byte checksum. Concatenated frames and skippable frames after the first are included.
 */
async function zstdLength(r: Reader, start: number, max: number): Promise<LengthResult> {
  let p = start
  let frames = 0
  const done = (): LengthResult => (frames > 0 ? ok(p - start) : INVALID)
  for (let guard = 0; guard < 100000; guard++) {
    if (p - start >= max) return frames > 0 && p - start === max ? ok(p - start) : UNKNOWN
    const m = await r.read(p, 8)
    if (m.length < 5) return frames > 0 && m.length < 4 ? ok(p - start) : UNKNOWN
    const magic = m.readUInt32LE(0)
    if (frames > 0 && (magic & 0xfffffff0) === 0x184d2a50) {
      if (m.length < 8) return UNKNOWN
      p += 8 + m.readUInt32LE(4)
      continue
    }
    if (magic !== 0xfd2fb528) return done()
    const fhd = m[4]!
    if (fhd & 0x08) return done() // reserved bit
    const single = (fhd >> 5) & 1
    const fcsFlag = fhd >> 6
    const fcs = fcsFlag === 0 ? single : [0, 2, 4, 8][fcsFlag]!
    let q = p + 5 + (single ? 0 : 1) + [0, 1, 2, 4][fhd & 3]! + fcs
    for (;;) {
      if (q - start > max) return UNKNOWN
      const bh = await r.read(q, 3)
      if (bh.length < 3) return UNKNOWN
      const v = bh.readUIntLE(0, 3)
      const type = (v >> 1) & 3
      const size = v >>> 3
      if (type === 3 || (type !== 1 && size > 128 * KB)) return done()
      q += 3 + (type === 1 ? 1 : size)
      if (v & 1) break
    }
    if (fhd & 0x04) q += 4
    p = q
    frames++
  }
  return UNKNOWN
}

const zstd: Signature = { ext: 'zst', magic: hex('28b52ffd'), at: 0, maxSize: 8 * GB, length: (r, start, max) => zstdLength(r, start, max) }

const cab: Signature = {
  ext: 'cab',
  magic: ascii('MSCF'),
  at: 0,
  maxSize: 4 * GB,
  probe: (h) => (h.length >= 36 && h.readUInt32LE(4) === 0 && h[24] === 3 && h[25] === 1 ? 'cab' : null),
  length: async (_r, _s, max, h) => {
    const len = h.readUInt32LE(8)
    return len > 36 && len <= max ? ok(len) : INVALID
  }
}

// ---------------------------------------------------------------- executables, databases, mail

const pe: Signature = {
  ext: 'exe',
  magic: ascii('MZ'),
  at: 0,
  maxSize: 4 * GB,
  probe(h) {
    if (h.length < 0x40) return null
    const lf = h.readUInt32LE(0x3c)
    if (lf < 0x40 || lf + 24 > h.length) return null
    if (h.readUInt32LE(lf) !== 0x00004550) return null
    return h.readUInt16LE(lf + 22) & 0x2000 ? 'dll' : 'exe'
  },
  async length(r, start, max, h) {
    const lf = h.readUInt32LE(0x3c)
    const nsec = h.readUInt16LE(lf + 6)
    const optSize = h.readUInt16LE(lf + 20)
    if (nsec === 0 || nsec > 96) return INVALID
    const opt = lf + 24
    const optHdr = await r.read(start + opt, optSize)
    if (optHdr.length < optSize || optSize < 2) return INVALID
    const magic = optHdr.readUInt16LE(0)
    const dd = magic === 0x20b ? 112 : magic === 0x10b ? 96 : -1
    if (dd < 0) return INVALID
    const secStart = opt + optSize
    const secs = await r.read(start + secStart, nsec * 40)
    if (secs.length < nsec * 40) return UNKNOWN
    let end = secStart + nsec * 40
    for (let i = 0; i < nsec; i++) {
      const rawSize = secs.readUInt32LE(i * 40 + 16)
      const rawPtr = secs.readUInt32LE(i * 40 + 20)
      if (rawSize && rawPtr) end = Math.max(end, rawPtr + rawSize)
    }
    // The Authenticode signature (security directory) is appended after the last section.
    if (optSize >= dd + 5 * 8 && optHdr.readUInt32LE(dd - 4) > 4) {
      const secOff = optHdr.readUInt32LE(dd + 32)
      const secSize = optHdr.readUInt32LE(dd + 36)
      if (secOff && secSize) end = Math.max(end, secOff + secSize)
    }
    return end <= max ? ok(end) : UNKNOWN
  }
}

const sqlite: Signature = {
  ext: 'sqlite',
  magic: ascii('SQLite format 3\0'),
  at: 0,
  maxSize: 64 * GB,
  length: async (_r, _s, max, h) => {
    if (h.length < 32) return INVALID // cut-off header
    let page = h.readUInt16BE(16)
    if (page === 1) page = 65536
    if (page < 512 || (page & (page - 1)) !== 0) return INVALID
    const pages = h.readUInt32BE(28)
    if (pages === 0) return UNKNOWN
    const len = page * pages
    return len <= max ? ok(len) : UNKNOWN
  }
}

const pst: Signature = {
  ext: 'pst',
  magic: ascii('!BDN'),
  at: 0,
  maxSize: 64 * GB,
  // wMagicClient: 'SM' for a PST, 'SO' for an OST (offline cache). Same layout.
  probe: (h) => {
    if (h.length < 0xc0) return null // the end-of-file field of a Unicode PST is at 0xb8
    const m = h.toString('latin1', 8, 10)
    return m === 'SM' ? 'pst' : m === 'SO' ? 'ost' : null
  },
  length: async (_r, _s, max, h) => {
    const ver = h.readUInt16LE(10)
    const eof = ver >= 23 ? Number(h.readBigUInt64LE(0xb8)) : ver === 14 || ver === 15 ? h.readUInt32LE(0xa8) : 0
    return eof > 512 && eof <= max ? ok(eof) : UNKNOWN
  }
}

// ---------------------------------------------------------------- disk images

/** ISO 9660: the primary volume descriptor at 32 KiB holds the volume size (stored both-endian). */
const iso9660: Signature = {
  ext: 'iso',
  magic: ascii('CD001'),
  at: 0x8001,
  maxSize: 64 * GB,
  async length(r, start) {
    const d = await r.read(start + 0x8000, 136)
    if (d.length < 136 || d[0] !== 1 || d[6] !== 1) return INVALID
    const blocks = d.readUInt32LE(80)
    const bs = d.readUInt16LE(128)
    if (blocks !== d.readUInt32BE(84) || bs !== d.readUInt16BE(130) || ![512, 1024, 2048].includes(bs)) return INVALID
    if (blocks * bs < 0x8800) return INVALID
    return ok(blocks * bs)
  }
}

/**
 * Dynamic/differencing VHD: a copy of the footer at the start, a dynamic header and a block table.
 * The file ends with the footer after the last allocated block. (Fixed VHDs only have a footer at
 * the end, so their start cannot be recognised; a footer with disk type 2 is ignored.)
 */
const vhd: Signature = {
  ext: 'vhd',
  magic: ascii('conectix'),
  at: 0,
  maxSize: 2 * TB,
  probe: (h) => (h.length >= 64 && h.readUInt32BE(12) === 0x00010000 && [3, 4].includes(h.readUInt32BE(60)) ? 'vhd' : null),
  async length(r, start, _max, h) {
    const dyn = u64(h, 16, false)
    if (dyn < 512 || dyn % 512) return INVALID
    const d = await r.read(start + dyn, 1024)
    if (d.length < 1024) return UNKNOWN
    if (d.toString('latin1', 0, 8) !== 'cxsparse') return INVALID
    const table = u64(d, 16, false)
    const entries = d.readUInt32BE(28)
    const block = d.readUInt32BE(32)
    if (table < 512 || entries === 0 || entries > 4 * 1024 * 1024 || block < 512 || block & (block - 1)) return INVALID
    const bitmap = Math.ceil(block / 512 / 8 / 512) * 512
    let end = Math.max(dyn + 1024, table + Math.ceil((entries * 4) / 512) * 512)
    const bat = await r.read(start + table, entries * 4)
    if (bat.length < entries * 4) return UNKNOWN
    for (let i = 0; i < entries; i++) {
      const sec = bat.readUInt32BE(i * 4)
      if (sec !== 0xffffffff) end = Math.max(end, sec * 512 + bitmap + block)
    }
    const f = await r.read(start + end, 8)
    if (f.length === 8 && f.toString('latin1') !== 'conectix') return UNKNOWN
    return ok(end + 512)
  }
}

const VHDX_BAT = guid('2DC27766-F623-4200-9D64-115E9BFD4A08')
const VHDX_METADATA = guid('8B7CA206-4790-4B9A-B8FE-575F050F886E')
const VHDX_FILE_PARAMS = guid('CAA16737-FA36-4D43-B3B6-33F0AA44E76B')
const VHDX_SECTOR_SIZE = guid('8141BF1D-A96F-4709-BA47-F233A8FAAB5F')

/**
 * VHDX: headers at 64/128 KiB, a region table at 192 KiB (BAT, metadata), and 1 MiB-aligned blocks.
 * The length is the end of the furthest region, log or allocated block (payload or sector bitmap).
 */
const vhdx: Signature = {
  ext: 'vhdx',
  magic: ascii('vhdxfile'),
  at: 0,
  maxSize: 64 * TB,
  async length(r, start) {
    let end = MB
    let heads = 0
    for (const at of [64 * KB, 128 * KB]) {
      const hd = await r.read(start + at, 80)
      if (hd.length < 80) return UNKNOWN
      if (hd.toString('latin1', 0, 4) !== 'head') continue
      heads++
      const logLen = hd.readUInt32LE(68)
      const logOff = u64(hd, 72)
      if (logOff < 0) return INVALID
      if (logLen) end = Math.max(end, logOff + logLen)
    }
    if (heads === 0) return INVALID
    const rt = await r.read(start + 192 * KB, 64 * KB)
    if (rt.length < 64 * KB) return UNKNOWN
    if (rt.toString('latin1', 0, 4) !== 'regi') return INVALID
    const n = rt.readUInt32LE(8)
    if (n === 0 || n > 2047) return INVALID
    let bat = -1
    let batLen = 0
    let meta = -1
    for (let i = 0; i < n; i++) {
      const e = 16 + i * 32
      const off = u64(rt, e + 16)
      const len = rt.readUInt32LE(e + 24)
      if (off < 0) return INVALID
      end = Math.max(end, off + len)
      const g = rt.subarray(e, e + 16)
      if (g.equals(VHDX_BAT)) [bat, batLen] = [off, len]
      else if (g.equals(VHDX_METADATA)) meta = off
    }
    if (bat < 0 || meta < 0) return INVALID
    const md = await r.read(start + meta, 64 * KB + 4 * KB)
    if (md.length < 32) return UNKNOWN
    if (md.toString('latin1', 0, 8) !== 'metadata') return INVALID
    let blockSize = 0
    let sectorSize = 0
    for (let i = 0; i < md.readUInt16LE(10) && 32 + (i + 1) * 32 <= md.length; i++) {
      const e = 32 + i * 32
      const id = md.subarray(e, e + 16)
      const off = md.readUInt32LE(e + 16)
      if (off + 4 > md.length) continue
      if (id.equals(VHDX_FILE_PARAMS)) blockSize = md.readUInt32LE(off)
      else if (id.equals(VHDX_SECTOR_SIZE)) sectorSize = md.readUInt32LE(off)
    }
    if (blockSize < MB || blockSize & (blockSize - 1) || (sectorSize !== 512 && sectorSize !== 4096)) return UNKNOWN
    if (batLen > 64 * MB) return UNKNOWN
    // Every `chunkRatio` payload entries are followed by one sector-bitmap entry.
    const chunkRatio = (2 ** 23 * sectorSize) / blockSize
    const b = await r.read(start + bat, batLen)
    if (b.length < batLen) return UNKNOWN
    for (let i = 0; i + 8 <= b.length; i += 8) {
      const v = b.readBigUInt64LE(i)
      const state = Number(v & 7n)
      if (state !== 6 && state !== 7) continue // fully / partially present
      const off = Number(v >> 20n) * MB
      const bitmap = (i / 8 + 1) % (chunkRatio + 1) === 0
      end = Math.max(end, off + (bitmap ? MB : blockSize))
    }
    return ok(end)
  }
}

/**
 * VMDK hosted sparse extent: grain directory -> grain tables -> grains. The length is the end of the
 * furthest allocated grain or metadata. Stream-optimized (compressed) VMDKs keep their directory at
 * the end and are left open-ended.
 */
const vmdk: Signature = {
  ext: 'vmdk',
  magic: ascii('KDMV'),
  at: 0,
  maxSize: 64 * TB,
  probe(h) {
    if (h.length < 77) return null
    const v = h.readUInt32LE(4)
    return v >= 1 && v <= 3 && h.toString('latin1', 73, 77) === '\n \r\n' ? 'vmdk' : null
  },
  async length(r, start, _max, h) {
    const flags = h.readUInt32LE(8)
    const cap = u64(h, 12)
    const grain = u64(h, 20)
    const descOff = u64(h, 28)
    const descSize = u64(h, 36)
    const perGT = h.readUInt32LE(44)
    const gdOff = u64(h, 56)
    const over = u64(h, 64)
    if (cap <= 0 || grain < 1 || grain > 2 ** 20 || perGT < 1 || perGT > 4096 || descOff < 0 || descSize < 0 || over < 0) return INVALID
    if (flags & 0x10000 || gdOff <= 0) return UNKNOWN
    const nGT = Math.ceil(cap / (grain * perGT))
    if (nGT > 4 * 1024 * 1024) return INVALID
    let end = Math.max(over, descOff + descSize, 1) * 512
    const gd = await r.read(start + gdOff * 512, nGT * 4)
    if (gd.length < nGT * 4) return UNKNOWN
    for (let i = 0; i < nGT; i++) {
      const gt = gd.readUInt32LE(i * 4)
      if (gt === 0) continue
      end = Math.max(end, gt * 512 + perGT * 4)
      const t = await r.read(start + gt * 512, perGT * 4)
      if (t.length < perGT * 4) return UNKNOWN
      for (let k = 0; k < perGT; k++) {
        const g = t.readUInt32LE(k * 4)
        if (g > 1) end = Math.max(end, (g + grain) * 512) // 0: unallocated, 1: zeroed grain
      }
    }
    return ok(end)
  }
}

/**
 * QCOW2: every cluster in use has a non-zero reference count, so the file ends after the highest
 * referenced cluster. (A final compressed cluster may be shorter than a cluster in the real file.)
 */
const qcow2: Signature = {
  ext: 'qcow2',
  magic: hex('514649fb'),
  at: 0,
  maxSize: 64 * TB,
  probe(h) {
    if (h.length < 72) return null // version 2 header
    const v = h.readUInt32BE(4)
    const cb = h.readUInt32BE(20)
    if (v === 3 && h.length < 100) return null // version 3 adds the refcount order at 96
    return (v === 2 || v === 3) && cb >= 9 && cb <= 21 ? 'qcow2' : null
  },
  async length(r, start, _max, h) {
    const cs = 2 ** h.readUInt32BE(20)
    const rtOff = u64(h, 48, false)
    const rtClusters = h.readUInt32BE(56)
    const order = h.readUInt32BE(4) === 3 ? h.readUInt32BE(96) : 4
    if (rtOff <= 0 || rtOff % cs || rtClusters === 0 || rtClusters * cs > 64 * MB || order > 6) return INVALID
    const bits = 2 ** order
    const perBlock = (cs * 8) / bits
    const rt = await r.read(start + rtOff, rtClusters * cs)
    if (rt.length < rtClusters * cs) return UNKNOWN
    for (let i = rt.length / 8 - 1; i >= 0; i--) {
      const blk = u64(rt, i * 8, false)
      if (blk === 0) continue
      if (blk < 0 || blk % cs) return INVALID
      const b = await r.read(start + blk, cs)
      if (b.length < cs) return UNKNOWN
      let j = cs - 1
      while (j >= 0 && b[j] === 0) j--
      if (j < 0) continue
      // For sub-byte refcounts take the highest entry the byte could hold (at most a few clusters over).
      const entry = bits >= 8 ? Math.floor((j * 8) / bits) : Math.floor(((j + 1) * 8 - 1) / bits)
      return ok((i * perBlock + entry + 1) * cs)
    }
    return INVALID
  }
}

// ---------------------------------------------------------------- fonts

const SFNT_MAX = 256 * MB

/** The OpenType checksum of a table (big-endian words, tail zero-padded), read 1 MiB at a time. Null if the data runs out. */
async function sfntChecksum(r: Reader, at: number, len: number): Promise<number | null> {
  let sum = 0
  for (let done = 0; done < len; ) {
    const want = Math.min(len - done, MB)
    const t = await r.read(at + done, want)
    if (t.length < want) return null
    const whole = want & ~3
    for (let j = 0; j < whole; j += 4) sum = (sum + t.readUInt32BE(j)) >>> 0
    if (whole < want) {
      const tail = Buffer.alloc(4)
      t.copy(tail, 0, whole, want)
      sum = (sum + tail.readUInt32BE(0)) >>> 0
    }
    done += want
  }
  return sum
}

/** TrueType/OpenType: a table directory whose binary-search fields must match the table count exactly. */
const sfnt = (magic: Buffer): Signature => ({
  ext: 'ttf',
  magic,
  at: 0,
  maxSize: SFNT_MAX,
  probe(h) {
    if (h.length < 12) return null
    const n = h.readUInt16BE(4)
    if (n < 1 || n > 200 || 12 + 16 * n > h.length) return null
    const sel = Math.floor(Math.log2(n))
    const range = 16 * 2 ** sel
    if (h.readUInt16BE(6) !== range || h.readUInt16BE(8) !== sel || h.readUInt16BE(10) !== n * 16 - range) return null
    let prev = ''
    for (let i = 0; i < n; i++) {
      const e = 12 + 16 * i
      const tag = h.toString('latin1', e, e + 4)
      if (!isPrintable4(h, e) || tag <= prev || h.readUInt32BE(e + 8) < 12 + 16 * n) return null
      prev = tag
    }
    return h.readUInt32BE(0) === 0x4f54544f ? 'otf' : 'ttf'
  },
  length: async (r, start, max, h) => {
    const count = h.readUInt16BE(4)
    let end = 0
    let total = 0
    for (let i = 0; i < count; i++) {
      const e = 12 + 16 * i
      const off = h.readUInt32BE(e + 8)
      const len = h.readUInt32BE(e + 12)
      end = Math.max(end, off + len)
      total += len
    }
    // Checked before any table is read. A font that claims more than the format allows is not a font, and
    // tables that together exceed it overlap, which also caps how much one candidate can make us read.
    if (end > SFNT_MAX || total > SFNT_MAX) return INVALID
    // Runs past the end of the device: incomplete, not bogus.
    if (end > max) return UNKNOWN
    for (let i = 0; i < count; i++) {
      const e = 12 + 16 * i
      const off = h.readUInt32BE(e + 8)
      const len = h.readUInt32BE(e + 12)
      // A table whose checksum fails means the font is fragmented (or damaged), so the range it claims
      // holds other files' data: leave the end open rather than skip over them.
      let sum = await sfntChecksum(r, start + off, len)
      if (sum === null) return UNKNOWN
      // 'head' is summed as if its checksumAdjustment field were zero.
      if (len >= 12 && h.toString('latin1', e, e + 4) === 'head') {
        const adjustment = await r.read(start + off + 8, 4)
        if (adjustment.length < 4) return UNKNOWN
        sum = (sum - adjustment.readUInt32BE(0)) >>> 0
      }
      if (sum !== h.readUInt32BE(e + 4)) return UNKNOWN
    }
    return ok(Math.ceil(end / 4) * 4) // tables are padded to 4 bytes
  }
})
const ttf = sfnt(hex('00010000'))
const ttfMac = sfnt(ascii('true'))
const otf = sfnt(ascii('OTTO'))

const SFNT_FLAVORS = [0x00010000, 0x4f54544f, 0x74727565]

/** WOFF / WOFF2 web fonts store the total file length in the header. */
const woff = (magic: string, ext: string, hdr: number): Signature => ({
  ext,
  magic: ascii(magic),
  at: 0,
  maxSize: 64 * MB,
  probe: (h) => (h.length >= 16 && SFNT_FLAVORS.includes(h.readUInt32BE(4)) && h.readUInt16BE(12) > 0 && h.readUInt16BE(14) === 0 ? ext : null),
  length: async (_r, _s, _max, h) => {
    const len = h.readUInt32BE(8)
    return len >= hdr ? ok(len) : INVALID
  }
})
const woff1 = woff('wOFF', 'woff', 44)
const woff2 = woff('wOF2', 'woff2', 48)

// ---------------------------------------------------------------- logs, executables

/** Windows event log: a 4 KiB file header followed by 64 KiB "ElfChnk" chunks. */
const evtx: Signature = {
  ext: 'evtx',
  magic: ascii('ElfFile\0'),
  at: 0,
  maxSize: 4 * GB,
  probe: (h) => (h.length >= 42 && h.readUInt32LE(32) === 128 && h.readUInt16LE(38) === 3 && h.readUInt16LE(40) === 4096 ? 'evtx' : null),
  async length(r, start, max) {
    let n = 0
    while (4096 + n * 64 * KB < max) {
      const c = await r.read(start + 4096 + n * 64 * KB, 8)
      if (c.toString('latin1') !== 'ElfChnk\0') break
      n++
    }
    return n > 0 ? ok(4096 + n * 64 * KB) : INVALID
  }
}

/** ELF: the end of the furthest program segment, section or header table. */
const elf: Signature = {
  ext: 'elf',
  magic: hex('7f454c46'),
  at: 0,
  maxSize: 4 * GB,
  probe(h) {
    if ((h[4] !== 1 && h[4] !== 2) || (h[5] !== 1 && h[5] !== 2) || h[6] !== 1) return null
    const le = h[5] === 1
    const b64 = h[4] === 2
    if (h.length < (b64 ? 64 : 52)) return null
    const type = le ? h.readUInt16LE(16) : h.readUInt16BE(16)
    if (type < 1 || type > 4 || (le ? h.readUInt32LE(20) : h.readUInt32BE(20)) !== 1) return null
    const ehsize = le ? h.readUInt16LE(b64 ? 52 : 40) : h.readUInt16BE(b64 ? 52 : 40)
    return ehsize === (b64 ? 64 : 52) ? 'elf' : null
  },
  async length(r, start, _max, h) {
    const le = h[5] === 1
    const b64 = h[4] === 2
    const u16 = (b: Buffer, o: number) => (le ? b.readUInt16LE(o) : b.readUInt16BE(o))
    const u32 = (b: Buffer, o: number) => (le ? b.readUInt32LE(o) : b.readUInt32BE(o))
    const word = (b: Buffer, o: number) => (b64 ? u64(b, o, le) : u32(b, o))
    const phoff = word(h, b64 ? 32 : 28)
    const shoff = word(h, b64 ? 40 : 32)
    const base = b64 ? 54 : 42
    const phentsize = u16(h, base)
    const phnum = u16(h, base + 2)
    const shentsize = u16(h, base + 4)
    let shnum = u16(h, base + 6)
    if (phoff < 0 || shoff < 0) return INVALID
    let end = b64 ? 64 : 52
    let interp = false
    let load = false
    if (phnum) {
      if (phentsize !== (b64 ? 56 : 32)) return INVALID
      const ph = await r.read(start + phoff, phnum * phentsize)
      if (ph.length < phnum * phentsize) return UNKNOWN
      for (let i = 0; i < phnum; i++) {
        const e = i * phentsize
        const off = word(ph, b64 ? e + 8 : e + 4)
        const size = word(ph, b64 ? e + 32 : e + 16)
        if (off < 0 || size < 0) return INVALID
        const ptype = u32(ph, e)
        // Standard segment types run 0-7; 0x60000000 and up are OS- and processor-specific (GNU, ARM...).
        // Anything else means these bytes are not a program header table.
        if (ptype > 7 && ptype < 0x60000000) return INVALID
        if (ptype === 1) load = true
        if (ptype === 3) interp = true // PT_INTERP: a dynamically linked executable
        if (size) end = Math.max(end, off + size)
      }
      end = Math.max(end, phoff + phnum * phentsize)
    }
    if (shoff) {
      if (shentsize !== (b64 ? 64 : 40)) return INVALID
      // A real section table starts with the all-zero SHT_NULL entry, and its name table is a SHT_STRTAB.
      // When the file is fragmented the table's bytes belong to something else and their offsets are
      // garbage (one claimed 4 GB on a real card and hid thousands of files). The program headers still
      // give the intended size, but a fragmented file is not contiguous, so that range holds other files'
      // data: leave the end open (it runs to the next header found) rather than skip over everything inside.
      const noSections = (): LengthResult => (load ? { kind: 'unknown', ext: u16(h, 16) === 3 && !interp ? 'so' : 'elf' } : INVALID)
      const s0 = await r.read(start + shoff, shentsize)
      if (s0.length < shentsize) return noSections()
      if (u32(s0, 4) !== 0 || word(s0, b64 ? 24 : 16) !== 0 || word(s0, 8) !== 0) return noSections()
      if (shnum === 0) {
        // More than 0xff00 sections: the real count is in section 0's size field.
        shnum = word(s0, b64 ? 32 : 20)
        if (shnum <= 0 || shnum > 1024 * 1024) return noSections()
      }
      const sh = await r.read(start + shoff, shnum * shentsize)
      if (sh.length < shnum * shentsize) return noSections()
      // e_shstrndx: 0 = no name table; 0xffff = the real index is in section 0's sh_link.
      const shstrndx = u16(h, base + 8)
      const nameTable = shstrndx === 0xffff ? u32(sh, b64 ? 40 : 24) : shstrndx
      if (shstrndx !== 0 && (nameTable >= shnum || u32(sh, nameTable * shentsize + 4) !== 3)) return noSections()
      for (let i = 0; i < shnum; i++) {
        const e = i * shentsize
        const type = u32(sh, e + 4)
        const off = word(sh, b64 ? e + 24 : e + 16)
        const size = word(sh, b64 ? e + 32 : e + 20)
        if (off < 0 || size < 0) return INVALID
        if (type !== 0 && type !== 8 && size) end = Math.max(end, off + size) // 8: SHT_NOBITS (.bss)
      }
      end = Math.max(end, shoff + shnum * shentsize)
    }
    const type = u16(h, 16)
    return ok(end, type === 1 ? 'o' : type === 3 && !interp ? 'so' : 'elf')
  }
}

const MACHO_CPUS = new Set([7, 0x01000007, 12, 0x0100000c, 0x0200000c, 18, 0x01000012])
const MACHO_MAGICS = [0xfeedface, 0xfeedfacf]

/** Mach-O (little-endian, 32/64-bit): the end of the furthest segment or code signature. */
const macho = (magic: string, b64: boolean): Signature => ({
  ext: 'macho',
  magic: hex(magic),
  at: 0,
  maxSize: 4 * GB,
  probe(h) {
    if (h.length < 24) return null
    const ft = h.readUInt32LE(12)
    const ncmds = h.readUInt32LE(16)
    if (!MACHO_CPUS.has(h.readUInt32LE(4)) || ft < 1 || ft > 12 || ncmds < 1 || ncmds > 4096 || h.readUInt32LE(20) > 4 * MB) return null
    return ft === 6 ? 'dylib' : 'macho'
  },
  async length(r, start, _max, h) {
    const ncmds = h.readUInt32LE(16)
    const size = h.readUInt32LE(20)
    const hs = b64 ? 32 : 28
    const cmds = await r.read(start + hs, size)
    if (cmds.length < size) return UNKNOWN
    let end = hs + size
    let p = 0
    for (let i = 0; i < ncmds; i++) {
      if (p + 8 > size) return INVALID
      const cmd = cmds.readUInt32LE(p)
      const cs = cmds.readUInt32LE(p + 4)
      if (cs < 8 || p + cs > size) return INVALID
      let off = 0
      let len = 0
      if (cmd === 0x19 && cs >= 72) [off, len] = [u64(cmds, p + 40), u64(cmds, p + 48)] // LC_SEGMENT_64
      else if (cmd === 0x01 && cs >= 56) [off, len] = [cmds.readUInt32LE(p + 32), cmds.readUInt32LE(p + 36)] // LC_SEGMENT
      else if (cmd === 0x1d && cs >= 16) [off, len] = [cmds.readUInt32LE(p + 8), cmds.readUInt32LE(p + 12)] // LC_CODE_SIGNATURE
      if (off < 0 || len < 0) return INVALID
      if (len) end = Math.max(end, off + len)
      p += cs
    }
    return ok(end, h.readUInt32LE(12) === 6 ? 'dylib' : 'macho')
  }
})
const macho32 = macho('cefaedfe', false)
const macho64 = macho('cffaedfe', true)

/**
 * Universal (fat) Mach-O: a big-endian table of per-architecture slices. Java class files share the
 * 0xCAFEBABE magic but have their version (>= 45) where the slice count would be.
 */
const machoFat: Signature = {
  ext: 'macho',
  magic: hex('cafebabe'),
  at: 0,
  maxSize: 8 * GB,
  probe(h) {
    if (h.length < 8) return null
    const n = h.readUInt32BE(4)
    return n >= 1 && n <= 30 && 8 + n * 20 <= h.length ? 'macho' : null
  },
  async length(r, start, _max, h) {
    const n = h.readUInt32BE(4)
    let end = 8 + n * 20
    for (let i = 0; i < n; i++) {
      const e = 8 + i * 20
      const off = h.readUInt32BE(e + 8)
      const size = h.readUInt32BE(e + 12)
      if (!MACHO_CPUS.has(h.readUInt32BE(e)) || h.readUInt32BE(e + 16) > 16 || off < 8 + n * 20 || size === 0) return INVALID
      const m = await r.read(start + off, 4)
      if (m.length === 4 && !MACHO_MAGICS.includes(m.readUInt32LE(0)) && !MACHO_MAGICS.includes(m.readUInt32BE(0))) return INVALID
      end = Math.max(end, off + size)
    }
    return ok(end)
  }
}

// ---------------------------------------------------------------- text formats

const SVG_NS = 'http://www.w3.org/2000/svg'

/**
 * SVG: the root element (after an optional BOM, XML declaration, comments and DOCTYPE) must be <svg>
 * and declare the SVG namespace, which inline SVG in HTML usually does not. Ends at the last </svg>.
 */
function svgProbe(h: Buffer): string | null {
  const s = h.toString('latin1')
  let i = s.startsWith('\xef\xbb\xbf') ? 3 : 0
  for (let guard = 0; guard < 64; guard++) {
    while (i < s.length && ' \t\r\n'.includes(s[i]!)) i++
    let j = -1
    if (s.startsWith('<?', i)) j = s.indexOf('?>', i) + 2
    else if (s.startsWith('<!--', i)) j = s.indexOf('-->', i) + 3
    else if (s.startsWith('<!DOCTYPE', i)) {
      const gt = s.indexOf('>', i)
      const sub = s.indexOf('[', i)
      j = sub >= 0 && sub < gt ? s.indexOf(']>', sub) + 2 : gt + 1
    } else break
    if (j <= i) return null
    i = j
  }
  if (!s.startsWith('<svg', i) || !' \t\r\n>'.includes(s[i + 4] ?? '')) return null
  const tagEnd = s.indexOf('>', i)
  return tagEnd >= 0 && s.slice(i, tagEnd).includes(SVG_NS) ? 'svg' : null
}

const svg = (magic: Buffer): Signature => ({
  ext: 'svg',
  magic,
  at: 0,
  maxSize: 16 * MB,
  probe: svgProbe,
  trim(region) {
    const i = region.lastIndexOf('</svg>')
    return i < 0 ? region.length : i + 6
  }
})
const svgXml = svg(ascii('<?xml'))
const svgBare = svg(ascii('<svg'))
const svgBomXml = svg(hex('efbbbf3c3f786d6c'))
const svgBom = svg(hex('efbbbf3c737667'))

export const SIGNATURES: Signature[] = [
  jpeg, png, gif, bmp, tiffLE, tiffBE, orfLE, orfLE2, orfBE, rw2, raf, psd,
  isoMedia, movMoov, movMdat, movWide, riff, wavRf64, wavBw64, w64, aiff, ebml, asf, flv, mpegPs, ts, m2ts,
  mp3, ogg, flac, midi, amrNb, amrWb,
  pdf, rtf, zip, ole2,
  sevenZip, rar, gzip, bzip2, xz, zstd, cab,
  iso9660, vhd, vhdx, vmdk, qcow2,
  ttf, ttfMac, otf, woff1, woff2,
  pe, elf, macho32, macho64, machoFat, evtx, sqlite, pst,
  svgXml, svgBare, svgBomXml, svgBom
]

/** Every extension Deep Scan can produce, for the UI. */
export const CARVED_EXTENSIONS = [
  'jpg', 'png', 'gif', 'bmp', 'tif', 'cr2', 'psd', 'mp4', 'mov', 'm4a', 'm4v', '3gp', 'heic', 'avif', 'cr3', 'f4v',
  'avi', 'wav', 'webp', 'aif', 'mkv', 'webm', 'wmv', 'wma', 'flv', 'mpg', 'mp3', 'ogg', 'opus', 'ogv', 'oga', 'flac', 'mid',
  'pdf', 'rtf', 'zip', 'docx', 'xlsx', 'pptx', 'vsdx', 'odt', 'ods', 'odp', 'epub', 'apk', 'jar',
  'doc', 'xls', 'ppt', 'msg', 'vsd', 'ole', '7z', 'rar', 'gz', 'bz2', 'xz', 'cab', 'exe', 'dll', 'sqlite', 'pst',
  'nef', 'arw', 'dng', 'orf', 'rw2', 'raf', 'psb', '3g2', 'ts', 'mts', 'w64', 'amr', 'odg', 'ipa', 'msi', 'ost', 'zst',
  'iso', 'vhd', 'vhdx', 'vmdk', 'qcow2', 'ttf', 'otf', 'woff', 'woff2', 'evtx', 'elf', 'so', 'o', 'macho', 'dylib', 'svg'
]
