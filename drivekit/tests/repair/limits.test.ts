// Hostile inputs: each test reproduces a review finding (quadratic scans, decompression bombs,
// huge declared sizes, stack overflows) and checks it is now bounded.

import { deflateSync, inflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import * as mp4 from '../../src/engine/repair/mp4'
import * as pdf from '../../src/engine/repair/pdf'
import * as png from '../../src/engine/repair/png'
import * as zip from '../../src/engine/repair/zip'
import { MAX_FILE } from '../../src/main/modules/repair/jobs'
import { deflateBomb, makeMp4, makePdf, makeZip, noise, PDF_OBJECTS, pngChunk, zipLocal, zlibBomb } from './samples'

const timed = <T>(fn: () => T): { value: T; ms: number } => {
  const t = performance.now()
  const value = fn()
  return { value, ms: performance.now() - t }
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const ihdr = (w: number, h: number, colorType: number) => {
  const b = Buffer.alloc(13)
  b.writeUInt32BE(w, 0)
  b.writeUInt32BE(h, 4)
  b[8] = 8
  b[9] = colorType
  return pngChunk('IHDR', b)
}

describe('zip limits', () => {
  it('20k entries with a descriptor flag but no descriptor are scanned in linear time', () => {
    const parts: Buffer[] = []
    for (let i = 0; i < 20000; i++) parts.push(zipLocal({ name: `f${i}.txt`, data: noise(10, i + 1), flags: 8, csize: 0, usize: 0 }))
    const buf = Buffer.concat(parts)
    const { value, ms } = timed(() => zip.analyze(buf))
    expect(ms).toBeLessThan(2000)
    expect(value.repairable).toBe(false)
    expect(value.problems.join()).toMatch(/end of its data not found/)
  })

  it('still finds descriptors that end entries (with and without signature)', () => {
    const z = makeZip([
      { name: 'a.txt', data: noise(3000, 1), method: 8, descriptor: 'sig' },
      { name: 'b.txt', data: noise(3000, 2), method: 8, descriptor: 'nosig' },
      { name: 'c.txt', data: noise(100, 3), method: 0 }
    ]).zip
    const e = zip.scanEntries(z)
    expect(e.map((x) => [x.name, x.error])).toEqual([
      ['a.txt', null],
      ['b.txt', null],
      ['c.txt', null]
    ])
  })

  it('a 1 MB deflate bomb is stopped at its declared size + 1 instead of inflating to 1 GiB', () => {
    const { raw } = deflateBomb()
    const z = Buffer.concat([zipLocal({ name: 'bomb.txt', data: raw, method: 8, crc: 0, usize: 1000 }), makeZip([{ name: 'ok.txt', data: Buffer.from('fine'), method: 0 }]).zip])
    const { value, ms } = timed(() => zip.scanEntries(z))
    expect(ms).toBeLessThan(2000)
    expect(value[0]!.error).toMatch(/decompresses to more than its declared 1000 bytes/)
    expect(value[1]!.error).toBeNull()
  })

  it('entries declaring more than 512 MB are kept unchecked rather than inflated', () => {
    const { raw, inflated } = deflateBomb()
    const z = zipLocal({ name: 'big.bin', data: raw, method: 8, crc: 0, usize: inflated })
    const { value, ms } = timed(() => zip.scanEntries(z))
    expect(ms).toBeLessThan(2000)
    expect(value[0]!.error).toBeNull()
    expect(value[0]!.unverified).toMatch(/too large to check/)
  })

  it('a damaged stored entry is skipped as a whole: a ZIP inside it does not become top-level entries', () => {
    const inner = makeZip([
      { name: 'inner-a.txt', data: noise(200, 5), method: 0 },
      { name: 'inner-b.txt', data: noise(200, 6), method: 0 }
    ]).zip
    const { zip: outer, offsets } = makeZip([
      { name: 'inner.zip', data: inner, method: 0 },
      { name: 'c.txt', data: noise(50, 7), method: 0 }
    ])
    const bad = Buffer.from(outer)
    // Corrupt a byte of inner-a.txt's data: the outer entry's CRC no longer matches.
    bad[offsets[0]! + 30 + 'inner.zip'.length + 30 + 'inner-a.txt'.length + 10]! ^= 0xff
    const names = zip.scanEntries(bad).map((e) => [e.name, !!e.error])
    expect(names).toEqual([
      ['inner.zip', true],
      ['c.txt', false]
    ])
  })
})

describe('png limits', () => {
  it('a 20000x20000 RGBA image is reported as too large, not repairable, without allocating it', () => {
    const idat = pngChunk('IDAT', deflateSync(Buffer.alloc(1000)))
    const buf = Buffer.concat([PNG_SIG, ihdr(20000, 20000, 6), idat])
    const { value, ms } = timed(() => png.analyze(buf))
    expect(ms).toBeLessThan(2000)
    expect(value.repairable).toBe(false)
    expect(value.problems.join()).toMatch(/too large to repair \(20000x20000/)
    expect(() => png.repair(buf)).toThrow(/too large to repair/)
  })

  it('an IDAT bomb inflates only to the expected size + 1, and the repaired copy is exactly the image size', () => {
    const w = 100
    const h = 100
    const buf = Buffer.concat([PNG_SIG, ihdr(w, h, 2), pngChunk('IDAT', zlibBomb()), pngChunk('IEND', Buffer.alloc(0))])
    const { value, ms } = timed(() => png.analyze(buf))
    expect(ms).toBeLessThan(2000)
    expect(value.repairable).toBe(true)
    expect(value.problems.join()).toMatch(/decompresses to more than the image size/)
    const fixed = png.repair(buf).data
    const chunks: Buffer[] = []
    for (let p = 8; p < fixed.length; ) {
      const len = fixed.readUInt32BE(p)
      if (fixed.toString('latin1', p + 4, p + 8) === 'IDAT') chunks.push(fixed.subarray(p + 8, p + 8 + len))
      p += 12 + len
    }
    expect(inflateSync(Buffer.concat(chunks)).length).toBe(png.expectedRawSize({ width: w, height: h, bitDepth: 8, colorType: 2, interlace: 0 }))
  })
})

describe('pdf limits', () => {
  const pdfOf = (body: string) => Buffer.from(`%PDF-1.4\n${body}%%EOF\n`, 'latin1')

  it('80k objects without "endobj" are scanned in linear time', () => {
    let body = ''
    for (let i = 1; i <= 80000; i++) body += `${i} 0 obj\n<< /A ${i} >>\n`
    const { value, ms } = timed(() => pdf.analyze(pdfOf(body)))
    expect(ms).toBeLessThan(2000)
    expect(value.problems.join()).toMatch(/80000 object\(s\) are cut off/)
  })

  it('80k objects in a file without any "stream" keyword are scanned in linear time', () => {
    let body = '1 0 obj\n<< /Type /Catalog >>\nendobj\n'
    for (let i = 2; i <= 80000; i++) body += `${i} 0 obj\n<< /A ${i} >>\nendobj\n`
    const { value, ms } = timed(() => pdf.analyze(pdfOf(body)))
    expect(ms).toBeLessThan(2000)
    expect(value.repairable).toBe(true)
  })

  it('many "trailer" keywords are read in linear time', () => {
    const buf = Buffer.concat([makePdf(PDF_OBJECTS).subarray(0, 300), Buffer.from('trailer '.repeat(200000), 'latin1')])
    const { ms } = timed(() => pdf.repair(buf))
    expect(ms).toBeLessThan(2000)
  })

  it('repairs a file with 200k objects (no stack overflow from spreading them into Math.max)', () => {
    let body = '1 0 obj\n<< /Type /Catalog >>\nendobj\n'
    for (let i = 2; i <= 200000; i++) body += `${i} 0 obj\n${i}\nendobj\n`
    const r = pdf.repair(pdfOf(body))
    expect(r.actions.join()).toMatch(/cross-reference table for 200000 objects/)
    expect(r.data.toString('latin1')).toMatch(/xref\n0 200001\n/)
  })

  it('refuses to rebuild a table for implausibly large object numbers', () => {
    for (const n of [8388608, 9999999999]) {
      const buf = pdfOf(`1 0 obj\n<< /Type /Catalog >>\nendobj\n${n} 0 obj\n<< >>\nendobj\n`)
      const a = pdf.analyze(buf)
      expect(a.repairable).toBe(false)
      expect(a.problems.join()).toMatch(new RegExp(`Object number ${n} is implausibly large`))
      expect(() => pdf.repair(buf)).toThrow(/implausibly large/)
    }
    // Large but plausible numbers (dense enough) still work.
    const ok = pdfOf(`1 0 obj\n<< /Type /Catalog >>\nendobj\n90000 0 obj\n<< >>\nendobj\n`)
    expect(pdf.analyze(ok).repairable).toBe(true)
  })

  it('an object stream bomb is stopped at 64 MB', () => {
    const z = zlibBomb()
    const objStm = `2 0 obj\n<< /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode /Length ${z.length} >>\nstream\n`
    const buf = Buffer.concat([Buffer.from(`%PDF-1.5\n1 0 obj\n<< /Type /Catalog >>\nendobj\n${objStm}`, 'latin1'), z, Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1')])
    const { value, ms } = timed(() => pdf.analyze(buf))
    expect(ms).toBeLessThan(5000)
    expect(value.problems.join()).toMatch(/Object stream 2 could not be read \(the stream decompresses to more than 64 MB/)
  })
})

describe('mp4 limits', () => {
  it('deeply nested containers do not overflow the stack', () => {
    const depth = 200000
    const buf = Buffer.alloc(depth * 8)
    for (let i = 0; i < depth; i++) {
      buf.writeUInt32BE(buf.length - i * 8, i * 8)
      buf.write('trak', i * 8 + 4, 'latin1')
    }
    expect(mp4.maxChunkOffset(buf, 0, buf.length)).toBe(-1)
  })

  it('still finds chunk offsets in nested containers', () => {
    const { mp4: file, mdatAt } = makeMp4(4000)
    expect(mp4.maxChunkOffset(file, 0, file.length)).toBe(mdatAt + 8 + 2000)
  })

  it('repairs in place instead of copying the whole video', () => {
    const { mp4: file } = makeMp4(4000)
    const cut = file.subarray(0, file.length - 1500)
    const r = mp4.repair(cut)
    expect(r.data.buffer).toBe(cut.buffer)
    expect(r.data.byteOffset).toBe(cut.byteOffset)
  })
})

describe('file size limit', () => {
  it('is the largest size Node can read into one buffer (2 GiB - 1)', () => {
    expect(MAX_FILE).toBe(2 ** 31 - 1)
  })
})
