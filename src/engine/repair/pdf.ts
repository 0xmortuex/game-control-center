// PDF repair: rebuild the cross-reference table and trailer, fix a missing %%EOF, trim garbage.
//
// A PDF is a sequence of numbered objects ("12 0 obj ... endobj") plus a cross-reference table
// that lists each object's byte offset, and a trailer naming the document catalog (/Root).
// Readers jump through the table, so a wrong table makes a file "damaged" even when every object
// is intact. We find the objects by scanning, then write a fresh table that points at them.
// Objects packed inside object streams (/Type /ObjStm, PDF 1.5+) are found by inflating those
// streams; when there are any, the new table is written as a cross-reference stream, because the
// classic table format cannot point into object streams.

import { inflateSync } from 'node:zlib'
import type { Analysis, RepairResult } from './types'

// Strings in V8 top out near 512 MB; we read the file as one latin1 string.
const MAX_PDF = 500 * 1024 * 1024
const WS = '[\\x00\\t\\n\\f\\r ]'
const OBJ_RE = new RegExp(`(?<![0-9])(\\d{1,10})${WS}+(\\d{1,5})${WS}+obj(?![A-Za-z0-9_])`, 'g')

export interface PdfObject {
  num: number
  gen: number
  offset: number
  /** Offset just past "endobj". */
  end: number
  /** The object's text up to "stream" or "endobj" (its dictionary for dictionary objects). */
  dict: string
  /** Offset of the stream data, or -1. */
  streamAt: number
  streamEnd: number
}

interface Scan {
  objects: PdfObject[]
  incomplete: number[]
}

function nextHeader(text: string, from: number): RegExpExecArray | null {
  OBJ_RE.lastIndex = from
  return OBJ_RE.exec(text)
}

/** Finds every complete "N G obj ... endobj" in file order. Stream contents are skipped. */
export function scanObjects(text: string): Scan {
  const objects: PdfObject[] = []
  const incomplete: number[] = []
  let m = nextHeader(text, 0)
  while (m) {
    const num = Number(m[1])
    const bodyStart = m.index + m[0].length
    const next = nextHeader(text, bodyStart)
    const nextAt = next ? next.index : text.length
    let endobj = text.indexOf('endobj', bodyStart)
    const streamKw = text.indexOf('stream', bodyStart)
    if (streamKw !== -1 && (endobj === -1 || streamKw < endobj)) {
      // Binary stream data may contain anything, including text that looks like an object header.
      let at = streamKw + 6
      if (text[at] === '\r') at++
      if (text[at] === '\n') at++
      const es = text.indexOf('endstream', at)
      endobj = es === -1 ? -1 : text.indexOf('endobj', es)
      if (endobj === -1) {
        incomplete.push(num)
        break
      }
      let streamEnd = es
      if (text[streamEnd - 1] === '\n') streamEnd--
      if (text[streamEnd - 1] === '\r') streamEnd--
      objects.push({ num, gen: Number(m[2]), offset: m.index, end: endobj + 6, dict: text.slice(bodyStart, streamKw), streamAt: at, streamEnd })
      m = nextHeader(text, endobj + 6)
      continue
    }
    if (endobj === -1 || endobj > nextAt) {
      incomplete.push(num)
      m = next
      continue
    }
    objects.push({ num, gen: Number(m[2]), offset: m.index, end: endobj + 6, dict: text.slice(bodyStart, endobj), streamAt: -1, streamEnd: -1 })
    m = nextHeader(text, endobj + 6)
  }
  return { objects, incomplete }
}

const isType = (dict: string, type: string) => new RegExp(`/Type${WS}*/${type}(?![A-Za-z0-9])`).test(dict)
const intKey = (dict: string, key: string): number | null => {
  // The lookaheads stop "/Length 12 0 R" (an indirect reference) from matching as 12 or as 1.
  const r = new RegExp(`/${key}${WS}+(\\d+)(?![0-9])(?!${WS}+\\d+${WS}+R)`).exec(dict)
  return r ? Number(r[1]) : null
}
const refKey = (dict: string, key: string): string | null => {
  const r = new RegExp(`/${key}${WS}*(\\d+${WS}+\\d+${WS}+R)`).exec(dict)
  return r ? r[1]!.replace(/\s+/g, ' ') : null
}
const idKey = (dict: string): string | null => {
  const r = /\/ID\s*\[\s*(<[0-9A-Fa-f\s]*>|\([^)]*\))\s*(<[0-9A-Fa-f\s]*>|\([^)]*\))\s*\]/.exec(dict)
  return r ? `[${r[1]} ${r[2]}]` : null
}

