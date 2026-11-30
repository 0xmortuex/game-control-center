// Builders for small synthetic disk images used by the tests.

import { lfnChecksum } from '../../src/engine/fs/fat'

// ------------------------------------------------------------------ FAT

export interface FatImage {
  img: Buffer
  type: 16 | 32
  clusterSize: number
  clusterOffset(c: number): number
  setFat(c: number, v: number): void
  writeCluster(c: number, data: Buffer): void
  /** Writes directory entries at the start of cluster `c` (FAT32 root or any subdir). */
  writeDir(c: number, entries: Buffer[]): void
  writeRoot(entries: Buffer[]): void
}

export function makeFat(type: 16 | 32): FatImage {
  const bps = 512
  const spc = type === 32 ? 1 : 4
  const reserved = type === 32 ? 32 : 1
  const totalSectors = type === 32 ? 70000 : 20000
  const rootEntries = type === 32 ? 0 : 512
  const clustersApprox = Math.ceil(totalSectors / spc)
  const fatSize = Math.ceil(((clustersApprox + 2) * (type === 32 ? 4 : 2)) / bps)
  const rootDirSectors = (rootEntries * 32) / bps
  const firstData = reserved + 2 * fatSize + rootDirSectors
  const img = Buffer.alloc(totalSectors * bps)
  const b = img
  b[0] = 0xeb
  b[1] = 0x58
  b[2] = 0x90
  b.write('MSWIN4.1', 3, 'latin1')
  b.writeUInt16LE(bps, 11)
  b[13] = spc
  b.writeUInt16LE(reserved, 14)
  b[16] = 2
  b.writeUInt16LE(rootEntries, 17)
  if (totalSectors < 65536) b.writeUInt16LE(totalSectors, 19)
  else b.writeUInt32LE(totalSectors, 32)
  b[21] = 0xf8
  if (type === 32) {
    b.writeUInt32LE(fatSize, 36)
    b.writeUInt32LE(2, 44)
    b.write('FAT32   ', 82, 'latin1')
  } else {
    b.writeUInt16LE(fatSize, 22)
    b.write('FAT16   ', 54, 'latin1')
  }
  b[510] = 0x55
  b[511] = 0xaa
  const fatOff = reserved * bps
  const setFat = (c: number, v: number) => {
    for (let f = 0; f < 2; f++) {
      const base = fatOff + f * fatSize * bps
      if (type === 32) img.writeUInt32LE(v, base + c * 4)
      else img.writeUInt16LE(v & 0xffff, base + c * 2)
    }
  }
  setFat(0, type === 32 ? 0x0ffffff8 : 0xfff8)
  setFat(1, type === 32 ? 0x0fffffff : 0xffff)
  if (type === 32) setFat(2, 0x0fffffff)
  const clusterSize = bps * spc
  const clusterOffset = (c: number) => (firstData + (c - 2) * spc) * bps
  return {
    img,
    type,
    clusterSize,
    clusterOffset,
    setFat,
    writeCluster: (c, data) => data.copy(img, clusterOffset(c)),
    writeDir: (c, entries) => Buffer.concat(entries).copy(img, clusterOffset(c)),
    writeRoot: (entries) => {
      if (type === 32) Buffer.concat(entries).copy(img, clusterOffset(2))
      else Buffer.concat(entries).copy(img, (reserved + 2 * fatSize) * bps)
    }
  }
}

export function sfn83(name: string): Buffer {
  const [base, ext = ''] = name.toUpperCase().split('.')
  return Buffer.from(base!.padEnd(8, ' ').slice(0, 8) + ext.padEnd(3, ' ').slice(0, 3), 'latin1')
}

export interface DirentOpts {
  dir?: boolean
  deleted?: boolean
  cluster: number
  size?: number
  longName?: string
}

