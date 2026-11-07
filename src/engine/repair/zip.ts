// ZIP repair (also DOCX, XLSX, PPTX, ODT, EPUB, which are ZIP archives).
//
// Every entry in a ZIP has a local header right before its data; the central directory at the
// end only repeats that information. A damaged or missing central directory can therefore be
// rebuilt by walking the local headers. Each entry is checked (inflate + CRC-32) and entries that
// fail are left out of the new archive and reported.

import { crc32, inflateRawSync } from 'node:zlib'
import type { Analysis, RepairResult } from './types'

const LFH = Buffer.from('PK\x03\x04', 'latin1')
const CDH = Buffer.from('PK\x01\x02', 'latin1')
const EOCD = Buffer.from('PK\x05\x06', 'latin1')
const DESC = Buffer.from('PK\x07\x08', 'latin1')
const PK = Buffer.from('PK', 'latin1')
const U32 = 0xffffffff
/** Entries that inflate to more than this are kept unchecked rather than inflated. */
const MAX_ENTRY_CHECK = 512 * 1024 * 1024
/** Total bytes inflated while checking one archive. */
const MAX_TOTAL_INFLATE = 4 * 1024 * 1024 * 1024

/** Work limits for one scan, so a hostile archive cannot keep DriveKit busy for minutes. */
interface Budget {
  /** Bytes left to search for data descriptors. */
  search: number
  /** Bytes left to inflate. */
  inflate: number
}

const sigAt = (buf: Buffer, q: number, sig: Buffer) => q + 4 <= buf.length && buf.compare(sig, 0, 4, q, q + 4) === 0

/** True when a local header at `q` is at least readable (has a name and fits in the file). */
function plausibleLocal(buf: Buffer, q: number): boolean {
  if (q + 30 > buf.length) return false
  const nameLen = buf.readUInt16LE(q + 26)
  return nameLen > 0 && q + 30 + nameLen + buf.readUInt16LE(q + 28) <= buf.length
}

/** Offset of the first plausible local header or central directory header at or after `from`, or the file length. */
function nextHeaderAt(buf: Buffer, from: number): number {
  for (let q = buf.indexOf(PK, from); q !== -1; q = buf.indexOf(PK, q + 1)) {
    if (sigAt(buf, q, CDH) || (sigAt(buf, q, LFH) && plausibleLocal(buf, q))) return q
  }
  return buf.length
}

export interface ZipEntry {
  offset: number
  name: string
  nameRaw: Buffer
  version: number
  flags: number
  method: number
  time: number
  date: number
  crc: number
  csize: number
  usize: number
  data: Buffer
  /** Offset just past this entry's data (and data descriptor, if any). */
  end: number
  /** null = verified; otherwise why the entry can't be used. */
  error: string | null
  /** Set when the entry is kept but could not be checked (encrypted or unknown compression). */
  unverified: string | null
  /** True when the entry's data was located (from its sizes) and checked, even if the check failed. */
  dataRead: boolean
}

/**
 * Finds the data descriptor that ends an entry whose sizes were not known when it was written.
 * The search stops at the next header: a descriptor always comes before the next entry, and
 * searching further made every entry without one scan to the end of the file.
 */
function findDescriptor(buf: Buffer, dataStart: number, budget: Budget): { crc: number; csize: number; usize: number; end: number } | null {
  const bound = nextHeaderAt(buf, dataStart)
  budget.search -= bound - dataStart
  if (budget.search < 0) throw new Error('The archive is too damaged to scan within DriveKit\'s work limit')
  for (let q = buf.indexOf(PK, dataStart); q !== -1 && q <= bound; q = buf.indexOf(PK, q + 1)) {
    // Descriptor with its optional signature: PK 07 08 crc csize usize.
    if (buf.subarray(q, q + 4).equals(DESC) && q + 16 <= buf.length && buf.readUInt32LE(q + 8) === q - dataStart) {
      return { crc: buf.readUInt32LE(q + 4), csize: q - dataStart, usize: buf.readUInt32LE(q + 12), end: q + 16 }
    }
    // Descriptor without signature, directly followed by the next local header or the central directory.
    const sig = buf.subarray(q, q + 4)
    if ((sig.equals(LFH) || sig.equals(CDH)) && q - 12 >= dataStart && buf.readUInt32LE(q - 8) === q - 12 - dataStart) {
      return { crc: buf.readUInt32LE(q - 12), csize: q - 12 - dataStart, usize: buf.readUInt32LE(q - 4), end: q }
    }
  }
  return null
}