function streamBytes(buf: Buffer, o: PdfObject): Buffer {
  const len = intKey(o.dict, 'Length')
  // A direct /Length is exact; otherwise use what lies before "endstream".
  const end = len !== null && o.streamAt + len <= o.streamEnd + 2 ? o.streamAt + len : o.streamEnd
  return buf.subarray(o.streamAt, end)
}

/** Decodes a stream that is either unfiltered or FlateDecode with an optional PNG predictor. */
function decodeStream(buf: Buffer, o: PdfObject, columns?: number): Buffer {
  // Either one name (/Filter /FlateDecode) or an array (/Filter [/A /B]).
  const f = /\/Filter\s*(?:\[([^\]]*)\]|(\/[A-Za-z0-9]+))/.exec(o.dict)
  let data = streamBytes(buf, o)
  if (f) {
    const names = (f[1] ?? f[2] ?? '').match(/\/[A-Za-z0-9]+/g) ?? []
    if (names.length !== 1 || names[0] !== '/FlateDecode') throw new Error(`unsupported filter ${names.join(' ')}`)
    data = inflateSync(data)
  }
  const pred = intKey(o.dict, 'Predictor')
  if (pred !== null && pred >= 10) {
    const cols = intKey(o.dict, 'Columns') ?? columns ?? 1
    data = unpredictPng(data, cols)
  } else if (pred !== null && pred > 1) throw new Error(`unsupported predictor ${pred}`)
  return data
}

/** Undoes PNG row filters (one byte per sample, as used by cross-reference streams). */
function unpredictPng(data: Buffer, cols: number): Buffer {
  const rows = Math.floor(data.length / (cols + 1))
  const out = Buffer.alloc(rows * cols)
  for (let r = 0; r < rows; r++) {
    const f = data[r * (cols + 1)]!
    for (let c = 0; c < cols; c++) {
      const x = data[r * (cols + 1) + 1 + c]!
      const a = c > 0 ? out[r * cols + c - 1]! : 0
      const b = r > 0 ? out[(r - 1) * cols + c]! : 0
      const cc = r > 0 && c > 0 ? out[(r - 1) * cols + c - 1]! : 0
      let v: number
      if (f === 0) v = x
      else if (f === 1) v = x + a
      else if (f === 2) v = x + b
      else if (f === 3) v = x + ((a + b) >> 1)
      else if (f === 4) {
        const p = a + b - cc
        const pa = Math.abs(p - a)
        const pb = Math.abs(p - b)
        const pc = Math.abs(p - cc)
        v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : cc)
      } else throw new Error(`invalid predictor row filter ${f}`)
      out[r * cols + c] = v & 0xff
    }
  }
  return out
}

/** True when an "N G obj" header for object `num` starts exactly at `off`. */
function objectAt(text: string, off: number, num: number): boolean {
  const r = new RegExp(`(\\d{1,10})${WS}+(\\d{1,5})${WS}+obj`, 'y')
  r.lastIndex = off
  const m = r.exec(text)
  return !!m && Number(m[1]) === num
}

interface XrefCheck {
  error: string | null
  /** Trailer dictionaries seen, newest first. */
  trailers: string[]
}

