// Builders for small, structurally valid sample files, so tests can break them on purpose.

import { crc32, deflateRawSync, deflateSync, constants as zc } from 'node:zlib'

// ---------------------------------------------------------------- JPEG

const seg = (marker: number, body: Buffer) => {
  const h = Buffer.from([0xff, marker, 0, 0])
  h.writeUInt16BE(body.length + 2, 2)
  return Buffer.concat([h, body])
}

/**
 * A baseline greyscale JPEG whose every 8x8 block is flat grey: with one-code Huffman tables each
 * block is two 0 bits (DC difference 0, end of block). `marker` bytes are used as scan data instead
 * when given, so tests can place FF stuffing inside the scan.
 */
export function makeJpeg(o: { w?: number; h?: number; thumbnail?: boolean; scan?: Buffer } = {}): Buffer {
  const w = o.w ?? 64
  const h = o.h ?? 64
  const blocks = Math.ceil(w / 8) * Math.ceil(h / 8)
  const bits = blocks * 2
  const scan = o.scan ?? Buffer.alloc(Math.ceil(bits / 8))
  if (!o.scan && bits % 8) scan[scan.length - 1] = (1 << (8 - (bits % 8))) - 1
  const sof = Buffer.from([8, h >> 8, h & 0xff, w >> 8, w & 0xff, 1, 1, 0x11, 0])
  const dht = (cls: number) => Buffer.concat([Buffer.from([cls]), Buffer.from([1, ...new Array(15).fill(0)]), Buffer.from([0])])
  const parts: Buffer[] = [Buffer.from([0xff, 0xd8]), seg(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1'))]
  if (o.thumbnail) parts.push(seg(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), makeJpeg({ w: 8, h: 8 })])))
  parts.push(
    seg(0xdb, Buffer.concat([Buffer.from([0]), Buffer.alloc(64, 1)])),
    seg(0xc0, sof),
    seg(0xc4, dht(0x00)),
    seg(0xc4, dht(0x10)),
    seg(0xda, Buffer.from([1, 1, 0x00, 0, 63, 0])),
    scan,
    Buffer.from([0xff, 0xd9])
  )
  return Buffer.concat(parts)
}

// ---------------------------------------------------------------- PNG

export function pngChunk(type: string, data: Buffer): Buffer {
  const h = Buffer.alloc(8)
  h.writeUInt32BE(data.length, 0)
  h.write(type, 4, 'latin1')
  const c = Buffer.alloc(4)
  c.writeUInt32BE(crc32(data, crc32(Buffer.from(type, 'latin1'))), 0)
  return Buffer.concat([h, data, c])
}

/** Deterministic pseudo-random bytes (so compressed data is not trivially small). */
export function noise(n: number, seed = 1): Buffer {
  const b = Buffer.alloc(n)
  let x = seed
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff
    b[i] = x >> 16
  }
  return b
}

export function makePng(o: { w?: number; h?: number; pieces?: number } = {}): { png: Buffer; raw: Buffer; rowBytes: number; w: number; h: number } {
  const w = o.w ?? 37
  const h = o.h ?? 20
  const rowBytes = w * 3
  const rows: Buffer[] = []
  for (let y = 0; y < h; y++) rows.push(Buffer.from([y % 3]), noise(rowBytes, y + 7))
  const raw = Buffer.concat(rows)
  const z = deflateSync(raw)
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const pieces = o.pieces ?? 3
  const step = Math.ceil(z.length / pieces)
  const idat: Buffer[] = []
  for (let i = 0; i < z.length; i += step) idat.push(pngChunk('IDAT', z.subarray(i, i + step)))
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', ihdr), pngChunk('tEXt', Buffer.from('Comment\0test', 'latin1')), ...idat, pngChunk('IEND', Buffer.alloc(0))])
  return { png, raw, rowBytes, w, h }
}

