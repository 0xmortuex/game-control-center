// File signatures for Deep Scan (file carving).
//
// Each signature recognises the start of a file and, where the format allows it, works out the
// file's exact length by walking its internal structure (chunks, boxes, segments, headers).
// Formats with no reliable length are "open-ended": the carver ends them where the next file starts.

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

const tiffProbe = (h: Buffer): string => (h.toString('latin1', 8, 10) === 'CR' ? 'cr2' : 'tif')
const tiffLE: Signature = { ext: 'tif', magic: hex('49492a00'), at: 0, maxSize: 256 * MB, probe: tiffProbe }
const tiffBE: Signature = { ext: 'tif', magic: hex('4d4d002a'), at: 0, maxSize: 256 * MB, probe: tiffProbe }

const psd: Signature = {
  ext: 'psd',
  magic: ascii('8BPS'),
  at: 0,
  maxSize: 2 * GB,
  probe: (h) => (h.readUInt16BE(4) === 1 || h.readUInt16BE(4) === 2 ? 'psd' : null)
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
  if (brand.startsWith('3g')) return '3gp'
  if (brand === 'avif' || brand === 'avis') return 'avif'
  if (brand === 'mif1' && compat.includes('avif')) return 'avif'
  if (['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1'].includes(brand)) return 'heic'
  if (brand === 'crx ') return 'cr3'
  if (brand === 'f4v ') return 'f4v'
  return 'mp4'
}

const isoMedia: Signature = {
  ext: 'mp4',
  magic: ascii('ftyp'),
  at: 4,
  maxSize: 64 * GB,
  probe: isoBrandExt,
  async length(r, start, max) {
    let p = start
    let boxes = 0
    let sawData = false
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
        return boxes > 0 ? UNKNOWN : INVALID
      }
      if (size < 8) break
      if (type === 'mdat' || type === 'moov' || type === 'meta' || type === 'moof') sawData = true
      p += size
      boxes++
    }
    if (boxes < 2 || !sawData) return boxes ? UNKNOWN : INVALID
    if (p - start > max) return UNKNOWN
    return ok(p - start)
  }
}

// ---------------------------------------------------------------- RIFF (avi, wav, webp), AIFF

const riff: Signature = {
  ext: 'avi',
  magic: ascii('RIFF'),
  at: 0,
  maxSize: 4 * GB,
  probe(h) {
    const t = h.toString('latin1', 8, 12)
    if (t === 'AVI ') return 'avi'
    if (t === 'WAVE') return 'wav'
    if (t === 'WEBP') return 'webp'
    return null
  },
  length: async (_r, _s, max, h) => {
    const len = h.readUInt32LE(4) + 8
    return len >= 12 && len <= max ? ok(len) : INVALID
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
    if (h[3]! < 2 || h[3]! > 4) return null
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

const flac: Signature = { ext: 'flac', magic: ascii('fLaC'), at: 0, maxSize: 2 * GB }

const midi: Signature = {
  ext: 'mid',
  magic: ascii('MThd'),
  at: 0,
  maxSize: 64 * MB,
  probe: (h) => (h.readUInt32BE(4) === 6 ? 'mid' : null),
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
  probe: (h) => (h[3] === 1 && h.readUInt32BE(5) === 9 ? 'flv' : null),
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
    }
  }
  if (names.includes('AndroidManifest.xml') && names.includes('classes.dex')) return 'apk'
  if (names.includes('META-INF/MANIFEST.MF')) return 'jar'
  return 'zip'
}