/** Follows startxref and every /Prev section, checking each in-use entry points at its object. */
function checkXref(buf: Buffer, text: string, start: number): XrefCheck {
  const trailers: string[] = []
  const seen = new Set<number>()
  let off: number | null = start
  while (off !== null) {
    if (seen.has(off)) return { error: 'The cross-reference sections form a loop', trailers }
    seen.add(off)
    if (off >= text.length) return { error: 'startxref points past the end of the file', trailers }
    if (text.startsWith('xref', off)) {
      const row = new RegExp(`${WS}*(\\d{10})${WS}+(\\d{5})${WS}+([nf])`, 'y')
      const sect = new RegExp(`${WS}*(\\d+)${WS}+(\\d+)(?=${WS})`, 'y')
      let p = off + 4
      for (;;) {
        sect.lastIndex = p
        const s = sect.exec(text)
        if (!s) break
        p = sect.lastIndex
        const first = Number(s[1])
        const count = Number(s[2])
        for (let i = 0; i < count; i++) {
          row.lastIndex = p
          const e = row.exec(text)
          if (!e) return { error: `The cross-reference table is damaged near offset ${p}`, trailers }
          p = row.lastIndex
          if (e[3] === 'n' && !objectAt(text, Number(e[1]), first + i)) return { error: `The cross-reference table points to the wrong place for object ${first + i}`, trailers }
        }
      }
      const t = new RegExp(`${WS}*trailer${WS}*<<`, 'y')
      t.lastIndex = p
      if (!t.exec(text)) return { error: 'The trailer after the cross-reference table is missing', trailers }
      const dict = text.slice(p, text.indexOf('startxref', p) === -1 ? p + 4096 : text.indexOf('startxref', p))
      trailers.push(dict)
      off = intKey(dict, 'Prev')
      continue
    }
    const m = new RegExp(`(\\d{1,10})${WS}+(\\d{1,5})${WS}+obj`, 'y')
    m.lastIndex = off
    const h = m.exec(text)
    if (!h) return { error: 'startxref does not point to a cross-reference table', trailers }
    const es = text.indexOf('endstream', off)
    const eo = es === -1 ? -1 : text.indexOf('endobj', es)
    if (eo === -1) return { error: 'The cross-reference stream is cut off', trailers }
    const o = scanObjects(text.slice(off, eo + 6)).objects[0]
    if (!o || !isType(o.dict, 'XRef') || o.streamAt < 0) return { error: 'startxref does not point to a cross-reference table', trailers }
    const obj: PdfObject = { ...o, offset: o.offset + off, end: o.end + off, streamAt: o.streamAt + off, streamEnd: o.streamEnd + off }
    trailers.push(obj.dict)
    const w = /\/W\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s*\]/.exec(obj.dict)
    const size = intKey(obj.dict, 'Size')
    if (!w || size === null) return { error: 'The cross-reference stream is missing /W or /Size', trailers }
    const ws = [Number(w[1]), Number(w[2]), Number(w[3])]
    const rowLen = ws[0]! + ws[1]! + ws[2]!
    let data: Buffer
    try {
      data = decodeStream(buf, obj, rowLen)
    } catch (e) {
      return { error: `The cross-reference stream cannot be read (${(e as Error).message})`, trailers }
    }
    const idx = /\/Index\s*\[([\d\s]+)\]/.exec(obj.dict)?.[1]?.trim().split(/\s+/).map(Number) ?? [0, size]
    const field = (at: number, n: number) => {
      let v = 0
      for (let i = 0; i < n; i++) v = v * 256 + data[at + i]!
      return v
    }
    let r = 0
    for (let k = 0; k + 1 < idx.length; k += 2) {
      for (let i = 0; i < idx[k + 1]!; i++, r++) {
        if ((r + 1) * rowLen > data.length) return { error: 'The cross-reference stream is shorter than its index says', trailers }
        const type = ws[0] ? field(r * rowLen, ws[0]) : 1
        if (type === 1 && !objectAt(text, field(r * rowLen + ws[0]!, ws[1]!), idx[k]! + i))
          return { error: `The cross-reference stream points to the wrong place for object ${idx[k]! + i}`, trailers }
      }
    }
    off = intKey(obj.dict, 'Prev')
  }
  return { error: null, trailers }
}

interface Located {
  kind: 'direct' | 'packed'
  /** File position of the definition (later definitions replace earlier ones, as in incremental updates). */
  pos: number
  offset: number
  gen: number
  stream: number
  index: number
}

interface Index {
  table: Map<number, Located>
  root: number | null
  trailerDicts: string[]
  notes: string[]
  incomplete: number[]
}

/** Locates every object, including those inside object streams, and the document catalog. */
function buildIndex(buf: Buffer, text: string): Index {
  const { objects, incomplete } = scanObjects(text)
  const table = new Map<number, Located>()
  const notes: string[] = []
  const trailerDicts: string[] = []
  let root: { num: number; pos: number } | null = null
  const put = (num: number, l: Located) => {
    const old = table.get(num)
    if (!old || old.pos <= l.pos) table.set(num, l)
  }
  for (const o of objects) {
    put(o.num, { kind: 'direct', pos: o.offset, offset: o.offset, gen: o.gen, stream: 0, index: 0 })
    if (isType(o.dict, 'Catalog')) root = { num: o.num, pos: o.offset }
    if (isType(o.dict, 'XRef')) trailerDicts.push(o.dict)
    if (!isType(o.dict, 'ObjStm') || o.streamAt < 0) continue
    let data: Buffer
    try {
      data = decodeStream(buf, o)
    } catch (e) {
      notes.push(`Object stream ${o.num} could not be read (${(e as Error).message}); objects inside it are not indexed`)
      continue
    }
    const n = intKey(o.dict, 'N') ?? 0
    const first = intKey(o.dict, 'First') ?? 0
    const head = data.toString('latin1', 0, first).trim().split(/\s+/).map(Number)
    for (let i = 0; i < n && 2 * i + 1 < head.length; i++) {
      const num = head[2 * i]!
      put(num, { kind: 'packed', pos: o.offset, offset: 0, gen: 0, stream: o.num, index: i })
      const from = first + head[2 * i + 1]!
      const to = 2 * i + 3 < head.length ? first + head[2 * i + 3]! : data.length
      if (isType(data.toString('latin1', from, to), 'Catalog') && (!root || root.pos <= o.offset)) root = { num, pos: o.offset }
    }
  }
  for (let i = text.indexOf('trailer'); i !== -1; i = text.indexOf('trailer', i + 7)) trailerDicts.push(text.slice(i, i + 4096))
  // A trailer's /Root is the fallback when no object says /Type /Catalog.
  if (!root) {
    for (const d of trailerDicts.slice().reverse()) {
      const r = refKey(d, 'Root')
      const num = r ? Number(r.split(' ')[0]) : NaN
      if (table.has(num)) {
        root = { num, pos: 0 }
        break
      }
    }
  }
  return { table, root: root ? root.num : null, trailerDicts, notes, incomplete }
}