/** Walks a PNG strictly; throws on any structural error. Returns chunks with CRC validity. */
export function readPng(buf: Buffer): { type: string; data: Buffer; crcOk: boolean }[] {
  if (!buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) throw new Error('bad signature')
  const out: { type: string; data: Buffer; crcOk: boolean }[] = []
  let p = 8
  while (p < buf.length) {
    const len = buf.readUInt32BE(p)
    const type = buf.toString('latin1', p + 4, p + 8)
    if (p + 12 + len > buf.length) throw new Error(`chunk ${type} overruns`)
    const data = buf.subarray(p + 8, p + 8 + len)
    out.push({ type, data, crcOk: buf.readUInt32BE(p + 8 + len) === crc32(data, crc32(Buffer.from(type, 'latin1'))) })
    p += 12 + len
    if (type === 'IEND') break
  }
  if (p !== buf.length) throw new Error('data after IEND')
  return out
}

// ---------------------------------------------------------------- ZIP

export interface ZipIn {
  name: string
  data: Buffer
  method: 0 | 8
  descriptor?: 'sig' | 'nosig'
}

export function makeZip(entries: ZipIn[]): { zip: Buffer; cdOffset: number; offsets: number[] } {
  const locals: Buffer[] = []
  const central: Buffer[] = []
  const offsets: number[] = []
  let off = 0
  for (const e of entries) {
    const comp = e.method === 8 ? deflateRawSync(e.data) : e.data
    const crc = crc32(e.data)
    const name = Buffer.from(e.name, 'utf8')
    const flags = 0x800 | (e.descriptor ? 8 : 0)
    const lh = Buffer.alloc(30)
    lh.writeUInt32LE(0x04034b50, 0)
    lh.writeUInt16LE(20, 4)
    lh.writeUInt16LE(flags, 6)
    lh.writeUInt16LE(e.method, 8)
    lh.writeUInt16LE(0x6000, 10)
    lh.writeUInt16LE(0x5a21, 12)
    if (!e.descriptor) {
      lh.writeUInt32LE(crc, 14)
      lh.writeUInt32LE(comp.length, 18)
      lh.writeUInt32LE(e.data.length, 22)
    }
    lh.writeUInt16LE(name.length, 26)
    const parts = [lh, name, comp]
    if (e.descriptor) {
      const d = Buffer.alloc(e.descriptor === 'sig' ? 16 : 12)
      let q = 0
      if (e.descriptor === 'sig') {
        d.writeUInt32LE(0x08074b50, 0)
        q = 4
      }
      d.writeUInt32LE(crc, q)
      d.writeUInt32LE(comp.length, q + 4)
      d.writeUInt32LE(e.data.length, q + 8)
      parts.push(d)
    }
    const ch = Buffer.alloc(46)
    ch.writeUInt32LE(0x02014b50, 0)
    ch.writeUInt16LE(20, 4)
    ch.writeUInt16LE(20, 6)
    ch.writeUInt16LE(flags, 8)
    ch.writeUInt16LE(e.method, 10)
    ch.writeUInt32LE(crc, 16)
    ch.writeUInt32LE(comp.length, 20)
    ch.writeUInt32LE(e.data.length, 24)
    ch.writeUInt16LE(name.length, 28)
    ch.writeUInt32LE(off, 42)
    central.push(ch, name)
    offsets.push(off)
    for (const b of parts) {
      locals.push(b)
      off += b.length
    }
  }
  const cd = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(cd.length, 12)
  end.writeUInt32LE(off, 16)
  return { zip: Buffer.concat([...locals, cd, end]), cdOffset: off, offsets }
}

// ---------------------------------------------------------------- PDF

