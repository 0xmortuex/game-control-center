// Deep Scan signatures beyond the basics: each test embeds a minimal synthetic file in a disk image
// and checks the type, offset and exact length the carver reports.

import { crc32, gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { carve, type CarvedHit } from '../../src/engine/carve/carver'
import { BufferDevice } from '../../src/engine/device'
import { layout, pattern, sampleDocx, samplePng } from '../util/images'

async function run(img: Buffer): Promise<CarvedHit[]> {
  const hits: CarvedHit[] = []
  const res = await carve(new BufferDevice(img), { onFound: (h) => hits.push(h) })
  expect(res.cancelled).toBe(false)
  return hits
}

const OFF = 0x1000

/** Places `file` at sector 8 of a zero-filled image with some slack after it. */
async function scanOne(file: Buffer, slack = 0x1000): Promise<CarvedHit[]> {
  const size = Math.ceil((OFF + file.length + slack) / 512) * 512
  return run(layout(size, [[OFF, file]]))
}

async function expectFile(file: Buffer, ext: string, length = file.length): Promise<void> {
  expect((await scanOne(file)).map((h) => [h.offset, h.length, h.ext, h.truncated])).toEqual([[OFF, length, ext, false]])
}

const hex = (s: string) => Buffer.from(s.replace(/\s+/g, ''), 'hex')
const u32le = (v: number) => {
  const b = Buffer.alloc(4)
  b.writeUInt32LE(v)
  return b
}

// ------------------------------------------------------------------ TIFF / RAW

type Ent = [tag: number, type: number, value: number[] | string]
const TSIZE = [0, 1, 1, 2, 4]

function writeIfd(b: Buffer, le: boolean, at: number, entries: Ent[], next = 0): void {
  const w16 = (v: number, o: number) => (le ? b.writeUInt16LE(v, o) : b.writeUInt16BE(v, o))
  const w32 = (v: number, o: number) => (le ? b.writeUInt32LE(v, o) : b.writeUInt32BE(v, o))
  const sorted = [...entries].sort((x, y) => x[0] - y[0])
  w16(sorted.length, at)
  let heap = at + 2 + sorted.length * 12 + 4
  sorted.forEach(([tag, type, value], i) => {
    const e = at + 2 + i * 12
    let bytes: Buffer
    if (typeof value === 'string') bytes = Buffer.from(value + '\0', 'latin1')
    else {
      const sz = TSIZE[type]!
      bytes = Buffer.alloc(sz * value.length)
      value.forEach((v, k) => {
        if (sz === 1) bytes[k] = v
        else if (sz === 2) le ? bytes.writeUInt16LE(v, k * 2) : bytes.writeUInt16BE(v, k * 2)
        else le ? bytes.writeUInt32LE(v, k * 4) : bytes.writeUInt32BE(v, k * 4)
      })
    }
    w16(tag, e)
    w16(type, e + 2)
    w32(typeof value === 'string' ? bytes.length : value.length, e + 4)
    if (bytes.length <= 4) bytes.copy(b, e + 8)
    else {
      w32(heap, e + 8)
      bytes.copy(b, heap)
      heap += bytes.length + (bytes.length & 1)
    }
  })
  w32(next, at + 2 + sorted.length * 12)
}

function tiff(magic: string, le: boolean, size: number, ifds: [at: number, entries: Ent[], next?: number][]): Buffer {
  const b = pattern(size, 5)
  hex(magic).copy(b, 0)
  if (le) b.writeUInt32LE(ifds[0]![0], 4)
  else b.writeUInt32BE(ifds[0]![0], 4)
  for (const [at, ents, next] of ifds) writeIfd(b, le, at, ents, next)
  return b
}

const strip = (off: number, len: number): Ent[] => [
  [0x100, 3, [16]],
  [0x101, 3, [16]],
  [0x111, 4, [off]],
  [0x117, 4, [len]]
]

describe('Deep Scan: TIFF and camera RAW', () => {
  it('measures a TIFF by its strips, IFDs and EXIF values (little- and big-endian)', async () => {
    // The EXIF IFD sits after the strip, so it decides the length.
    const exif: Ent[] = [[0x9003, 2, '2024:01:01 00:00:00']]
    await expectFile(tiff('49492a00', true, 0x526, [[8, [...strip(0x200, 0x300), [0x8769, 4, [0x500]]]], [0x500, exif]]), 'tif')
    await expectFile(tiff('4d4d002a', false, 0x500, [[8, strip(0x200, 0x300)]]), 'tif')
  })

  it('recognises CR2 and follows its raw IFD', async () => {
    const b = tiff('49492a00', true, 0xa00, [
      [0x10, [[0x10f, 2, 'Canon'], [0x111, 4, [0x200]], [0x117, 4, [0x100]]], 0x100],
      [0x100, [[0x111, 4, [0x400]], [0x117, 4, [0x600]]]]
    ])
    b.write('CR', 8, 'latin1')
    b[10] = 2
    b[11] = 0
    b.writeUInt32LE(0x100, 12)
    await expectFile(b, 'cr2')
  })

  it('recognises NEF by its maker and SubIFDs', async () => {
    const b = tiff('49492a00', true, 0xc00, [
      [8, [[0x10f, 2, 'NIKON CORPORATION'], [0x111, 4, [0x200]], [0x117, 4, [0x80]], [0x14a, 4, [0x100]]]],
      [0x100, [[0x111, 4, [0x400]], [0x117, 4, [0x800]]]]
    ])
    await expectFile(b, 'nef')
  })

  it('recognises ARW, DNG and ORF', async () => {
    await expectFile(tiff('49492a00', true, 0x600, [[8, [[0x10f, 2, 'SONY'], ...strip(0x200, 0x400), [0xc634, 4, [0x180]]]]]), 'arw')
    await expectFile(tiff('49492a00', true, 0x600, [[8, [...strip(0x200, 0x400), [0xc612, 1, [1, 4, 0, 0]]]]]), 'dng')
    await expectFile(tiff('4949524f', true, 0x600, [[8, strip(0x200, 0x400)]]), 'orf')
  })

  it('measures RW2, and leaves it open-ended when a strip has no byte count', async () => {
    await expectFile(tiff('49495500', true, 0x600, [[0x18, strip(0x200, 0x400)]]), 'rw2')
    const open = tiff('49495500', true, 0x600, [[0x18, strip(0x200, 0)]])
    const hits = await scanOne(open)
    expect(hits).toHaveLength(1)
    expect(hits[0]).toMatchObject({ offset: OFF, ext: 'rw2' })
  })

  it('rejects a TIFF header followed by noise', async () => {
    const b = Buffer.concat([hex('49492a0008000000'), pattern(600, 9)])
    expect(await scanOne(b)).toEqual([])
  })

  it('measures a Fujifilm RAF from its header offsets', async () => {
    const b = pattern(0xc00, 2)
    b.write('FUJIFILMCCD-RAW 0201FF129502', 0, 'latin1')
    for (const [at, v] of [[0x54, 0x100], [0x58, 0x200], [0x5c, 0x300], [0x60, 0x100], [0x64, 0x400], [0x68, 0x800]] as const) b.writeUInt32BE(v, at)
    await expectFile(b, 'raf')
  })
})

// ------------------------------------------------------------------ PSD

function psd(opts: { psb?: boolean; comp: number }): Buffer {
  const h = Buffer.alloc(26)
  h.write('8BPS', 0, 'latin1')
  h.writeUInt16BE(opts.psb ? 2 : 1, 4)
  h.writeUInt16BE(3, 12) // channels
  h.writeUInt32BE(4, 14) // rows
  h.writeUInt32BE(5, 18) // columns
  h.writeUInt16BE(8, 22) // depth
  h.writeUInt16BE(3, 24) // RGB
  const res = pattern(10, 4)
  const parts = [h, u32le(0), Buffer.from([0, 0, 0, 10]), res, Buffer.alloc(opts.psb ? 8 : 4), Buffer.from([0, opts.comp])]
  if (opts.comp === 0) parts.push(pattern(3 * 4 * 5, 1))
  else {
    const counts = Buffer.alloc(12 * (opts.psb ? 4 : 2))
    for (let k = 0; k < 12; k++) opts.psb ? counts.writeUInt32BE(3, k * 4) : counts.writeUInt16BE(3, k * 2)
    parts.push(counts, pattern(36, 1))
  }
  return Buffer.concat(parts)
}

describe('Deep Scan: PSD', () => {
  it('measures raw and RLE image data, and PSB', async () => {
    await expectFile(psd({ comp: 0 }), 'psd')
    await expectFile(psd({ comp: 1 }), 'psd')
    await expectFile(psd({ psb: true, comp: 1 }), 'psb')
  })
})

// ------------------------------------------------------------------ video and audio

const box = (type: string, size: number) => {
  const b = pattern(size, 3)
  b.writeUInt32BE(size, 0)
  b.write(type, 4, 'latin1')
  return b
}

describe('Deep Scan: video', () => {
  it('measures an old QuickTime movie with no ftyp box, but only with both moov and mdat', async () => {
    await expectFile(Buffer.concat([box('wide', 8), box('mdat', 0x200), box('moov', 0x100)]), 'mov')
    expect(await scanOne(Buffer.concat([box('wide', 8), box('mdat', 0x200)]))).toEqual([])
  })

  it('names 3GPP2 files', async () => {
    const ftyp = Buffer.alloc(20)
    ftyp.writeUInt32BE(20, 0)
    ftyp.write('ftyp3g2a\0\0\0\x003g2a', 4, 'latin1')
    await expectFile(Buffer.concat([ftyp, box('moov', 0x100), box('mdat', 0x100)]), '3g2')
  })

  it('includes the AVIX extension chunks of an OpenDML AVI', async () => {
    const riff = (form: string, size: number) => {
      const b = pattern(size, 6)
      b.write('RIFF', 0, 'latin1')
      b.writeUInt32LE(size - 8, 4)
      b.write(form, 8, 'latin1')
      return b
    }
    await expectFile(Buffer.concat([riff('AVI ', 0x400), riff('AVIX', 0x200), riff('AVIX', 0x100)]), 'avi')
  })

  it('walks MPEG transport streams with 188- and 192-byte packets', async () => {
    const stream = (stride: number, n: number) => {
      const b = pattern(stride * n, 8)
      const at = stride - 188
      for (let k = 0; k < n; k++) {
        b[k * stride + at] = 0x47
        b[k * stride + at + 1] = 0x40
        b[k * stride + at + 2] = 0x00
      }
      return b
    }
    await expectFile(stream(188, 30), 'ts')
    await expectFile(stream(192, 30), 'mts')
  })
})

describe('Deep Scan: audio', () => {
  it('measures RF64, BW64 and Wave64', async () => {
    const rf = (magic: string) => {
      const b = pattern(0x300, 7)
      b.write(magic, 0, 'latin1')
      b.writeUInt32LE(0xffffffff, 4)
      b.write('WAVEds64', 8, 'latin1')
      b.writeUInt32LE(28, 16)
      b.writeBigUInt64LE(BigInt(0x300 - 8), 20)
      return b
    }
    await expectFile(rf('RF64'), 'wav')
    await expectFile(rf('BW64'), 'wav')
    const w = pattern(0x300, 7)
    hex('726966662e91cf11a5d628db04c10000').copy(w, 0)
    w.writeBigUInt64LE(0x300n, 16)
    hex('77617665f3acd3118cd100c04f8edb8a').copy(w, 24)
    await expectFile(w, 'w64')
  })

  it('walks AMR-NB and AMR-WB frames', async () => {
    const frames = (n: number, hdr: number, size: number) => Buffer.concat(Array.from({ length: n }, () => Buffer.concat([Buffer.from([hdr]), pattern(size, 2)])))
    await expectFile(Buffer.concat([Buffer.from('#!AMR\n', 'latin1'), frames(5, 0x3c, 31)]), 'amr')
    await expectFile(Buffer.concat([Buffer.from('#!AMR-WB\n', 'latin1'), frames(3, 0x14, 32)]), 'amr')
  })

  it('requires a STREAMINFO block after the FLAC magic', async () => {
    const good = Buffer.concat([Buffer.from('fLaC', 'latin1'), hex('80000022'), pattern(34, 1), pattern(100, 2)])
    const hits = await scanOne(good)
    expect(hits.map((h) => [h.offset, h.ext])).toEqual([[OFF, 'flac']])
    const bad = Buffer.concat([Buffer.from('fLaC', 'latin1'), hex('0400001e'), pattern(130, 1)])
    expect(await scanOne(bad)).toEqual([])
  })
})

// ------------------------------------------------------------------ ZIP containers and OLE

function zipOf(files: [string, Buffer][], opts: { descriptor?: boolean } = {}): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let off = 0
  for (const [name, data] of files) {
    const n = Buffer.from(name, 'utf8')
    const lh = Buffer.alloc(30)
    lh.writeUInt32LE(0x04034b50, 0)
    lh.writeUInt16LE(20, 4)
    lh.writeUInt16LE(opts.descriptor ? 8 : 0, 6)
    if (!opts.descriptor) {
      lh.writeUInt32LE(data.length, 18)
      lh.writeUInt32LE(data.length, 22)
    }
    lh.writeUInt16LE(n.length, 26)
    const dd = Buffer.alloc(opts.descriptor ? 16 : 0)
    if (opts.descriptor) {
      dd.writeUInt32LE(0x08074b50, 0)
      dd.writeUInt32LE(data.length, 8)
      dd.writeUInt32LE(data.length, 12)
    }
    locals.push(lh, n, data, dd)
    const ch = Buffer.alloc(46)
    ch.writeUInt32LE(0x02014b50, 0)
    ch.writeUInt32LE(data.length, 20)
    ch.writeUInt32LE(data.length, 24)
    ch.writeUInt16LE(n.length, 28)
    ch.writeUInt32LE(off, 42)
    centrals.push(ch, n)
    off += 30 + n.length + data.length + dd.length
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

describe('Deep Scan: ZIP', () => {
  it('names OpenDocument drawings and iOS apps', async () => {
    const odg = zipOf([['mimetype', Buffer.from('application/vnd.oasis.opendocument.graphics')], ['content.xml', Buffer.from('<x/>')]])
    await expectFile(odg, 'odg')
    await expectFile(zipOf([['Payload/App.app/Info.plist', Buffer.from('plist')], ['Payload/App.app/App', pattern(50, 1)]]), 'ipa')
  })

  it('measures a data-descriptor ZIP that stores another ZIP, past the inner EOCD', async () => {
    const outer = zipOf([['inner.zip', sampleDocx()]], { descriptor: true })
    await expectFile(outer, 'zip')
  })

  it('does not stretch a ZIP fragment to the EOCD of a later, unrelated archive', async () => {
    // A lone local header (data descriptor, no central directory) followed by a complete DOCX.
    const frag = zipOf([['frag.txt', pattern(300, 1)]], { descriptor: true }).subarray(0, 30 + 8 + 300 + 16)
    const docx = sampleDocx()
    const hits = await run(layout(0x4000, [[0x200, frag], [0x1000, docx]]))
    expect(hits.map((h) => [h.offset, h.length, h.ext])).toEqual([
      [0x200, 0x1000 - 0x200, 'zip'],
      [0x1000, docx.length, 'docx']
    ])
  })
})

/** A minimal compound file: header, one FAT sector, one directory sector holding the root entry. */
function oleWithRoot(clsid: Buffer): Buffer {
  const b = Buffer.alloc(1536)
  hex('d0cf11e0a1b11ae1').copy(b, 0)
  b.writeUInt16LE(0x3e, 24)
  b.writeUInt16LE(3, 26)
  b.writeUInt16LE(0xfffe, 28)
  b.writeUInt16LE(9, 30)
  b.writeUInt16LE(6, 32)
  b.writeUInt32LE(1, 44) // FAT sectors
  b.writeUInt32LE(1, 48) // directory start
  b.writeUInt32LE(4096, 56)
  b.writeUInt32LE(0xfffffffe, 60)
  b.writeUInt32LE(0xfffffffe, 68)
  for (let i = 0; i < 109; i++) b.writeUInt32LE(i === 0 ? 0 : 0xffffffff, 76 + 4 * i)
  const fat = 512
  for (let i = 0; i < 128; i++) b.writeUInt32LE(i === 0 ? 0xfffffffd : i === 1 ? 0xfffffffe : 0xffffffff, fat + 4 * i)
  const dir = 1024
  b.write('Root Entry', dir, 'utf16le')
  b.writeUInt16LE(22, dir + 64)
  b[dir + 66] = 5
  clsid.copy(b, dir + 80)
  return b
}

describe('Deep Scan: OLE, Outlook', () => {
  it('names an MSI package by its root CLSID', async () => {
    await expectFile(oleWithRoot(hex('84100c0000000000c000000000000046')), 'msi')
    await expectFile(oleWithRoot(Buffer.alloc(16)), 'ole')
  })

  it('names an OST and measures it from the header', async () => {
    const b = pattern(0x800, 3)
    b.write('!BDN', 0, 'latin1')
    b.write('SO', 8, 'latin1')
    b.writeUInt16LE(23, 10)
    b.writeBigUInt64LE(0x800n, 0xb8)
    await expectFile(b, 'ost')
  })
})

// ------------------------------------------------------------------ archives

function vint(n: number): Buffer {
  const out: number[] = []
  do {
    let c = n & 0x7f
    n = Math.floor(n / 128)
    if (n) c |= 0x80
    out.push(c)
  } while (n)
  return Buffer.from(out)
}

function rar5Block(type: number, flags: number, dataLen: number, body: Buffer): Buffer {
  const head = Buffer.concat([vint(type), vint(flags), flags & 2 ? vint(dataLen) : Buffer.alloc(0), body])
  const sized = Buffer.concat([vint(head.length), head])
  return Buffer.concat([u32le(crc32(sized)), sized])
}

function rar4Block(type: number, flags: number, fields: Buffer): Buffer {
  const h = Buffer.alloc(7)
  h[2] = type
  h.writeUInt16LE(flags, 3)
  h.writeUInt16LE(7 + fields.length, 5)
  const b = Buffer.concat([h, fields])
  b.writeUInt16LE(crc32(b.subarray(2)) & 0xffff, 0)
  return b
}

function sevenZip(nextOff: number, nextSize: number): Buffer {
  const h = Buffer.alloc(32 + nextOff + nextSize)
  hex('377abcaf271c0004').copy(h, 0)
  h.writeBigUInt64LE(BigInt(nextOff), 12)
  h.writeBigUInt64LE(BigInt(nextSize), 20)
  h.writeUInt32LE(crc32(h.subarray(12, 32)), 8)
  pattern(nextOff + nextSize, 4).copy(h, 32)
  return h
}

function xzStream(decoys: Buffer): Buffer {
  const flags = Buffer.from([0, 1])
  const header = Buffer.concat([hex('fd377a585a00'), flags, u32le(crc32(flags))])
  const idx = Buffer.from([0, 0, 0, 0])
  const index = Buffer.concat([idx, u32le(crc32(idx))])
  const tail = Buffer.concat([u32le(index.length / 4 - 1), flags])
  const footer = Buffer.concat([u32le(crc32(tail)), tail, Buffer.from('YZ', 'latin1')])
  return Buffer.concat([header, decoys, index, footer])
}

describe('Deep Scan: archives', () => {
  it('walks RAR 5 blocks to the end-of-archive header', async () => {
    const b = Buffer.concat([
      hex('526172211a070100'),
      rar5Block(1, 0, 0, vint(0)),
      rar5Block(2, 2, 100, pattern(20, 1)),
      pattern(100, 2),
      rar5Block(5, 0, 0, vint(0))
    ])
    await expectFile(b, 'rar')
  })

  it('walks RAR 4 blocks to the end-of-archive block', async () => {
    const file = Buffer.alloc(29)
    file.writeUInt32LE(50, 0) // packed size
    file.writeUInt16LE(4, 19) // name length
    file.write('a.tx', 25, 'latin1')
    const b = Buffer.concat([hex('526172211a0700'), rar4Block(0x73, 0, Buffer.alloc(6)), rar4Block(0x74, 0x8000, file), pattern(50, 3), rar4Block(0x7b, 0x4000, Buffer.alloc(0))])
    await expectFile(b, 'rar')
  })

  it('checks the 7z start header CRC', async () => {
    await expectFile(sevenZip(0x40, 0x20), '7z')
    const bad = sevenZip(0x40, 0x20)
    bad[8]! ^= 0xff
    expect(await scanOne(bad)).toEqual([])
  })

  it('finds the xz stream footer, skipping lookalikes', async () => {
    // Decoy: "YZ" at a footer-aligned spot but with a wrong CRC, and another off alignment.
    const decoys = pattern(32, 9)
    decoys.write('YZ', 10, 'latin1')
    decoys.write('YZ', 21, 'latin1')
    await expectFile(xzStream(decoys), 'xz')
  })

  it('walks Zstandard frames and blocks', async () => {
    const frame1 = Buffer.concat([hex('28b52ffd'), Buffer.from([0x20, 5]), Buffer.from([0x29, 0, 0]), Buffer.from('hello')])
    const frame2 = Buffer.concat([hex('28b52ffd'), Buffer.from([0x24, 13]), Buffer.from([0x18, 0, 0]), Buffer.from('abc'), Buffer.from([0x53, 0, 0, 0x61]), u32le(0x12345678)])
    await expectFile(Buffer.concat([frame1, frame2]), 'zst')
  })

  it('tightens the gzip header check', async () => {
    const gz = gzipSync(Buffer.from('hello world '.repeat(40)))
    const hits = await scanOne(gz)
    expect(hits.map((h) => [h.offset, h.ext])).toEqual([[OFF, 'gz']])
    gz[9] = 200 // no such OS code
    expect(await scanOne(gz)).toEqual([])
  })
})

// ------------------------------------------------------------------ disk images

function iso(blocks: number): Buffer {
  const b = Buffer.alloc(blocks * 2048)
  const pvd = 0x8000
  b[pvd] = 1
  b.write('CD001', pvd + 1, 'latin1')
  b[pvd + 6] = 1
  b.writeUInt32LE(blocks, pvd + 80)
  b.writeUInt32BE(blocks, pvd + 84)
  b.writeUInt16LE(2048, pvd + 128)
  b.writeUInt16BE(2048, pvd + 130)
  b[pvd + 2048] = 0xff
  b.write('CD001', pvd + 2049, 'latin1')
  b[pvd + 2054] = 1
  return b
}

function vhdDynamic(footerOk = true): Buffer {
  const footer = Buffer.alloc(512)
  footer.write('conectix', 0, 'latin1')
  footer.writeUInt32BE(2, 8)
  footer.writeUInt32BE(0x00010000, 12)
  footer.writeBigUInt64BE(512n, 16)
  footer.writeUInt32BE(3, 60)
  const b = Buffer.alloc(11776)
  footer.copy(b, 0)
  const d = 512
  b.write('cxsparse', d, 'latin1')
  b.writeBigUInt64BE(0xffffffffffffffffn, d + 8)
  b.writeBigUInt64BE(1536n, d + 16)
  b.writeUInt32BE(0x00010000, d + 24)
  b.writeUInt32BE(4, d + 28)
  b.writeUInt32BE(4096, d + 32)
  for (const [i, sec] of [[0, 4], [1, 0xffffffff], [2, 13], [3, 0xffffffff]] as const) b.writeUInt32BE(sec, 1536 + i * 4)
  pattern(4608, 1).copy(b, 2048)
  pattern(4608, 2).copy(b, 6656)
  if (footerOk) footer.copy(b, 11264)
  return b
}

function vhdx(): Buffer {
  const MB = 1024 * 1024
  const guid = (s: string) => {
    const b = Buffer.from(s.replace(/-/g, ''), 'hex')
    b.subarray(0, 4).reverse()
    b.subarray(4, 6).reverse()
    b.subarray(6, 8).reverse()
    return b
  }
  const b = Buffer.alloc(6 * MB)
  b.write('vhdxfile', 0, 'latin1')
  for (const at of [64 * 1024, 128 * 1024]) {
    b.write('head', at, 'latin1')
    b.writeUInt32LE(MB, at + 68)
    b.writeBigUInt64LE(BigInt(MB), at + 72)
  }
  const rt = 192 * 1024
  b.write('regi', rt, 'latin1')
  b.writeUInt32LE(2, rt + 8)
  guid('2DC27766-F623-4200-9D64-115E9BFD4A08').copy(b, rt + 16)
  b.writeBigUInt64LE(BigInt(3 * MB), rt + 32)
  b.writeUInt32LE(MB, rt + 40)
  guid('8B7CA206-4790-4B9A-B8FE-575F050F886E').copy(b, rt + 48)
  b.writeBigUInt64LE(BigInt(2 * MB), rt + 64)
  b.writeUInt32LE(MB, rt + 72)
  const md = 2 * MB
  b.write('metadata', md, 'latin1')
  b.writeUInt16LE(2, md + 10)
  guid('CAA16737-FA36-4D43-B3B6-33F0AA44E76B').copy(b, md + 32)
  b.writeUInt32LE(64 * 1024, md + 48)
  b.writeUInt32LE(8, md + 52)
  guid('8141BF1D-A96F-4709-BA47-F233A8FAAB5F').copy(b, md + 64)
  b.writeUInt32LE(64 * 1024 + 8, md + 80)
  b.writeUInt32LE(4, md + 84)
  b.writeUInt32LE(MB, md + 64 * 1024) // block size
  b.writeUInt32LE(512, md + 64 * 1024 + 8) // logical sector size
  const bat = 3 * MB
  b.writeBigUInt64LE((4n << 20n) | 6n, bat) // payload block 0 at 4 MiB, fully present
  b.writeBigUInt64LE((5n << 20n) | 6n, bat + 8) // payload block 1 at 5 MiB
  pattern(MB, 1).copy(b, 4 * MB)
  pattern(MB, 2).copy(b, 5 * MB)
  return b
}

function vmdk(streamOptimized = false): Buffer {
  const b = Buffer.alloc(196608)
  b.write('KDMV', 0, 'latin1')
  b.writeUInt32LE(1, 4)
  b.writeUInt32LE(streamOptimized ? 0x30001 : 3, 8)
  b.writeBigUInt64LE(131072n, 12) // capacity (sectors)
  b.writeBigUInt64LE(128n, 20) // grain size
  b.writeBigUInt64LE(1n, 28)
  b.writeBigUInt64LE(20n, 36)
  b.writeUInt32LE(512, 44)
  b.writeBigUInt64LE(21n, 48)
  b.writeBigUInt64LE(streamOptimized ? 0xffffffffffffffffn : 22n, 56)
  b.writeBigUInt64LE(128n, 64)
  b.write('\n \r\n', 73, 'latin1')
  b.write('# Disk DescriptorFile\n', 512, 'latin1')
  b.writeUInt32LE(23, 22 * 512) // GD: GT 0 at sector 23, GT 1 unallocated
  b.writeUInt32LE(128, 23 * 512) // grain 0 at sector 128
  b.writeUInt32LE(256, 23 * 512 + 8) // grain 2 at sector 256
  pattern(65536, 1).copy(b, 128 * 512)
  pattern(65536, 2).copy(b, 256 * 512)
  return b
}

function qcow2(): Buffer {
  const b = Buffer.alloc(3072)
  hex('514649fb').copy(b, 0)
  b.writeUInt32BE(3, 4)
  b.writeUInt32BE(9, 20) // 512-byte clusters
  b.writeBigUInt64BE(1n << 20n, 24)
  b.writeBigUInt64BE(512n, 48) // refcount table
  b.writeUInt32BE(1, 56)
  b.writeUInt32BE(4, 96) // 16-bit refcounts
  b.writeUInt32BE(104, 100)
  b.writeBigUInt64BE(1024n, 512) // refcount block
  for (let c = 0; c < 6; c++) b.writeUInt16BE(1, 1024 + c * 2)
  pattern(1536, 3).copy(b, 1536)
  return b
}

describe('Deep Scan: disk images', () => {
  it('measures an ISO 9660 image from its volume descriptor', async () => {
    await expectFile(iso(20), 'iso')
  })

  it('measures a dynamic VHD by its block table, ending with the footer', async () => {
    await expectFile(vhdDynamic(), 'vhd')
    const hits = await scanOne(vhdDynamic(false))
    expect(hits).toHaveLength(1)
    expect(hits[0]).toMatchObject({ offset: OFF, ext: 'vhd' })
    expect(hits[0]!.length).not.toBe(11776) // no footer where it should be: open-ended
  })

  it('measures a VHDX by its regions and allocated blocks', async () => {
    await expectFile(vhdx(), 'vhdx')
  })

  it('measures a sparse VMDK by its grain tables; stream-optimized stays open-ended', async () => {
    await expectFile(vmdk(), 'vmdk')
    const hits = await scanOne(vmdk(true))
    expect(hits.map((h) => [h.offset, h.ext])).toEqual([[OFF, 'vmdk']])
  })

  it('measures a QCOW2 image by its highest referenced cluster', async () => {
    await expectFile(qcow2(), 'qcow2')
  })
})

// ------------------------------------------------------------------ fonts, logs, executables

function sfnt(magic: string): Buffer {
  const b = pattern(136, 4)
  b.write(magic, 0, 'latin1')
  if (magic === '\0\x01\0\0') hex('00010000').copy(b, 0)
  b.writeUInt16BE(3, 4)
  b.writeUInt16BE(32, 6)
  b.writeUInt16BE(1, 8)
  b.writeUInt16BE(16, 10)
  const tables: [string, number, number][] = [['cmap', 60, 10], ['head', 72, 54], ['name', 128, 7]]
  tables.forEach(([tag, off, len], i) => {
    b.write(tag, 12 + 16 * i, 'latin1')
    b.writeUInt32BE(off, 12 + 16 * i + 8)
    b.writeUInt32BE(len, 12 + 16 * i + 12)
    // The table checksum: big-endian 32-bit words, the last one padded with zeros.
    const t = Buffer.alloc(Math.ceil(len / 4) * 4)
    b.copy(t, 0, off, off + len)
    if (tag === 'head') t.writeUInt32BE(0, 8) // checksumAdjustment counts as zero
    let sum = 0
    for (let j = 0; j < t.length; j += 4) sum = (sum + t.readUInt32BE(j)) >>> 0
    b.writeUInt32BE(sum, 12 + 16 * i + 4)
  })
  return b
}

function elf64(type: number, interp: boolean): Buffer {
  const b = pattern(0x3c0, 6)
  b.fill(0, 0, 0x200)
  hex('7f454c46020101').copy(b, 0)
  b.writeUInt16LE(type, 16)
  b.writeUInt16LE(0x3e, 18)
  b.writeUInt32LE(1, 20)
  b.writeBigUInt64LE(64n, 32)
  b.writeBigUInt64LE(0x300n, 40)
  b.writeUInt16LE(64, 52)
  b.writeUInt16LE(56, 54)
  b.writeUInt16LE(interp ? 2 : 1, 56)
  b.writeUInt16LE(64, 58)
  b.writeUInt16LE(3, 60)
  b.writeUInt32LE(1, 64) // PT_LOAD
  b.writeBigUInt64LE(0x200n, 64 + 32)
  if (interp) {
    b.writeUInt32LE(3, 120) // PT_INTERP
    b.writeBigUInt64LE(0x1c0n, 120 + 8)
    b.writeBigUInt64LE(0x1cn, 120 + 32)
  }
  b.fill(0, 0x300, 0x3c0)
  b.writeUInt32LE(1, 0x340 + 4) // PROGBITS
  b.writeBigUInt64LE(0x200n, 0x340 + 24)
  b.writeBigUInt64LE(0x80n, 0x340 + 32)
  b.writeUInt32LE(8, 0x380 + 4) // NOBITS: takes no file space
  b.writeBigUInt64LE(0x280n, 0x380 + 24)
  b.writeBigUInt64LE(0x10000n, 0x380 + 32)
  return b
}

function machoThin(filetype: number, cpu = 0x01000007): Buffer {
  const b = pattern(0x1200, 7)
  b.fill(0, 0, 32 + 88)
  hex('cffaedfe').copy(b, 0)
  b.writeUInt32LE(cpu, 4)
  b.writeUInt32LE(3, 8)
  b.writeUInt32LE(filetype, 12)
  b.writeUInt32LE(2, 16)
  b.writeUInt32LE(88, 20)
  const seg = 32
  b.writeUInt32LE(0x19, seg)
  b.writeUInt32LE(72, seg + 4)
  b.write('__TEXT', seg + 8, 'latin1')
  b.writeBigUInt64LE(0x1000n, seg + 48)
  const sig = seg + 72
  b.writeUInt32LE(0x1d, sig)
  b.writeUInt32LE(16, sig + 4)
  b.writeUInt32LE(0x1000, sig + 8)
  b.writeUInt32LE(0x200, sig + 12)
  return b
}

describe('Deep Scan: fonts', () => {
  it('measures TrueType and OpenType fonts from the table directory', async () => {
    await expectFile(sfnt('\0\x01\0\0'), 'ttf')
    await expectFile(sfnt('OTTO'), 'otf')
    const bad = sfnt('OTTO')
    bad.writeUInt16BE(48, 6) // wrong searchRange
    expect(await scanOne(bad)).toEqual([])
  })

  it('does not let a fragmented font hide the files after it', async () => {
    // A real SD card held fonts whose tables were scattered: the directory claimed megabytes that
    // were really other files. A failed table checksum leaves the end open, so the PNG is found.
    const png = samplePng()
    const scan = (font: Buffer) => run(layout(OFF + 0x400 + png.length + 0x1000, [[OFF, font], [OFF + 0x400, png]]))
    // Each font's directory claims a table reaching past the PNG; the stored checksums don't match it.
    for (const entry of [0, 1]) { // cmap, then head (which is checked too)
      const font = sfnt('\0\x01\0\0')
      font.writeUInt32BE(0x1000, 12 + 16 * entry + 12)
      expect((await scan(font)).map((h) => [h.offset, h.length, h.ext])).toEqual([
        [OFF, 0x400, 'ttf'],
        [OFF + 0x400, png.length, 'png']
      ])
    }
  })

  it('rejects a font claiming more than the format allows, but keeps one cut off by the device', async () => {
    const MB = 1024 * 1024
    const tooBig = sfnt('\0\x01\0\0')
    tooBig.writeUInt32BE(257 * MB, 12 + 12)
    expect(await scanOne(tooBig)).toEqual([])
    // The tables overlap: each fits, together they claim 300 MiB.
    const overlapping = sfnt('\0\x01\0\0')
    for (const entry of [0, 1, 2]) overlapping.writeUInt32BE(100 * MB, 12 + 16 * entry + 12)
    expect(await scanOne(overlapping)).toEqual([])
    // Within the format's limit, but the device ends first.
    const cutOff = sfnt('\0\x01\0\0')
    cutOff.writeUInt32BE(MB, 12 + 12)
    expect((await scanOne(cutOff)).map((h) => [h.offset, h.ext, h.truncated])).toEqual([[OFF, 'ttf', true]])
  })

  it('takes WOFF and WOFF2 lengths from the header', async () => {
    const woff = (magic: string, len: number) => {
      const b = pattern(len, 1)
      b.write(magic, 0, 'latin1')
      b.writeUInt32BE(0x00010000, 4)
      b.writeUInt32BE(len, 8)
      b.writeUInt16BE(1, 12)
      b.writeUInt16BE(0, 14)
      return b
    }
    await expectFile(woff('wOFF', 200), 'woff')
    await expectFile(woff('wOF2', 150), 'woff2')
  })
})

describe('Deep Scan: logs and executables', () => {
  it('counts the chunks of a Windows event log', async () => {
    const b = pattern(4096 + 2 * 65536, 2)
    b.fill(0, 0, 4096)
    b.write('ElfFile\0', 0, 'latin1')
    b.writeUInt32LE(128, 32)
    b.writeUInt16LE(1, 36)
    b.writeUInt16LE(3, 38)
    b.writeUInt16LE(4096, 40)
    b.writeUInt16LE(2, 42)
    b.write('ElfChnk\0', 4096, 'latin1')
    b.write('ElfChnk\0', 4096 + 65536, 'latin1')
    await expectFile(b, 'evtx')
  })

  it('does not let a fragmented ELF hide the files after it', async () => {
    // As on a real SD card: the section table's bytes belong to other data, and one "section"
    // claimed ~4 GB, which hid every file after it from Deep Scan. Such an ELF stays open-ended
    // (it runs to the next header), so the PNG stored right after it is still found.
    const png = samplePng()
    const scan = (elf: Buffer) => run(layout(OFF + 0x400 + png.length + 0x1000, [[OFF, elf], [OFF + 0x400, png]]))
    const b = elf64(3, false)
    b.writeUInt32LE(0xfffc3d28, 0x300 + 4) // entry 0 is not SHT_NULL
    b.writeBigUInt64LE(0xfffc3d28n, 0x340 + 24)
    expect((await scan(b)).map((h) => [h.offset, h.length, h.ext])).toEqual([
      [OFF, 0x400, 'so'],
      [OFF + 0x400, png.length, 'png']
    ])
    // Same when entry 0 is clean but the name table index points at a section that is not a string table.
    const c = elf64(3, false)
    c.writeUInt16LE(1, 62) // e_shstrndx -> section 1 (PROGBITS)
    expect((await scan(c)).map((h) => [h.offset, h.length, h.ext])).toEqual([
      [OFF, 0x400, 'so'],
      [OFF + 0x400, png.length, 'png']
    ])
  })

  it('checks the section table even when the name table index or section count is stored in section 0', async () => {
    const png = samplePng()
    const SH = 0x300
    const scan = (elf: Buffer) => run(layout(OFF + 0x400 + png.length + 0x1000, [[OFF, elf], [OFF + 0x400, png]]))
    const fragmented = [[OFF, 0x400, 'so'], [OFF + 0x400, png.length, 'png']]
    const shape = (h: CarvedHit[]) => h.map((x) => [x.offset, x.length, x.ext])

    // e_shstrndx = SHN_XINDEX with section 2 as a genuine string table: a whole file.
    const xindex = (link: number) => {
      const b = elf64(3, false)
      b.writeUInt16LE(0xffff, 62)
      b.writeUInt32LE(link, SH + 40)
      b.writeUInt32LE(3, 0x380 + 4)
      b.writeBigUInt64LE(0x10n, 0x380 + 32)
      return b
    }
    await expectFile(xindex(2), 'so')
    // sh_link naming a non-string-table section, or one past the end, is not a real table.
    expect(shape(await scan(xindex(1)))).toEqual(fragmented)
    expect(shape(await scan(xindex(99)))).toEqual(fragmented)

    // e_shnum = 0: the count comes from section 0's size.
    const extended = (count: bigint) => {
      const b = elf64(3, false)
      b.writeUInt16LE(0, 60)
      b.writeBigUInt64LE(count, SH + 32)
      return b
    }
    await expectFile(extended(3n), 'so')
    // A bad count keeps the file open-ended instead of dropping it.
    expect(shape(await scan(extended(0n)))).toEqual(fragmented)
    expect(shape(await scan(extended(1n << 40n)))).toEqual(fragmented)
    // Entry 0 is checked before its count is believed.
    const junk = extended(3n)
    junk.writeUInt32LE(5, SH + 4)
    expect(shape(await scan(junk))).toEqual(fragmented)
  })

  it('keeps the file type of an ELF whose section table is past the device end, and rejects one with no segments', async () => {
    const b = elf64(3, false)
    b.writeBigUInt64LE(0x100000n, 40) // e_shoff beyond the end of the image
    expect((await scanOne(b)).map((h) => [h.offset, h.ext])).toEqual([[OFF, 'so']])
    const noLoad = elf64(3, false)
    noLoad.writeBigUInt64LE(0x100000n, 40)
    noLoad.writeUInt32LE(4, 64) // PT_NOTE instead of PT_LOAD
    expect(await scanOne(noLoad)).toEqual([])
  })

  it('rejects an ELF header whose program header table holds impossible segment types', async () => {
    const b = elf64(3, false)
    b.writeUInt32LE(0x1234567, 64) // not a standard, OS or processor segment type
    expect(await scanOne(b)).toEqual([])
  })

  it('measures ELF files and tells executables, shared objects and object files apart', async () => {
    await expectFile(elf64(3, false), 'so')
    await expectFile(elf64(3, true), 'elf')
    await expectFile(elf64(2, true), 'elf')
    const o = pattern(0x150, 3)
    o.fill(0, 0, 0x34)
    o.fill(0, 0x100)
    hex('7f454c46010101').copy(o, 0)
    o.writeUInt16LE(1, 16) // ET_REL
    o.writeUInt32LE(1, 20)
    o.writeUInt32LE(0x100, 32)
    o.writeUInt16LE(52, 40)
    o.writeUInt16LE(40, 46)
    o.writeUInt16LE(2, 48)
    o.writeUInt32LE(1, 0x128 + 4)
    o.writeUInt32LE(0x34, 0x128 + 16)
    o.writeUInt32LE(0x40, 0x128 + 20)
    await expectFile(o, 'o')
  })

  it('measures thin and universal Mach-O binaries, and leaves Java classes alone', async () => {
    await expectFile(machoThin(2), 'macho')
    await expectFile(machoThin(6), 'dylib')
    const fat = Buffer.alloc(0x4200)
    hex('cafebabe00000002').copy(fat, 0)
    for (const [i, cpu, off] of [[0, 0x01000007, 0x1000], [1, 0x0100000c, 0x3000]] as const) {
      fat.writeUInt32BE(cpu, 8 + i * 20)
      fat.writeUInt32BE(off, 8 + i * 20 + 8)
      fat.writeUInt32BE(0x1200, 8 + i * 20 + 12)
      fat.writeUInt32BE(12, 8 + i * 20 + 16)
      machoThin(2, cpu).copy(fat, off)
    }
    await expectFile(fat, 'macho')
    const javaClass = Buffer.concat([hex('cafebabe00000034'), pattern(200, 1)])
    expect(await scanOne(javaClass)).toEqual([])
  })
})

describe('Deep Scan: SVG', () => {
  const NS = 'xmlns="http://www.w3.org/2000/svg"'

  it('finds standalone SVG and ends it at the last closing tag', async () => {
    const withProlog = Buffer.from(`<?xml version="1.0"?>\n<!-- c -->\n<!DOCTYPE svg [ <!ENTITY a "b"> ]>\n<svg ${NS} width="1"><svg><rect/></svg></svg>`, 'latin1')
    const hits = await scanOne(withProlog)
    expect(hits.map((h) => [h.offset, h.length, h.ext])).toEqual([[OFF, withProlog.length, 'svg']])
    const bare = Buffer.from(`<svg ${NS}><circle r="1"/></svg>`, 'latin1')
    expect((await scanOne(bare)).map((h) => [h.offset, h.length, h.ext])).toEqual([[OFF, bare.length, 'svg']])
  })

  it('ignores other XML and SVG without the SVG namespace', async () => {
    expect(await scanOne(Buffer.from('<?xml version="1.0"?><note><svg/></note>', 'latin1'))).toEqual([])
    expect(await scanOne(Buffer.from('<svg width="1"><rect/></svg>', 'latin1'))).toEqual([])
  })
})

describe('Deep Scan: noise', () => {
  it('finds nothing in random data', async () => {
    const img = Buffer.alloc(4 * 1024 * 1024)
    let x = 0x9e3779b9
    for (let i = 0; i < img.length; i += 4) {
      x ^= x << 13
      x ^= x >>> 17
      x ^= x << 5
      img.writeInt32LE(x | 0, i)
    }
    expect(await run(img)).toEqual([])
  })
})