/** Builds the LFN entries (if any) followed by the short entry. */
export function dirent(short: string, o: DirentOpts): Buffer[] {
  const sfn = sfn83(short)
  const out: Buffer[] = []
  if (o.longName) {
    const chk = lfnChecksum(sfn)
    const units = [...o.longName].map((c) => c.charCodeAt(0))
    units.push(0)
    while (units.length % 13) units.push(0xffff)
    const n = units.length / 13
    for (let i = n; i >= 1; i--) {
      const e = Buffer.alloc(32)
      e[0] = o.deleted ? 0xe5 : i | (i === n ? 0x40 : 0)
      e[11] = 0x0f
      e[13] = chk
      const part = units.slice((i - 1) * 13, i * 13)
      const pos = [1, 3, 5, 7, 9, 14, 16, 18, 20, 22, 24, 28, 30]
      part.forEach((u, k) => e.writeUInt16LE(u, pos[k]!))
      out.push(e)
    }
  }
  const e = Buffer.alloc(32)
  sfn.copy(e, 0)
  if (o.deleted) e[0] = 0xe5
  e[11] = o.dir ? 0x10 : 0x20
  e.writeUInt16LE((o.cluster >> 16) & 0xffff, 20)
  e.writeUInt16LE(0x6000, 22) // 12:00:00
  e.writeUInt16LE(((2024 - 1980) << 9) | (5 << 5) | 17, 24) // 2024-05-17
  e.writeUInt16LE(o.cluster & 0xffff, 26)
  e.writeUInt32LE(o.size ?? 0, 28)
  out.push(e)
  return out
}

export function dotEntries(self: number, parent: number): Buffer[] {
  const a = Buffer.alloc(32)
  a.write('.          ', 0, 'latin1')
  a[11] = 0x10
  a.writeUInt16LE(self, 26)
  const b = Buffer.alloc(32)
  b.write('..         ', 0, 'latin1')
  b[11] = 0x10
  b.writeUInt16LE(parent, 26)
  return [a, b]
}

export function pattern(len: number, seed: number): Buffer {
  const b = Buffer.alloc(len)
  for (let i = 0; i < len; i++) b[i] = (i * 31 + seed * 7) & 0xff
  return b
}

// ------------------------------------------------------------------ exFAT

export interface ExfatImage {
  img: Buffer
  clusterSize: number
  clusterOffset(c: number): number
  setFat(c: number, v: number): void
  setBitmap(c: number, used: boolean): void
}

export const EXFAT_CLUSTERS = 1000

export function makeExfat(): ExfatImage {
  const bps = 512
  const fatOffset = 24
  const fatLength = 8
  const heapOffset = 32
  const img = Buffer.alloc((heapOffset + EXFAT_CLUSTERS) * bps)
  img[0] = 0xeb
  img[1] = 0x76
  img[2] = 0x90
  img.write('EXFAT   ', 3, 'latin1')
  img.writeBigUInt64LE(BigInt(img.length / bps), 72)
  img.writeUInt32LE(fatOffset, 80)
  img.writeUInt32LE(fatLength, 84)
  img.writeUInt32LE(heapOffset, 88)
  img.writeUInt32LE(EXFAT_CLUSTERS, 92)
  img.writeUInt32LE(4, 96) // root dir at cluster 4
  img[108] = 9 // 512-byte sectors
  img[109] = 0 // 1 sector per cluster
  img[110] = 1
  img[510] = 0x55
  img[511] = 0xaa
  const clusterOffset = (c: number) => (heapOffset + c - 2) * bps
  const setFat = (c: number, v: number) => img.writeUInt32LE(v >>> 0, fatOffset * bps + c * 4)
  const bitmapOff = clusterOffset(2)
  const setBitmap = (c: number, used: boolean) => {
    const bit = c - 2
    if (used) img[bitmapOff + (bit >> 3)] |= 1 << (bit & 7)
    else img[bitmapOff + (bit >> 3)] &= ~(1 << (bit & 7))
  }
  setFat(0, 0xfffffff8)
  setFat(1, 0xffffffff)
  for (const c of [2, 3, 4]) {
    setFat(c, 0xffffffff)
    setBitmap(c, true)
  }
  return { img, clusterSize: bps, clusterOffset, setFat, setBitmap }
}

export function exfatBitmapEntry(): Buffer {
  const e = Buffer.alloc(32)
  e[0] = 0x81
  e.writeUInt32LE(2, 20)
  e.writeBigUInt64LE(BigInt(Math.ceil(EXFAT_CLUSTERS / 8)), 24)
  return e
}

