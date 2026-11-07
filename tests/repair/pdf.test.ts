import { deflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { analyze, repair } from '../../src/engine/repair/pdf'
import { makePdf, PDF_OBJECTS } from './samples'

interface Xref {
  direct: Map<number, number>
  packed: Map<number, [number, number]>
  trailer: string
}

/** Independently reads the newest cross-reference section (classic table or uncompressed W [1 4 2] stream). */
function readXref(buf: Buffer): Xref {
  const text = buf.toString('latin1')
  expect(text.trimEnd().endsWith('%%EOF')).toBe(true)
  const m = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(text)
  expect(m).not.toBeNull()
  const at = Number(m![1])
  const direct = new Map<number, number>()
  const packed = new Map<number, [number, number]>()
  if (text.startsWith('xref', at)) {
    const head = /^xref\n(\d+) (\d+)\n/.exec(text.slice(at))!
    let p = at + head[0].length
    for (let i = 0; i < Number(head[2]); i++, p += 20) {
      const row = text.slice(p, p + 20)
      expect(row).toMatch(/^\d{10} \d{5} [nf]\r\n$/)
      if (row[17] === 'n') direct.set(Number(head[1]) + i, Number(row.slice(0, 10)))
    }
    return { direct, packed, trailer: text.slice(p) }
  }
  const dict = text.slice(at, text.indexOf('stream', at))
  expect(dict).toMatch(/\/Type \/XRef/)
  expect(dict).toMatch(/\/W \[1 4 2\]/)
  const len = Number(/\/Length (\d+)/.exec(dict)![1])
  const start = text.indexOf('stream', at) + 7
  const rows = buf.subarray(start, start + len)
  for (let n = 0; n * 7 < rows.length; n++) {
    const t = rows[n * 7]!
    const f2 = rows.readUInt32BE(n * 7 + 1)
    const f3 = rows.readUInt16BE(n * 7 + 5)
    if (t === 1) direct.set(n, f2)
    if (t === 2) packed.set(n, [f2, f3])
  }
  return { direct, packed, trailer: dict }
}

/** Every direct entry must point exactly at "N G obj" for its own number. */
function expectOffsetsValid(buf: Buffer, x: Xref): void {
  const text = buf.toString('latin1')
  for (const [num, off] of x.direct) expect(text.slice(off, off + 20)).toMatch(new RegExp(`^${num} \\d+ obj`))
}

describe('pdf', () => {
  const good = makePdf(PDF_OBJECTS)

  it('reports a healthy PDF as ok', () => {
    expect(analyze(good)).toEqual({ ok: true, problems: [], repairable: false })
    expectOffsetsValid(good, readXref(good))
  })

  it('rebuilds an xref whose offsets are wrong', () => {
    // Insert bytes after object 1 so every later offset is wrong.
    const text = good.toString('latin1')
    const cut = text.indexOf('2 0 obj')
    const pad = '% a comment that shifts everything\n'
    // Keep startxref itself correct, so only the table's entries are wrong.
    const shifted = text.slice(0, cut) + pad + text.slice(cut)
    const bad = Buffer.from(shifted.replace(/startxref\n(\d+)/, (_m, n: string) => `startxref\n${Number(n) + pad.length}`), 'latin1')
    const a = analyze(bad)
    expect(a.problems.join()).toMatch(/wrong place/)
    expect(a.repairable).toBe(true)
    const r = repair(bad)
    const x = readXref(r.data)
    expect(x.direct.size).toBe(5)
    expectOffsetsValid(r.data, x)
    expect(x.trailer).toMatch(/\/Root 1 0 R/)
    expect(x.trailer).toMatch(/\/Info 4 0 R/)
    expect(x.trailer).toMatch(/\/Size 6/)
    expect(analyze(r.data).ok).toBe(true)
  })

  it('fixes a file cut off before its xref and %%EOF', () => {
    const text = good.toString('latin1')
    const bad = Buffer.from(text.slice(0, text.indexOf('xref')), 'latin1')
    const a = analyze(bad)
    expect(a.problems.join()).toMatch(/%%EOF/)
    const r = repair(bad)
    expect(r.actions.join()).toMatch(/end-of-file marker/)
    const x = readXref(r.data)
    expectOffsetsValid(r.data, x)
    expect(x.direct.size).toBe(5)
    expect(analyze(r.data).ok).toBe(true)
  })

  it('trims garbage after the last %%EOF and keeps the rest byte-identical', () => {
    const bad = Buffer.concat([good, Buffer.from('\x00\x01garbage garbage')])
    const a = analyze(bad)
    expect(a.problems.join()).toMatch(/extra data after the end-of-file/)
    const r = repair(bad)
    expect(r.data.subarray(0, good.length - 1).equals(good.subarray(0, good.length - 1))).toBe(true)
    expect(analyze(r.data).ok).toBe(true)
  })

  it('finds the catalog when the trailer is gone and drops a cut-off object', () => {
    const text = good.toString('latin1')
    const bad = Buffer.from(text.slice(0, text.indexOf('xref')) + '6 0 obj\n<< /Type /Annot /Rect [0 0', 'latin1')
    const r = repair(bad)
    const x = readXref(r.data)
    expectOffsetsValid(r.data, x)
    expect(x.direct.has(6)).toBe(false)
    expect(x.trailer).toMatch(/\/Root 1 0 R/)
    expect(r.actions.join()).toMatch(/cut-off object/)
  })

  it('indexes objects inside object streams with a cross-reference stream', () => {
    // Objects 1 (catalog) and 2 (pages) live in object stream 5.
    const inner = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>']
    const o1 = inner[0]!
    const head = `1 0 2 ${o1.length + 1} `
    const content = deflateSync(Buffer.from(head + inner.join(' '), 'latin1'))
    let s = '%PDF-1.5\n'
    s += '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>\nendobj\n'
    s += '4 0 obj\n<< /Producer (test) >>\nendobj\n'
    s += `5 0 obj\n<< /Type /ObjStm /N 2 /First ${head.length} /Filter /FlateDecode /Length ${content.length} >>\nstream\n`
    const bad = Buffer.concat([Buffer.from(s, 'latin1'), content, Buffer.from('\nendstream\nendobj\n', 'latin1')])
    const a = analyze(bad)
    expect(a.repairable).toBe(true)
    const r = repair(bad)
    const x = readXref(r.data)
    expectOffsetsValid(r.data, x)
    expect([...x.direct.keys()].sort()).toEqual([3, 4, 5, 6])
    expect(x.packed.get(1)).toEqual([5, 0])
    expect(x.packed.get(2)).toEqual([5, 1])
    expect(x.trailer).toMatch(/\/Root 1 0 R/)
    expect(analyze(r.data).ok).toBe(true)
  })

  it('validates a healthy compressed xref stream with a PNG Up predictor, and catches a wrong entry', () => {
    const head = '%PDF-1.5\n'
    const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [] /Count 0 >>']
    let s = head
    const offs: number[] = []
    objs.forEach((b, i) => {
      offs.push(s.length)
      s += `${i + 1} 0 obj\n${b}\nendobj\n`
    })
    const build = (o: number[]) => {
      const xrefAt = s.length
      const rows = [[0, 0, 0xffff], [1, o[0]!, 0], [1, o[1]!, 0], [1, xrefAt, 0]]
      // W [1 2 1]: 4 bytes per row; PNG Up filter on each row.
      const plain = rows.map(([t, f2, f3]) => Buffer.from([t!, (f2! >> 8) & 0xff, f2! & 0xff, f3! & 0xff]))
      const filtered = plain.map((r, i) => Buffer.concat([Buffer.from([2]), Buffer.from(r.map((v, k) => (v - (i ? plain[i - 1]![k]! : 0)) & 0xff))]))
      const z = deflateSync(Buffer.concat(filtered))
      const dict = `<< /Type /XRef /Size 4 /W [1 2 1] /Root 1 0 R /Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 4 >> /Length ${z.length} >>`
      return Buffer.concat([Buffer.from(`${s}3 0 obj\n${dict}\nstream\n`, 'latin1'), z, Buffer.from(`\nendstream\nendobj\nstartxref\n${xrefAt}\n%%EOF\n`, 'latin1')])
    }
    expect(analyze(build(offs))).toEqual({ ok: true, problems: [], repairable: false })
    const wrong = analyze(build([offs[0]!, offs[1]! + 3]))
    expect(wrong.problems.join()).toMatch(/wrong place for object 2/)
    expect(wrong.repairable).toBe(true)
  })

  it('refuses a file without any objects', () => {
    const a = analyze(Buffer.from('%PDF-1.4\nnothing here', 'latin1'))
    expect(a.repairable).toBe(false)
  })
})