interface Diagnosis {
  text: string
  headerAt: number
  eofAt: number
  trailing: number
  xref: XrefCheck | null
  needsRebuild: boolean
  problems: string[]
}

function diagnose(buf: Buffer): Diagnosis {
  if (buf.length > MAX_PDF) throw new Error('PDF files over 500 MB are not supported')
  const text = buf.toString('latin1')
  const problems: string[] = []
  const headerAt = text.indexOf('%PDF-')
  if (headerAt === -1 || headerAt > 1024) problems.push('The %PDF header is missing')
  else if (headerAt > 0) problems.push(`${headerAt} bytes of junk before the %PDF header`)
  const eofAt = text.lastIndexOf('%%EOF')
  let trailing = 0
  if (eofAt === -1) problems.push('The end-of-file marker (%%EOF) is missing')
  else {
    const rest = text.slice(eofAt + 5)
    trailing = rest.replace(/^[\r\n\t \x00]+/, '').length === 0 ? 0 : rest.length
    if (trailing) problems.push(`${trailing} bytes of extra data after the end-of-file marker`)
  }
  const sx = eofAt === -1 ? -1 : text.lastIndexOf('startxref', eofAt)
  const sxm = sx === -1 ? null : new RegExp(`startxref${WS}+(\\d+)`, 'y')
  let xref: XrefCheck | null = null
  if (sxm) {
    sxm.lastIndex = sx
    const m = sxm.exec(text)
    if (!m) problems.push('The startxref value is unreadable')
    else {
      xref = checkXref(buf, text, Number(m[1]) + Math.max(0, headerAt))
      if (xref.error) problems.push(xref.error)
      else {
        const root = refKey(xref.trailers[0] ?? '', 'Root')
        if (!root) problems.push('The trailer does not name the document catalog (/Root)')
      }
    }
  } else if (eofAt !== -1) problems.push('The startxref pointer is missing')
  const needsRebuild = headerAt !== 0 || eofAt === -1 || !xref || !!xref.error || !refKey(xref.trailers[0] ?? '', 'Root')
  return { text, headerAt, eofAt, trailing, xref, needsRebuild, problems }
}

export function analyze(buf: Buffer): Analysis {
  const d = diagnose(buf)
  if (!d.problems.length) return { ok: true, problems: [], repairable: false }
  if (!d.needsRebuild) return { ok: false, problems: d.problems, repairable: true }
  const idx = buildIndex(buf, d.text)
  const problems = [...d.problems, ...idx.notes]
  if (idx.incomplete.length) problems.push(`${idx.incomplete.length} object(s) are cut off or incomplete and cannot be kept`)
  if (!idx.table.size) problems.push('No PDF objects were found')
  else if (idx.root === null) problems.push('The document catalog (/Root) was not found, so the page tree cannot be located')
  return { ok: false, problems, repairable: idx.table.size > 0 && idx.root !== null }
}

const pad = (n: number, w: number) => String(n).padStart(w, '0')