/** Reads the ZIP64 extra field (id 1) for sizes that don't fit in 32 bits. */
function zip64Sizes(extra: Buffer, usize: number, csize: number): { usize: number; csize: number } {
  for (let i = 0; i + 4 <= extra.length; ) {
    const id = extra.readUInt16LE(i)
    const len = extra.readUInt16LE(i + 2)
    if (id === 1) {
      let p = i + 4
      const read = () => {
        if (p + 8 > i + 4 + len) throw new Error('ZIP64 extra field is too short')
        const v = Number(extra.readBigUInt64LE(p))
        p += 8
        return v
      }
      return { usize: usize === U32 ? read() : usize, csize: csize === U32 ? read() : csize }
    }
    i += 4 + len
  }
  throw new Error('Sizes are marked as ZIP64 but the ZIP64 field is missing')
}

function verify(e: ZipEntry, budget: Budget): void {
  if (e.flags & 1) {
    e.unverified = 'encrypted'
    return
  }
  if (e.method === 0) {
    if (e.data.length !== e.usize) e.error = 'stored size does not match'
    else if (crc32(e.data) !== e.crc) e.error = 'checksum (CRC) does not match'
    return
  }
  if (e.method !== 8) {
    e.unverified = `compression method ${e.method} cannot be checked`
    return
  }
  if (e.usize > MAX_ENTRY_CHECK) {
    e.unverified = 'too large to check (over 512 MB)'
    return
  }
  if (e.usize > budget.inflate) {
    e.unverified = "not checked: DriveKit's limit for checking one archive was reached"
    return
  }
  budget.inflate -= e.usize
  let out: Buffer
  try {
    // One byte over the declared size is enough to tell that the size is wrong; a "zip bomb" stops there.
    out = inflateRawSync(e.data, { maxOutputLength: e.usize + 1 })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') e.error = `data decompresses to more than its declared ${e.usize} bytes (too large or corrupt)`
    else e.error = `data does not decompress (${(err as Error).message})`
    return
  }
  if (out.length !== e.usize) e.error = `decompressed size ${out.length} does not match ${e.usize}`
  else if (crc32(out) !== e.crc) e.error = 'checksum (CRC) does not match'
}

/** Reads the local entry at `p`; returns null when the header itself is unreadable. */
function readEntry(buf: Buffer, p: number, budget: Budget): ZipEntry | null {
  if (p + 30 > buf.length) return null
  const flags = buf.readUInt16LE(p + 6)
  const nameLen = buf.readUInt16LE(p + 26)
  const extraLen = buf.readUInt16LE(p + 28)
  const dataStart = p + 30 + nameLen + extraLen
  if (nameLen === 0) return null
  const nameRaw = buf.subarray(p + 30, Math.min(buf.length, p + 30 + nameLen))
  const e: ZipEntry = {
    offset: p,
    name: nameRaw.toString(flags & 0x800 ? 'utf8' : 'latin1'),
    nameRaw,
    version: buf.readUInt16LE(p + 4),
    flags,
    method: buf.readUInt16LE(p + 8),
    time: buf.readUInt16LE(p + 10),
    date: buf.readUInt16LE(p + 12),
    crc: buf.readUInt32LE(p + 14),
    csize: buf.readUInt32LE(p + 18),
    usize: buf.readUInt32LE(p + 22),
    data: Buffer.alloc(0),
    end: dataStart,
    error: null,
    unverified: null,
    dataRead: false
  }
  if (dataStart > buf.length) {
    e.error = 'its header is cut off'
    return e
  }
  if (flags & 8) {
    const d = findDescriptor(buf, dataStart, budget)
    if (!d) {
      e.error = 'end of its data not found (file cut off?)'
      return e
    }
    Object.assign(e, { crc: d.crc, csize: d.csize, usize: d.usize, end: d.end })
  } else {
    if (e.csize === U32 || e.usize === U32) {
      try {
        Object.assign(e, zip64Sizes(buf.subarray(p + 30 + nameLen, dataStart), e.usize, e.csize))
      } catch (err) {
        e.error = (err as Error).message
        return e
      }
    }
    e.end = dataStart + e.csize
    if (e.end > buf.length) {
      e.error = 'data is cut off'
      return e
    }
  }
  e.data = buf.subarray(dataStart, dataStart + e.csize)
  e.dataRead = true
  verify(e, budget)
  return e
}

