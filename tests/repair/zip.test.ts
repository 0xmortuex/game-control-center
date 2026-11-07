import { crc32, inflateRawSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { analyze, repair, zipFlavor } from '../../src/engine/repair/zip'
import { makeZip, noise, type ZipIn } from './samples'

/** Independent strict reader: EOCD at the very end, central directory -> local headers, every entry checked. */
function readZip(buf: Buffer): Map<string, Buffer> {
  const eocd = buf.length - 22
  expect(buf.readUInt32LE(eocd)).toBe(0x06054b50)
  const n = buf.readUInt16LE(eocd + 10)
  const cdSize = buf.readUInt32LE(eocd + 12)
  let p = buf.readUInt32LE(eocd + 16)
  expect(p + cdSize).toBe(eocd)
  const out = new Map<string, Buffer>()
  for (let i = 0; i < n; i++) {
    expect(buf.readUInt32LE(p)).toBe(0x02014b50)
    const method = buf.readUInt16LE(p + 10)
    const crc = buf.readUInt32LE(p + 16)
    const csize = buf.readUInt32LE(p + 20)
    const usize = buf.readUInt32LE(p + 24)
    const nameLen = buf.readUInt16LE(p + 28)
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen)
    const lfh = buf.readUInt32LE(p + 42)
    expect(buf.readUInt32LE(lfh)).toBe(0x04034b50)
    if (!(buf.readUInt16LE(lfh + 6) & 8)) expect(buf.readUInt32LE(lfh + 14)).toBe(crc)
    expect(buf.toString('utf8', lfh + 30, lfh + 30 + buf.readUInt16LE(lfh + 26))).toBe(name)
    const start = lfh + 30 + buf.readUInt16LE(lfh + 26) + buf.readUInt16LE(lfh + 28)
    const comp = buf.subarray(start, start + csize)
    const data = method === 8 ? inflateRawSync(comp) : comp
    expect(data.length).toBe(usize)
    expect(crc32(data)).toBe(crc)
    out.set(name, Buffer.from(data))
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32)
  }
  return out
}

const ENTRIES: ZipIn[] = [
  { name: '[Content_Types].xml', data: Buffer.from('<Types>' + 'x'.repeat(500) + '</Types>'), method: 8 },
  { name: 'word/document.xml', data: Buffer.from('<w:document>' + 'hello '.repeat(300) + '</w:document>'), method: 8, descriptor: 'sig' },
  { name: 'word/media/image1.png', data: noise(3000, 9), method: 0 },
  { name: 'word/styles.xml', data: Buffer.from('<styles>' + 'abc'.repeat(400) + '</styles>'), method: 8, descriptor: 'nosig' },
  { name: 'docProps/app.xml', data: Buffer.from('<app/>'.repeat(50)), method: 8 }
]

describe('zip', () => {
  const { zip, cdOffset, offsets } = makeZip(ENTRIES)

  it('reads a healthy archive as ok and names the flavor', () => {
    expect(analyze(zip)).toEqual({ ok: true, problems: [], repairable: false })
    expect(zipFlavor(zip)).toBe('docx')
    expect(readZip(zip).size).toBe(5)
  })

  it('rebuilds a missing central directory, including entries with data descriptors', () => {
    const bad = zip.subarray(0, cdOffset)
    const a = analyze(bad)
    expect(a.problems.join()).toMatch(/central directory/)
    expect(a.repairable).toBe(true)
    const r = repair(bad)
    const files = readZip(r.data)
    expect([...files.keys()]).toEqual(ENTRIES.map((e) => e.name))
    for (const e of ENTRIES) expect(files.get(e.name)!.equals(e.data)).toBe(true)
  })

  it('drops entries that fail to inflate or fail the CRC and reports them', () => {
    const bad = Buffer.from(zip.subarray(0, cdOffset + 30)) // CD cut off too
    // Corrupt the deflated data of entry 0 and the stored data of entry 2.
    const dataOf = (i: number) => offsets[i]! + 30 + Buffer.byteLength(ENTRIES[i]!.name)
    for (let k = 2; k < 8; k++) bad[dataOf(0) + k] = 0xff
    bad[dataOf(2) + 100] = bad[dataOf(2) + 100]! ^ 1
    const a = analyze(bad)
    expect(a.problems.some((p) => p.includes('[Content_Types].xml'))).toBe(true)
    expect(a.problems.some((p) => p.includes('image1.png') && /CRC/.test(p))).toBe(true)
    const r = repair(bad)
    const files = readZip(r.data)
    expect([...files.keys()]).toEqual(['word/document.xml', 'word/styles.xml', 'docProps/app.xml'])
    expect(r.actions.join('\n')).toMatch(/Dropped "word\/media\/image1.png"/)
    expect(r.actions.join('\n')).toMatch(/Content_Types/)
  })

  it('rebuilds when the central directory points to the wrong place', () => {
    const bad = Buffer.from(zip)
    bad.writeUInt32LE(7, bad.length - 22 + 16)
    expect(analyze(bad).problems.join()).toMatch(/position is wrong|damaged/)
    expect(readZip(repair(bad).data).size).toBe(5)
  })

  it('drops a cut-off last entry (inside its data or inside its header)', () => {
    for (const at of [offsets[4]! + 30 + 16 + 5, offsets[4]! + 40]) {
      const r = repair(zip.subarray(0, at))
      expect([...readZip(r.data).keys()]).toEqual(ENTRIES.slice(0, 4).map((e) => e.name))
      expect(r.actions.join()).toMatch(/Dropped "docProps\/a/)
    }
  })

  it('refuses an archive with nothing readable', () => {
    expect(analyze(Buffer.from('PK\x03\x04 nothing here', 'latin1')).repairable).toBe(false)
    expect(() => repair(Buffer.from('not a zip at all'))).toThrow(/no readable/)
  })
})
