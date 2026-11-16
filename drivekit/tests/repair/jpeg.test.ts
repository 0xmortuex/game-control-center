import { describe, expect, it } from 'vitest'
import { analyze, findMainScan, nextMarker, repair, walkJpeg } from '../../src/engine/repair/jpeg'
import { makeJpeg } from './samples'

/** A repaired JPEG must start with SOI, walk cleanly and end exactly at its EOI. */
function expectWellFormed(b: Buffer): void {
  expect(b.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]))
  const w = walkJpeg(b, 2)
  expect(w.stop).toBe('eoi')
  expect(w.eoi + 2).toBe(b.length)
  expect(w.hasSof && w.hasDqt && w.hasDht).toBe(true)
}

describe('jpeg', () => {
  const good = makeJpeg({ w: 256, h: 256, thumbnail: true })

  it('reports a healthy photo as ok', () => {
    expect(analyze(good)).toEqual({ ok: true, problems: [], repairable: false })
    expect(() => repair(good)).toThrow(/Nothing to repair/)
  })

  it('skips stuffed bytes and restart markers in scan data', () => {
    const scan = Buffer.from([0x12, 0xff, 0x00, 0x34, 0xff, 0xd3, 0x56, 0xff, 0xff, 0xd9])
    expect(nextMarker(scan, 0)).toBe(8)
  })

  it('trims garbage after EOI', () => {
    const bad = Buffer.concat([good, Buffer.from('trailing junk bytes')])
    const a = analyze(bad)
    expect(a.repairable).toBe(true)
    expect(a.problems.join()).toMatch(/19 bytes of extra data/)
    const r = repair(bad)
    expect(r.data.equals(good)).toBe(true)
  })

  it('closes a photo cut off inside the scan data', () => {
    const scanAt = walkJpeg(good, 2).firstScan
    const cut = good.subarray(0, scanAt + 100)
    expect(analyze(cut).problems.join()).toMatch(/cut off inside the image data/)
    const r = repair(cut)
    expectWellFormed(r.data)
    // Everything that existed is kept; only EOI is added.
    expect(r.data.subarray(0, cut.length).equals(cut)).toBe(true)
    expect(r.data.length).toBe(cut.length + 2)
  })

  it('drops a dangling FF before adding EOI', () => {
    const scanAt = walkJpeg(good, 2).firstScan
    const cut = Buffer.concat([good.subarray(0, scanAt + 10), Buffer.from([0xff])])
    const r = repair(cut)
    expectWellFormed(r.data)
    expect(r.data.length).toBe(scanAt + 10 + 2)
  })

  it('restores a destroyed SOI without a reference', () => {
    const bad = Buffer.from(good)
    bad[0] = 0
    bad[1] = 0
    const a = analyze(bad)
    expect(a.repairable).toBe(true)
    expect(repair(bad).data.equals(good)).toBe(true)
  })

  it('finds the main scan, not the EXIF thumbnail scan', () => {
    expect(findMainScan(good)).toBe(walkJpeg(good, 2).firstScan)
  })

  it('needs a reference when the header is corrupt, and rebuilds it from one', () => {
    const bad = Buffer.from(good)
    // Destroy SOI, JFIF and the start of the EXIF segment (bad segment lengths).
    bad.fill(0x00, 0, 40)
    const a = analyze(bad)
    expect(a.repairable).toBe(false)
    expect(a.needsReference).toBe(true)
    expect(() => repair(bad)).toThrow(/reference photo/)
    // A healthy photo from the "same camera" (same tables and size) but different content.
    const ref = makeJpeg({ w: 256, h: 256, thumbnail: true })
    expect(analyze(bad, { reference: ref }).repairable).toBe(true)
    const r = repair(bad, { reference: ref })
    expectWellFormed(r.data)
    expect(r.data.equals(good)).toBe(true)
  })

  it('detects a bad segment length right after SOI', () => {
    const bad = Buffer.from(good)
    bad.writeUInt16BE(0xfff0, 4) // APP0 length now runs far past its real end
    const a = analyze(bad)
    expect(a.ok).toBe(false)
    expect(a.needsReference).toBe(true)
  })

  it('uses the reference header size when no SOS survived', () => {
    const plain = makeJpeg({ w: 256, h: 256 })
    const scanAt = walkJpeg(plain, 2).firstScan
    const bad = Buffer.from(plain)
    bad.fill(0x00, 0, scanAt) // whole header including SOS gone
    const r = repair(bad, { reference: makeJpeg({ w: 256, h: 256 }) })
    expectWellFormed(r.data)
    expect(r.data.equals(plain)).toBe(true)
    expect(r.actions.join()).toMatch(/assumed the image data starts/)
  })

  it('rejects a damaged reference', () => {
    const bad = Buffer.from(good)
    bad.fill(0, 0, 40)
    expect(() => repair(bad, { reference: good.subarray(0, 50) })).toThrow(/reference photo/)
  })
})