/** A small PDF with correct offsets. `objects[i]` is the body of object i+1. */
export function makePdf(objects: string[]): Buffer {
  let out = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n'
  const offs: number[] = []
  objects.forEach((body, i) => {
    offs.push(out.length)
    out += `${i + 1} 0 obj\n${body}\nendobj\n`
  })
  const xref = out.length
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f\r\n`
  for (const o of offs) out += `${String(o).padStart(10, '0')} 00000 n\r\n`
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 4 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(out, 'latin1')
}

export const PDF_OBJECTS = [
  '<< /Type /Catalog /Pages 2 0 R >>',
  '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 5 0 R >>',
  '<< /Title (Test) >>',
  '<< /Length 33 >>\nstream\nBT /F1 12 Tf 20 100 Td (Hi) Tj ET\nendstream'
]

// ---------------------------------------------------------------- MP4

export function box(type: string, ...payload: Buffer[]): Buffer {
  const body = Buffer.concat(payload)
  const h = Buffer.alloc(8)
  h.writeUInt32BE(body.length + 8, 0)
  h.write(type, 4, 'latin1')
  return Buffer.concat([h, body])
}

/** ftyp + moov (with an stco pointing into mdat) + mdat. */
export function makeMp4(mediaLen = 4000, moovFirst = true): { mp4: Buffer; mdatAt: number } {
  const ftyp = box('ftyp', Buffer.from('isom\0\0\x02\0isomiso2mp41', 'latin1'))
  const mvhd = box('mvhd', Buffer.alloc(100))
  const stcoFor = (offs: number[]) => {
    const b = Buffer.alloc(8 + 4 * offs.length)
    b.writeUInt32BE(offs.length, 4)
    offs.forEach((o, i) => b.writeUInt32BE(o, 8 + 4 * i))
    return box('stco', b)
  }
  const moovFor = (offs: number[]) => box('moov', mvhd, box('trak', box('mdia', box('minf', box('stbl', stcoFor(offs))))))
  const moovLen = moovFor([0, 0]).length
  const mdatAt = moovFirst ? ftyp.length + moovLen : ftyp.length
  const offs = [mdatAt + 8, mdatAt + 8 + Math.floor(mediaLen / 2)]
  const mdat = box('mdat', noise(mediaLen, 3))
  const mp4 = moovFirst ? Buffer.concat([ftyp, moovFor(offs), mdat]) : Buffer.concat([ftyp, mdat, moovFor(offs)])
  return { mp4, mdatAt }
}

// ---------------------------------------------------------------- Hostile inputs

const BOMB_BLOCK = 16 * 1024 * 1024
const BOMB_COPIES = 64

/** Raw deflate data of about 1 MB that inflates to 1 GiB of zeros (sync-flushed blocks repeated, then a final empty block). */
export function deflateBomb(): { raw: Buffer; inflated: number } {
  const chunk = deflateRawSync(Buffer.alloc(BOMB_BLOCK), { finishFlush: zc.Z_SYNC_FLUSH })
  return { raw: Buffer.concat([...new Array<Buffer>(BOMB_COPIES).fill(chunk), Buffer.from([3, 0])]), inflated: BOMB_BLOCK * BOMB_COPIES }
}

/** The same bomb as a zlib stream (header + Adler-32), as used by PNG and PDF. */
export function zlibBomb(): Buffer {
  const { raw, inflated } = deflateBomb()
  // Adler-32 of n zero bytes: A = 1, B = n mod 65521.
  const adler = Buffer.alloc(4)
  adler.writeUInt32BE((((inflated % 65521) << 16) | 1) >>> 0, 0)
  return Buffer.concat([Buffer.from([0x78, 0x9c]), raw, adler])
}

/** One local ZIP entry with exactly the header fields given (no checks, so it can lie). */
export function zipLocal(o: { name: string; data: Buffer; method?: number; flags?: number; crc?: number; csize?: number; usize?: number }): Buffer {
  const name = Buffer.from(o.name, 'latin1')
  const lh = Buffer.alloc(30)
  lh.writeUInt32LE(0x04034b50, 0)
  lh.writeUInt16LE(20, 4)
  lh.writeUInt16LE(o.flags ?? 0, 6)
  lh.writeUInt16LE(o.method ?? 0, 8)
  lh.writeUInt32LE(o.crc ?? 0, 14)
  lh.writeUInt32LE(o.csize ?? o.data.length, 18)
  lh.writeUInt32LE(o.usize ?? o.data.length, 22)
  lh.writeUInt16LE(name.length, 26)
  return Buffer.concat([lh, name, o.data])
}