export function repair(buf: Buffer): RepairResult {
  const d = diagnose(buf)
  const actions: string[] = []
  if (!d.problems.length) throw new Error('Nothing to repair: the PDF has no problems DriveKit can detect')
  if (!d.needsRebuild) {
    // The table is fine: only the bytes after the last %%EOF have to go.
    actions.push(`Removed ${d.trailing} bytes of extra data after the end-of-file marker`)
    return { data: Buffer.concat([buf.subarray(0, d.eofAt + 5), Buffer.from('\n')]), actions }
  }

  // Body: from the header to the end of the last complete object; old tables and junk after it go.
  const first = scanObjects(d.text)
  if (!first.objects.length) throw new Error('Cannot repair: no PDF objects were found')
  const lastEnd = Math.max(...first.objects.map((o) => o.end))
  const start = d.headerAt >= 0 && d.headerAt <= 1024 ? d.headerAt : 0
  const prefix = d.headerAt === -1 || d.headerAt > 1024 ? Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n', 'latin1') : Buffer.alloc(0)
  if (prefix.length) actions.push('Added a %PDF header')
  if (start > 0) actions.push(`Removed ${start} bytes of junk before the %PDF header`)
  const body = Buffer.concat([prefix, buf.subarray(start, lastEnd), Buffer.from('\n')])
  const text = body.toString('latin1')
  const idx = buildIndex(body, text)
  if (idx.root === null) throw new Error('Cannot repair: the document catalog (/Root) was not found')
  // Old trailers lie after the last object and were cut from the body: read them from the original.
  const found: [number, string][] = first.objects.filter((o) => isType(o.dict, 'XRef')).map((o) => [o.offset, o.dict])
  for (let i = d.text.indexOf('trailer'); i !== -1; i = d.text.indexOf('trailer', i + 7)) found.push([i, d.text.slice(i, i + 4096)])
  const trailers = found.sort((a, b) => a[0] - b[0]).map((f) => f[1])
  for (const n of idx.notes) actions.push(`Warning: ${n}`)
  // Cut-off objects lie after the last complete one, so they are only seen in the original scan.
  const lost = first.incomplete
  if (lost.length) actions.push(`Left out ${lost.length} cut-off object(s): ${lost.slice(0, 10).join(', ')}${lost.length > 10 ? ', …' : ''}`)
  if (buf.length - lastEnd > 0) actions.push('Replaced everything after the last object (old cross-reference tables, trailer, garbage) with a fresh table')

  // Keep encryption and document ID from the newest trailer that has them.
  const newest = (f: (dict: string) => string | null) => {
    for (const t of trailers.slice().reverse()) {
      const v = f(t)
      if (v) return v
    }
    return null
  }
  const info = newest((t) => refKey(t, 'Info'))
  const encrypt = newest((t) => refKey(t, 'Encrypt'))
  const id = newest(idKey)
  const has = (ref: string | null) => ref !== null && idx.table.has(Number(ref.split(' ')[0]))
  const extra = `/Root ${idx.root} 0 R${has(info) ? ` /Info ${info}` : ''}${has(encrypt) ? ` /Encrypt ${encrypt}` : ''}${id ? ` /ID ${id}` : ''}`
  const maxNum = Math.max(...idx.table.keys())
  const packed = [...idx.table.values()].some((l) => l.kind === 'packed')
  const xrefAt = body.length
  let tail: string
  if (!packed) {
    const size = maxNum + 1
    let rows = '0000000000 65535 f\r\n'
    for (let n = 1; n < size; n++) {
      const l = idx.table.get(n)
      rows += l ? `${pad(l.offset, 10)} ${pad(l.gen, 5)} n\r\n` : '0000000000 00000 f\r\n'
    }
    tail = `xref\n0 ${size}\n${rows}trailer\n<< /Size ${size} ${extra} >>\nstartxref\n${xrefAt}\n%%EOF\n`
    actions.push(`Rebuilt the cross-reference table for ${idx.table.size} objects`)
  } else {
    const self = maxNum + 1
    const size = self + 1
    const rows = Buffer.alloc(size * 7)
    for (let n = 0; n < size; n++) {
      const l = idx.table.get(n)
      const at = n * 7
      if (n === self) {
        rows[at] = 1
        rows.writeUInt32BE(xrefAt, at + 1)
      } else if (!l) rows.writeUInt16BE(n === 0 ? 0xffff : 0, at + 5)
      else if (l.kind === 'direct') {
        rows[at] = 1
        rows.writeUInt32BE(l.offset, at + 1)
        rows.writeUInt16BE(l.gen, at + 5)
      } else {
        rows[at] = 2
        rows.writeUInt32BE(l.stream, at + 1)
        rows.writeUInt16BE(l.index, at + 5)
      }
    }
    const head = `${self} 0 obj\n<< /Type /XRef /Size ${size} /W [1 4 2] ${extra} /Length ${rows.length} >>\nstream\n`
    tail = head + rows.toString('latin1') + `\nendstream\nendobj\nstartxref\n${xrefAt}\n%%EOF\n`
    actions.push(`Rebuilt the cross-reference stream for ${idx.table.size} objects (including objects inside object streams)`)
  }
  if (d.eofAt === -1) actions.push('Added the missing end-of-file marker (%%EOF)')
  return { data: Buffer.concat([body, Buffer.from(tail, 'latin1')]), actions }
}