/** True when `q` is the end of the file or the start of the next header (so an entry ending at `q` has a believable size). */
function boundaryAt(buf: Buffer, q: number): boolean {
  return q === buf.length || sigAt(buf, q, LFH) || sigAt(buf, q, CDH) || sigAt(buf, q, EOCD)
}

/** Walks all local headers in file order. */
export function scanEntries(buf: Buffer): ZipEntry[] {
  const budget: Budget = { search: 4 * buf.length + 1024 * 1024, inflate: MAX_TOTAL_INFLATE }
  const out: ZipEntry[] = []
  let p = buf.indexOf(LFH)
  while (p !== -1) {
    const e = readEntry(buf, p, budget)
    if (e) out.push(e)
    // A verified entry's extent is trusted. So is a damaged entry's when its declared size ends exactly at the
    // next header: then its data is skipped, so a ZIP stored inside it is not mistaken for entries of this archive.
    // Otherwise look for the next header right after this one.
    const next = e && (!e.error || (e.dataRead && boundaryAt(buf, e.end))) ? e.end : p + 4
    p = buf.indexOf(LFH, next)
  }
  return out
}

interface CentralCheck {
  problems: string[]
  entries: number
}

function checkCentral(buf: Buffer): CentralCheck {
  const problems: string[] = []
  const from = Math.max(0, buf.length - 22 - 0xffff)
  const eocd = buf.lastIndexOf(EOCD)
  if (eocd < from || eocd + 22 > buf.length) return { problems: ['The central directory (the archive index) is missing'], entries: 0 }
  const total = buf.readUInt16LE(eocd + 10)
  const cdSize = buf.readUInt32LE(eocd + 12)
  const cdOff = buf.readUInt32LE(eocd + 16)
  const commentLen = buf.readUInt16LE(eocd + 20)
  if (eocd + 22 + commentLen < buf.length) problems.push(`${buf.length - eocd - 22 - commentLen} bytes of extra data after the end of the archive`)
  if (eocd + 22 + commentLen > buf.length) problems.push('The archive comment is cut off')
  if (total === 0xffff || cdOff === U32) return { problems, entries: -1 }
  if (cdOff + cdSize > eocd) {
    problems.push('The central directory position is wrong')
    return { problems, entries: 0 }
  }
  let p = cdOff
  let n = 0
  for (; n < total; n++) {
    if (p + 46 > buf.length || !buf.subarray(p, p + 4).equals(CDH)) {
      problems.push(`The central directory is damaged at entry ${n + 1} of ${total}`)
      break
    }
    const lfh = buf.readUInt32LE(p + 42)
    if (lfh !== U32 && !buf.subarray(lfh, lfh + 4).equals(LFH)) {
      problems.push(`Central directory entry ${n + 1} points to a missing file entry`)
      break
    }
    p += 46 + buf.readUInt16LE(p + 28) + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32)
  }
  return { problems, entries: n }
}

/** Names the ZIP-based format for display: docx, xlsx, pptx, odt, epub or zip. */
export function zipFlavor(buf: Buffer): string {
  const head = buf.subarray(0, Math.min(buf.length, 4096)).toString('latin1')
  if (head.includes('mimetypeapplication/epub+zip')) return 'epub'
  if (head.includes('mimetypeapplication/vnd.oasis.opendocument.text')) return 'odt'
  const names = scanNamesQuick(buf)
  if (names.some((n) => n.startsWith('word/'))) return 'docx'
  if (names.some((n) => n.startsWith('xl/'))) return 'xlsx'
  if (names.some((n) => n.startsWith('ppt/'))) return 'pptx'
  return 'zip'
}

/** Names of the first local headers, without checking any data (cheap, for type detection). */
function scanNamesQuick(buf: Buffer): string[] {
  const names: string[] = []
  for (let p = buf.indexOf(LFH); p !== -1 && names.length < 50; p = buf.indexOf(LFH, p + 4)) {
    if (p + 30 > buf.length) break
    const len = buf.readUInt16LE(p + 26)
    names.push(buf.toString('latin1', p + 30, Math.min(buf.length, p + 30 + len)))
  }
  return names
}