export function exfatFileSet(name: string, o: { deleted?: boolean; dir?: boolean; cluster: number; size: number; noFatChain?: boolean }): Buffer[] {
  const nameEntries = Math.ceil(name.length / 15)
  const file = Buffer.alloc(32)
  file[0] = o.deleted ? 0x05 : 0x85
  file[1] = 1 + nameEntries
  file.writeUInt16LE(o.dir ? 0x10 : 0x20, 4)
  const ts = ((2023 - 1980) << 25) | (8 << 21) | (9 << 16) | (10 << 11) | (30 << 5)
  file.writeUInt32LE(ts >>> 0, 12)
  const stream = Buffer.alloc(32)
  stream[0] = o.deleted ? 0x40 : 0xc0
  stream[1] = 0x01 | (o.noFatChain ? 0x02 : 0)
  stream[3] = name.length
  stream.writeBigUInt64LE(BigInt(o.size), 8)
  stream.writeUInt32LE(o.cluster, 20)
  stream.writeBigUInt64LE(BigInt(o.size), 24)
  const out = [file, stream]
  for (let i = 0; i < nameEntries; i++) {
    const n = Buffer.alloc(32)
    n[0] = o.deleted ? 0x41 : 0xc1
    n.write(name.slice(i * 15, i * 15 + 15), 2, 'utf16le')
    out.push(n)
  }
  return out
}

// ------------------------------------------------------------------ sample files for Deep Scan

export function samplePng(): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    return Buffer.concat([len, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(1, 0)
  ihdr.writeUInt32BE(1, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', ihdr),
    chunk('IDAT', pattern(900, 3)),
    chunk('IEND', Buffer.alloc(0))
  ])
}

export function sampleJpeg(): Buffer {
  const seg = (marker: number, data: Buffer) => {
    const h = Buffer.alloc(4)
    h[0] = 0xff
    h[1] = marker
    h.writeUInt16BE(data.length + 2, 2)
    return Buffer.concat([h, data])
  }
  // Entropy data containing stuffed FF00 bytes and a restart marker, which must not end the file.
  const scan = Buffer.concat([pattern(300, 1).map((x) => (x === 0xff ? 0xfe : x)), Buffer.from([0xff, 0x00, 0x12, 0xff, 0xd0, 0x34])])
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    seg(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1')),
    // APP1 holding a thumbnail with its own SOI/EOI: skipped by segment length.
    seg(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), Buffer.from([0xff, 0xd8, 0xff, 0xd9])])),
    seg(0xdb, pattern(65, 2)),
    seg(0xda, Buffer.alloc(10)),
    scan,
    Buffer.from([0xff, 0xd9])
  ])
}

export function sampleDocx(): Buffer {
  const files: [string, Buffer][] = [
    ['[Content_Types].xml', Buffer.from('<Types/>')],
    ['word/document.xml', Buffer.from('<w:document/>')]
  ]
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let off = 0
  for (const [name, data] of files) {
    const n = Buffer.from(name, 'utf8')
    const lh = Buffer.alloc(30)
    lh.writeUInt32LE(0x04034b50, 0)
    lh.writeUInt16LE(20, 4)
    lh.writeUInt32LE(data.length, 18)
    lh.writeUInt32LE(data.length, 22)
    lh.writeUInt16LE(n.length, 26)
    locals.push(lh, n, data)
    const ch = Buffer.alloc(46)
    ch.writeUInt32LE(0x02014b50, 0)
    ch.writeUInt32LE(data.length, 20)
    ch.writeUInt32LE(data.length, 24)
    ch.writeUInt16LE(n.length, 28)
    ch.writeUInt32LE(off, 42)
    centrals.push(ch, n)
    off += 30 + n.length + data.length
  }
  const cd = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(cd.length, 12)
  eocd.writeUInt32LE(off, 16)
  return Buffer.concat([...locals, cd, eocd])
}

export function samplePdf(): Buffer {
  return Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n', 'latin1')
}

export function sampleGif(): Buffer {
  return Buffer.concat([
    Buffer.from('GIF89a', 'latin1'),
    Buffer.from([1, 0, 1, 0, 0x80, 0, 0]), // 1x1, global colour table of 2 entries
    Buffer.alloc(6),
    Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0]),
    Buffer.from([2, 2, 0x44, 0x01, 0]),
    Buffer.from([0x3b])
  ])
}

export function sampleSqlite(): Buffer {
  const b = Buffer.alloc(1024)
  b.write('SQLite format 3\0', 0, 'latin1')
  b.writeUInt16BE(512, 16)
  b.writeUInt32BE(2, 28)
  return b
}

/** Places `files` at the given sector-aligned offsets in a zero-filled image of `size` bytes. */
export function layout(size: number, files: [number, Buffer][]): Buffer {
  const img = Buffer.alloc(size)
  for (const [off, data] of files) data.copy(img, off)
  return img
}