const zip: Signature = {
  ext: 'zip',
  magic: hex('504b0304'),
  at: 0,
  maxSize: 16 * GB,
  probe: (h) => (h.readUInt16LE(4) <= 63 && h.readUInt16LE(26) > 0 ? 'zip' : null),
  async length(r, start, max) {
    const limit = start + max
    let p = start
    let eocd = -1
    for (let guard = 0; guard < 2000000; guard++) {
      const h = await r.read(p, 30)
      if (h.length < 30) return UNKNOWN
      const sig = h.readUInt32LE(0)
      if (sig === 0x04034b50) {
        const flags = h.readUInt16LE(6)
        const csize = h.readUInt32LE(18)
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
    if (eocd < 0) return UNKNOWN
    const e = await r.read(eocd, 22)
    if (e.length < 22) return UNKNOWN
    const cdSize = e.readUInt32LE(12)
    const cdOff = e.readUInt32LE(16)
    const len = eocd + 22 + e.readUInt16LE(20) - start
    if (len > max) return UNKNOWN
    let names: string[] = []
    if (cdOff !== 0xffffffff && cdSize < 64 * MB && start + cdOff + cdSize <= eocd) {
      names = parseCdNames(await r.read(start + cdOff, cdSize))
    }
    return ok(len, await zipSubtype(r, start, names))
  }
}

const ole2: Signature = {
  ext: 'doc',
  magic: hex('d0cf11e0a1b11ae1'),
  at: 0,
  maxSize: 2 * GB,
  async length(r, start, max, h) {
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
    let s = dirStart
    for (let n = 0; n < 32 && s < fat.length; n++) {
      const d = await r.read(start + (s + 1) * ss, ss)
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
    return ok(len, ext)
  }
}

// ---------------------------------------------------------------- archives

const sevenZip: Signature = {
  ext: '7z',
  magic: hex('377abcaf271c'),
  at: 0,
  maxSize: 64 * GB,
  length: async (_r, _s, max, h) => {
    const off = h.readBigUInt64LE(12)
    const size = h.readBigUInt64LE(20)
    const len = 32n + off + size
    if (size === 0n || len > BigInt(max)) return INVALID
    return ok(Number(len))
  }
}

const rar: Signature = {
  ext: 'rar',
  magic: hex('526172211a07'),
  at: 0,
  maxSize: 8 * GB,
  probe: (h) => (h[6] === 0x00 || (h[6] === 0x01 && h[7] === 0x00) ? 'rar' : null)
}

const gzip: Signature = { ext: 'gz', magic: hex('1f8b08'), at: 0, maxSize: 8 * GB, probe: (h) => ((h[3]! & 0xe0) === 0 ? 'gz' : null) }
const bzip2: Signature = { ext: 'bz2', magic: ascii('BZh'), at: 0, maxSize: 8 * GB, probe: (h) => (h[3]! >= 0x31 && h[3]! <= 0x39 && h.readUInt32BE(4) === 0x31415926 ? 'bz2' : null) }
const xz: Signature = { ext: 'xz', magic: hex('fd377a585a00'), at: 0, maxSize: 8 * GB }

const cab: Signature = {
  ext: 'cab',
  magic: ascii('MSCF'),
  at: 0,
  maxSize: 4 * GB,
  probe: (h) => (h.readUInt32LE(4) === 0 && h[24] === 3 && h[25] === 1 ? 'cab' : null),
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
  probe: (h) => (h.toString('latin1', 8, 10) === 'SM' ? 'pst' : null),
  length: async (_r, _s, max, h) => {
    const ver = h.readUInt16LE(10)
    const eof = ver >= 23 ? Number(h.readBigUInt64LE(0xb8)) : ver === 14 || ver === 15 ? h.readUInt32LE(0xa8) : 0
    return eof > 512 && eof <= max ? ok(eof) : UNKNOWN
  }
}

export const SIGNATURES: Signature[] = [
  jpeg, png, gif, bmp, tiffLE, tiffBE, psd,
  isoMedia, riff, aiff, ebml, asf, flv, mpegPs,
  mp3, ogg, flac, midi,
  pdf, rtf, zip, ole2,
  sevenZip, rar, gzip, bzip2, xz, cab,
  pe, sqlite, pst
]

/** Every extension Deep Scan can produce, for the UI. */
export const CARVED_EXTENSIONS = [
  'jpg', 'png', 'gif', 'bmp', 'tif', 'cr2', 'psd', 'mp4', 'mov', 'm4a', 'm4v', '3gp', 'heic', 'avif', 'cr3', 'f4v',
  'avi', 'wav', 'webp', 'aif', 'mkv', 'webm', 'wmv', 'wma', 'flv', 'mpg', 'mp3', 'ogg', 'opus', 'ogv', 'oga', 'flac', 'mid',
  'pdf', 'rtf', 'zip', 'docx', 'xlsx', 'pptx', 'vsdx', 'odt', 'ods', 'odp', 'epub', 'apk', 'jar',
  'doc', 'xls', 'ppt', 'msg', 'vsd', 'ole', '7z', 'rar', 'gz', 'bz2', 'xz', 'cab', 'exe', 'dll', 'sqlite', 'pst'
]