export function analyze(buf: Buffer): Analysis {
  const entries = scanEntries(buf)
  const central = checkCentral(buf)
  const problems = [...central.problems]
  const bad = entries.filter((e) => e.error)
  const good = entries.length - bad.length
  for (const e of bad.slice(0, 20)) problems.push(`"${e.name}": ${e.error}`)
  if (bad.length > 20) problems.push(`…and ${bad.length - 20} more damaged entries`)
  if (!entries.length) problems.push('No file entries were found')
  if (central.entries >= 0 && !central.problems.length && central.entries !== entries.length)
    problems.push(`The central directory lists ${central.entries} entries but ${entries.length} were found in the file`)
  return { ok: problems.length === 0, problems, repairable: problems.length > 0 && good > 0 }
}

export function repair(buf: Buffer): RepairResult {
  const entries = scanEntries(buf)
  const keep = entries.filter((e) => !e.error)
  if (!keep.length) throw new Error('Cannot repair: no readable file entries were found in the archive')
  const actions: string[] = []
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const e of keep) {
    if (e.csize > U32 - 1 || e.usize > U32 - 1 || offset > U32 - 1) throw new Error('Cannot repair: the archive needs ZIP64 (over 4 GB), which is not supported')
    // Encrypted entries keep their descriptor flag: the password check byte depends on it.
    const flags = e.flags & 1 ? e.flags : e.flags & ~8
    const lh = Buffer.alloc(30)
    LFH.copy(lh, 0)
    lh.writeUInt16LE(e.version, 4)
    lh.writeUInt16LE(flags, 6)
    lh.writeUInt16LE(e.method, 8)
    lh.writeUInt16LE(e.time, 10)
    lh.writeUInt16LE(e.date, 12)
    lh.writeUInt32LE(e.crc, 14)
    lh.writeUInt32LE(e.csize, 18)
    lh.writeUInt32LE(e.usize, 22)
    lh.writeUInt16LE(e.nameRaw.length, 26)
    lh.writeUInt16LE(0, 28)
    const parts = [lh, e.nameRaw, e.data]
    if (flags & 8) {
      const d = Buffer.alloc(16)
      DESC.copy(d, 0)
      d.writeUInt32LE(e.crc, 4)
      d.writeUInt32LE(e.csize, 8)
      d.writeUInt32LE(e.usize, 12)
      parts.push(d)
    }
    const ch = Buffer.alloc(46)
    CDH.copy(ch, 0)
    ch.writeUInt16LE(Math.max(20, e.version & 0xff), 4)
    ch.writeUInt16LE(e.version, 6)
    ch.writeUInt16LE(flags, 8)
    ch.writeUInt16LE(e.method, 10)
    ch.writeUInt16LE(e.time, 12)
    ch.writeUInt16LE(e.date, 14)
    ch.writeUInt32LE(e.crc, 16)
    ch.writeUInt32LE(e.csize, 20)
    ch.writeUInt32LE(e.usize, 24)
    ch.writeUInt16LE(e.nameRaw.length, 28)
    ch.writeUInt32LE(offset, 42)
    centrals.push(ch, e.nameRaw)
    for (const b of parts) {
      locals.push(b)
      offset += b.length
    }
    if (e.unverified) actions.push(`Kept "${e.name}" without checking it (${e.unverified})`)
  }
  if (keep.length > 0xfffe) throw new Error('Cannot repair: more than 65534 entries needs ZIP64, which is not supported')
  const cd = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  EOCD.copy(end, 0)
  end.writeUInt16LE(keep.length, 8)
  end.writeUInt16LE(keep.length, 10)
  end.writeUInt32LE(cd.length, 12)
  end.writeUInt32LE(offset, 16)
  const dropped = entries.filter((e) => e.error)
  actions.unshift(`Rebuilt the archive index from ${keep.length} intact entr${keep.length === 1 ? 'y' : 'ies'}`)
  for (const e of dropped) actions.push(`Dropped "${e.name}": ${e.error}`)
  if (dropped.some((e) => e.name === '[Content_Types].xml')) actions.push('Warning: [Content_Types].xml was lost, so Office will probably still refuse to open this file')
  return { data: Buffer.concat([...locals, cd, end]), actions }
}
