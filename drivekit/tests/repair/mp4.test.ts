import { describe, expect, it } from 'vitest'
import { analyze, maxChunkOffset, repair, topLevelBoxes } from '../../src/engine/repair/mp4'
import { box, makeMp4, noise } from './samples'

describe('mp4', () => {
  it('reports a healthy file as ok', () => {
    const { mp4 } = makeMp4()
    expect(analyze(mp4)).toEqual({ ok: true, problems: [], repairable: false })
    expect(topLevelBoxes(mp4).map((b) => b.type)).toEqual(['ftyp', 'moov', 'mdat'])
  })

  it('sets the mdat size to the remaining bytes when the file is cut off', () => {
    const { mp4, mdatAt } = makeMp4(4000)
    const cut = mp4.subarray(0, mp4.length - 1500)
    const a = analyze(cut)
    expect(a.repairable).toBe(true)
    expect(a.problems.join()).toMatch(/cut off inside the media data/)
    const r = repair(cut)
    expect(r.data.length).toBe(cut.length)
    expect(r.data.readUInt32BE(mdatAt)).toBe(cut.length - mdatAt)
    const boxes = topLevelBoxes(r.data)
    expect(boxes[boxes.length - 1]).toEqual({ type: 'mdat', start: mdatAt, size: cut.length - mdatAt })
    // Only the size field changed.
    expect(Buffer.compare(r.data.subarray(mdatAt + 4), cut.subarray(mdatAt + 4))).toBe(0)
  })

  it('drops garbage after the last box when the index does not use it', () => {
    const { mp4 } = makeMp4()
    const bad = Buffer.concat([mp4, Buffer.from([0, 0, 0, 3, 0x01, 0x02, 0x03, 0x04, 0x05])])
    expect(analyze(bad).problems.join()).toMatch(/unreadable data at the end/)
    expect(repair(bad).data.equals(mp4)).toBe(true)
  })

  it('extends an mdat whose size is too small when the index points past it', () => {
    const { mp4, mdatAt } = makeMp4(4000)
    const bad = Buffer.from(mp4)
    bad.writeUInt32BE(1000, mdatAt) // wrong: the second chunk is at +2000
    // What follows the short mdat is media noise, not a box header.
    const r = repair(bad)
    expect(r.data.readUInt32BE(mdatAt)).toBe(mp4.length - mdatAt)
    expect(topLevelBoxes(r.data).map((b) => b.type)).toEqual(['ftyp', 'moov', 'mdat'])
    expect(maxChunkOffset(r.data, 0, r.data.length)).toBe(mdatAt + 8 + 2000)
  })

  it('fixes an mdat size that runs over a moov placed after it', () => {
    const { mp4, mdatAt } = makeMp4(4000, false)
    const bad = Buffer.from(mp4)
    bad.writeUInt32BE(mp4.length + 5000, mdatAt)
    const r = repair(bad)
    expect(topLevelBoxes(r.data).map((b) => b.type)).toEqual(['ftyp', 'mdat', 'moov'])
    expect(r.data.equals(mp4)).toBe(true)
  })

  it('reports a missing moov clearly and does not fake a repair', () => {
    const bad = Buffer.concat([box('ftyp', Buffer.from('isom\0\0\x02\0', 'latin1')), box('mdat', noise(2000))])
    const a = analyze(bad)
    expect(a.repairable).toBe(false)
    expect(a.problems.join()).toMatch(/moov\) is missing.*reference video.*not supported yet/)
    expect(() => repair(bad)).toThrow(/reference video/)
  })

  it('reports a cut-off moov as needing a reference', () => {
    const { mp4 } = makeMp4(1000, false)
    const bad = mp4.subarray(0, mp4.length - 20)
    const a = analyze(bad)
    expect(a.repairable).toBe(false)
    expect(a.problems.join()).toMatch(/moov\) is cut off/)
  })
})
