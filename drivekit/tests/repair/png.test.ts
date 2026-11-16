import { inflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { analyze, expectedRawSize, repair } from '../../src/engine/repair/png'
import { makePng, readPng } from './samples'

/** Strict checks on a repaired PNG: every CRC valid, ends with IEND, IDAT inflates to the exact size. */
function expectValid(buf: Buffer, h: number, rowBytes: number): Buffer {
  const chunks = readPng(buf)
  expect(chunks.every((c) => c.crcOk)).toBe(true)
  expect(chunks[0]!.type).toBe('IHDR')
  expect(chunks[chunks.length - 1]!.type).toBe('IEND')
  const raw = inflateSync(Buffer.concat(chunks.filter((c) => c.type === 'IDAT').map((c) => c.data)))
  expect(raw.length).toBe(h * (rowBytes + 1))
  for (let y = 0; y < h; y++) expect(raw[y * (rowBytes + 1)]!).toBeLessThanOrEqual(4)
  return raw
}

describe('png', () => {
  const { png, raw, rowBytes, h } = makePng()

  it('reports a healthy PNG as ok', () => {
    expect(analyze(png)).toEqual({ ok: true, problems: [], repairable: false })
    expectValid(png, h, rowBytes)
  })

  it('recomputes bad chunk CRCs without touching the image data', () => {
    const bad = Buffer.from(png)
    // Corrupt the tEXt chunk's CRC (last 4 bytes of the chunk after IHDR).
    const textEnd = 8 + 25 + 12 + 12
    bad.writeUInt32BE(0xdeadbeef, textEnd - 4)
    expect(analyze(bad).problems.join()).toMatch(/checksum/)
    const r = repair(bad)
    expect(r.data.equals(png)).toBe(true)
  })

  it('adds a missing IEND and trims trailing garbage', () => {
    const noEnd = png.subarray(0, png.length - 12)
    expect(analyze(noEnd).problems.join()).toMatch(/IEND/)
    expect(repair(noEnd).data.equals(png)).toBe(true)
    const junk = Buffer.concat([png, Buffer.from('garbage after the end')])
    expect(analyze(junk).problems.join()).toMatch(/21 bytes of extra data/)
    expect(repair(junk).data.equals(png)).toBe(true)
  })

  it('rebuilds a cut-off image: recovered rows kept, the rest padded', () => {
    const cut = png.subarray(0, Math.floor(png.length * 0.6))
    const a = analyze(cut)
    expect(a.repairable).toBe(true)
    const r = repair(cut)
    const out = expectValid(r.data, h, rowBytes)
    // At least a few complete rows survived and are byte-identical to the original.
    const kept = 4 * (rowBytes + 1)
    expect(out.subarray(0, kept).equals(raw.subarray(0, kept))).toBe(true)
    // The padding is zero rows.
    expect(out.subarray(out.length - rowBytes - 1).every((b) => b === 0)).toBe(true)
  })

  it('recovers the readable part when the stream is corrupt in the middle', () => {
    const bad = Buffer.from(png)
    const firstIdat = png.indexOf('IDAT')
    // Scramble bytes well inside the first IDAT's compressed data.
    for (let i = firstIdat + 200; i < firstIdat + 260; i++) bad[i] = bad[i]! ^ 0x5a
    const a = analyze(bad)
    expect(a.ok).toBe(false)
    expect(a.repairable).toBe(true)
    const r = repair(bad)
    expectValid(r.data, h, rowBytes)
  })

  it('computes interlaced (Adam7) data size', () => {
    // 8x8 greyscale 8-bit: passes of 1x1,1x1,2x1,2x2,4x2,4x4,8x4 pixels, each row +1 filter byte.
    expect(expectedRawSize({ width: 8, height: 8, bitDepth: 8, colorType: 0, interlace: 1 })).toBe(79)
    expect(expectedRawSize({ width: 8, height: 8, bitDepth: 8, colorType: 0, interlace: 0 })).toBe(72)
    expect(expectedRawSize({ width: 3, height: 2, bitDepth: 1, colorType: 0, interlace: 0 })).toBe(4)
  })

  it('refuses a file without IHDR', () => {
    const bad = Buffer.concat([png.subarray(0, 8), png.subarray(8 + 25)])
    expect(analyze(bad).repairable).toBe(false)
    expect(() => repair(bad)).toThrow(/IHDR/)
  })
})
