/**
 * NTFS on-disk structures, read only: the boot sector, the update-sequence fixups of a file
 * record, the attributes the space viewer needs (names, the size of the unnamed data stream,
 * the reparse tag) and the run list that says where the $MFT itself is on the disk.
 *
 * Nothing here touches a disk: every function takes a Buffer, so all of it is tested against
 * records built in memory (tests/mft-ntfs.test.ts). Anything that does not look right (a bad
 * signature, a fixup that does not match, an attribute that runs past its record) makes the
 * function return null or throw; a scan never trusts a number it has not bounds-checked.
 *
 * Layout references: the "NTFS Documentation" of the Linux-NTFS project (boot sector, MFT
 * record header, attribute headers, $FILE_NAME, run lists).
 */

export const RECORD_SIGNATURE = 0x454c4946 // "FILE"
/** The update sequence protects each 512-byte stride of a record, whatever the sector size is. */
const FIXUP_STRIDE = 512

export const ATTR_STANDARD_INFORMATION = 0x10
export const ATTR_ATTRIBUTE_LIST = 0x20
export const ATTR_FILE_NAME = 0x30
export const ATTR_DATA = 0x80
export const ATTR_REPARSE_POINT = 0xc0
const ATTR_END = 0xffffffff

/** FILE_NAME namespaces. DOS (2) is the 8.3 alias of another name and is never reported. */
export const NS_POSIX = 0
export const NS_WIN32 = 1
export const NS_DOS = 2
export const NS_WIN32_DOS = 3

export const FLAG_IN_USE = 0x01
export const FLAG_DIRECTORY = 0x02

/** The two reparse tags a directory walk calls a link (and does not follow): symbolic links and junctions. */
export const REPARSE_SYMLINK = 0xa000000c
export const REPARSE_MOUNT_POINT = 0xa0000003

/** The record number of the volume's root folder. */
export const ROOT_RECORD = 5

export class NtfsFormatError extends Error {
  override name = 'NtfsFormatError'
}

export interface BootInfo {
  bytesPerSector: number
  bytesPerCluster: number
  /** Cluster where the $MFT starts. */
  mftLcn: number
  /** Bytes in one file record (usually 1024). */
  recordSize: number
  /** Size of the volume in bytes. */
  volumeBytes: number
}

const isPow2 = (n: number): boolean => n > 0 && (n & (n - 1)) === 0

/** Reads the boot sector. Throws NtfsFormatError when this is not NTFS or the numbers are not plausible. */
export function parseBoot(sector: Buffer): BootInfo {
  if (sector.length < 0x48) throw new NtfsFormatError('The boot sector is too short.')
  if (sector.toString('ascii', 3, 11) !== 'NTFS    ') throw new NtfsFormatError('This volume is not NTFS.')
  const bytesPerSector = sector.readUInt16LE(0x0b)
  if (!isPow2(bytesPerSector) || bytesPerSector < 512 || bytesPerSector > 4096) throw new NtfsFormatError(`Unexpected sector size ${bytesPerSector}.`)
  const spc = sector.readUInt8(0x0d)
  // Values above 0x80 mean 2^(256 - n) bytes per cluster (clusters larger than 64 KiB).
  const bytesPerCluster = spc > 0x80 ? 2 ** (256 - spc) : spc * bytesPerSector
  if (!isPow2(bytesPerCluster) || bytesPerCluster < bytesPerSector || bytesPerCluster > 2 ** 26) throw new NtfsFormatError(`Unexpected cluster size ${bytesPerCluster}.`)
  const totalSectors = readU64(sector, 0x28)
  const mftLcn = readU64(sector, 0x30)
  const cpr = sector.readInt8(0x40)
  const recordSize = cpr > 0 ? cpr * bytesPerCluster : 2 ** -cpr
  if (!isPow2(recordSize) || recordSize < 512 || recordSize > 65536) throw new NtfsFormatError(`Unexpected file record size ${recordSize}.`)
  const volumeBytes = totalSectors * bytesPerSector
  if (mftLcn <= 0 || mftLcn * bytesPerCluster >= volumeBytes) throw new NtfsFormatError('The $MFT is not inside the volume.')
  return { bytesPerSector, bytesPerCluster, mftLcn, recordSize, volumeBytes }
}

/** An unsigned 64-bit little-endian value as a number (exact below 2^53, which no disk reaches). */
export function readU64(buf: Buffer, off: number): number {
  return buf.readUInt32LE(off) + buf.readUInt32LE(off + 4) * 4294967296
}

/**
 * Undoes the update-sequence protection of the record at `off` IN PLACE: the last two bytes of
 * each 512-byte stride were replaced by the sequence number, and the real bytes are kept in the
 * update sequence array. Returns false when a stride does not carry the number (a record that
 * was being written, or garbage): such a record is skipped.
 */
export function applyFixups(buf: Buffer, off: number, recordSize: number): boolean {
  if (off + recordSize > buf.length) return false
  const usaOff = buf.readUInt16LE(off + 4)
  const usaCount = buf.readUInt16LE(off + 6)
  if (usaCount < 2 || usaOff < 0x2a || usaOff + usaCount * 2 > recordSize || usaCount - 1 !== recordSize / FIXUP_STRIDE) return false
  const usn = buf.readUInt16LE(off + usaOff)
  for (let i = 1; i < usaCount; i++) {
    const end = off + i * FIXUP_STRIDE - 2
    if (buf.readUInt16LE(end) !== usn) return false
    buf.writeUInt16LE(buf.readUInt16LE(off + usaOff + i * 2), end)
  }
  return true
}

export interface FileNameEntry {
  /** Record number of the folder this name is in. */
  parent: number
  name: string
  namespace: number
}

export interface ParsedRecord {
  inUse: boolean
  isDirectory: boolean
  /** 0 for a base record; otherwise the record number of the base record this one extends. */
  base: number
  /** Every name except the DOS 8.3 alias (a hard-linked file has several). */
  names: FileNameEntry[]
  /** Size of the unnamed data stream when this record holds its first extent; null when it holds none. */
  dataSize: number | null
  hasAttributeList: boolean
  /** The tag of the reparse point, or null. */
  reparseTag: number | null
}

/**
 * Reads one file record (fixups already applied). Returns null when it is not a record at all
 * (wrong signature, impossible header); a record that is merely not in use is returned with
 * inUse false, and the caller skips it.
 */
export function parseRecord(buf: Buffer, off: number, recordSize: number): ParsedRecord | null {
  if (off + recordSize > buf.length || buf.readUInt32LE(off) !== RECORD_SIGNATURE) return null
  const firstAttr = buf.readUInt16LE(off + 0x14)
  const flags = buf.readUInt16LE(off + 0x16)
  const used = buf.readUInt32LE(off + 0x18)
  if (firstAttr < 0x30 || firstAttr >= recordSize || used > recordSize || firstAttr >= used) return null
  const out: ParsedRecord = {
    inUse: (flags & FLAG_IN_USE) !== 0,
    isDirectory: (flags & FLAG_DIRECTORY) !== 0,
    base: buf.readUInt32LE(off + 0x20) + (buf.readUInt16LE(off + 0x24) * 4294967296),
    names: [],
    dataSize: null,
    hasAttributeList: false,
    reparseTag: null
  }
  forEachAttribute(buf, off, used, (a) => {
    switch (a.type) {
      case ATTR_FILE_NAME: {
        if (a.nonResident) return
        const v = a.valueOff
        if (a.valueLen < 0x42 || v + a.valueLen > off + recordSize) return
        const nameLen = buf.readUInt8(v + 0x40)
        const namespace = buf.readUInt8(v + 0x41)
        if (namespace === NS_DOS || 0x42 + nameLen * 2 > a.valueLen) return
        out.names.push({ parent: buf.readUInt32LE(v) + buf.readUInt16LE(v + 4) * 4294967296, name: buf.toString('utf16le', v + 0x42, v + 0x42 + nameLen * 2), namespace })
        return
      }
      case ATTR_DATA: {
        if (a.nameLen !== 0) return // a named stream (an alternate data stream) is not the file's size
        if (a.nonResident) {
          if (a.startVcn === 0) out.dataSize = a.realSize
        } else out.dataSize = a.valueLen
        return
      }
      case ATTR_ATTRIBUTE_LIST:
        out.hasAttributeList = true
        return
      case ATTR_REPARSE_POINT:
        if (!a.nonResident && a.valueLen >= 4) out.reparseTag = buf.readUInt32LE(a.valueOff)
        return
      default:
    }
  })
  return out
}

interface AttrView {
  type: number
  nonResident: boolean
  nameLen: number
  /** Resident attributes: where the value is and how long. */
  valueOff: number
  valueLen: number
  /** Non-resident attributes. */
  startVcn: number
  realSize: number
  runListOff: number
  /** Start and end of this attribute (absolute). */
  start: number
  end: number
}

/** Calls `fn` for each attribute of the record at `off` whose header is in bounds; stops at the end marker or at the first attribute that is not. */
function forEachAttribute(buf: Buffer, off: number, used: number, fn: (a: AttrView) => void): void {
  let p = off + buf.readUInt16LE(off + 0x14)
  const limit = off + used
  while (p + 16 <= limit) {
    const type = buf.readUInt32LE(p)
    if (type === ATTR_END) return
    const len = buf.readUInt32LE(p + 4)
    if (len < 16 || len % 8 !== 0 || p + len > limit) return
    const nonResident = buf.readUInt8(p + 8) !== 0
    const nameLen = buf.readUInt8(p + 9)
    const view: AttrView = { type, nonResident, nameLen, valueOff: 0, valueLen: 0, startVcn: 0, realSize: 0, runListOff: 0, start: p, end: p + len }
    if (nonResident) {
      if (len >= 0x40) {
        view.startVcn = readU64(buf, p + 0x10)
        view.runListOff = p + buf.readUInt16LE(p + 0x20)
        view.realSize = readU64(buf, p + 0x30)
      }
    } else if (len >= 0x18) {
      view.valueLen = buf.readUInt32LE(p + 0x10)
      view.valueOff = p + buf.readUInt16LE(p + 0x14)
      if (view.valueOff + view.valueLen > p + len) {
        p += len
        continue
      }
    }
    fn(view)
    p += len
  }
}

export interface Run {
  /** First cluster, or null for a sparse run (reads as zeros, occupies no disk). */
  lcn: number | null
  clusters: number
}

/** Decodes a run list starting at `start` and ending no later than `end`. */
export function parseRuns(buf: Buffer, start: number, end: number): Run[] {
  const runs: Run[] = []
  let p = start
  let lcn = 0
  while (p < end) {
    const header = buf.readUInt8(p)
    if (header === 0) break
    const lenBytes = header & 0x0f
    const offBytes = header >> 4
    if (lenBytes === 0 || lenBytes > 8 || offBytes > 8 || p + 1 + lenBytes + offBytes > end) throw new NtfsFormatError('A run list is damaged.')
    const clusters = readUnsigned(buf, p + 1, lenBytes)
    if (offBytes === 0) runs.push({ lcn: null, clusters })
    else {
      lcn += readSigned(buf, p + 1 + lenBytes, offBytes)
      if (lcn < 0) throw new NtfsFormatError('A run list points before the start of the disk.')
      runs.push({ lcn, clusters })
    }
    p += 1 + lenBytes + offBytes
  }
  return runs
}

function readUnsigned(buf: Buffer, off: number, n: number): number {
  let v = 0
  for (let i = n - 1; i >= 0; i--) v = v * 256 + buf.readUInt8(off + i)
  return v
}

function readSigned(buf: Buffer, off: number, n: number): number {
  const u = readUnsigned(buf, off, n)
  return buf.readUInt8(off + n - 1) & 0x80 ? u - 2 ** (8 * n) : u
}

export interface MftExtent {
  runs: Run[]
  /** The size of the $MFT's data in bytes (the number of records is this over the record size). */
  realSize: number
  /** Extension records (and the VCN each continues from) that hold more of the $DATA run list, from an attribute list that was inside record 0. */
  continuedIn: { record: number; startVcn: number }[]
  /**
   * A badly fragmented $MFT keeps its attribute list outside record 0, in clusters of its own (common on a drive that has been used for
   * years). Where they are and how long the list is; the caller reads those bytes and passes them to `continuations`. null otherwise.
   */
  attributeList: { runs: Run[]; size: number } | null
}

/**
 * The extension records that continue the unnamed $DATA, in VCN order, from the bytes of an attribute list. Entries are: type u32,
 * length u16, name length u8, name offset u8, starting VCN u64, record u64 (low 48 bits), id u16.
 */
export function continuations(list: Buffer, start = 0, length = list.length - start): { record: number; startVcn: number }[] {
  const out: { record: number; startVcn: number }[] = []
  let q = start
  const stop = start + length
  while (q + 0x1a <= stop) {
    const len = list.readUInt16LE(q + 4)
    if (len < 0x1a) break
    const type = list.readUInt32LE(q)
    const nameLen = list.readUInt8(q + 6)
    const startVcn = readU64(list, q + 8)
    const record = list.readUInt32LE(q + 0x10) + list.readUInt16LE(q + 0x14) * 4294967296
    if (type === ATTR_DATA && nameLen === 0 && startVcn > 0) out.push({ record, startVcn })
    q += len
  }
  return out.sort((x, y) => x.startVcn - y.startVcn)
}

/**
 * Where the $MFT's unnamed $DATA lives, from record 0 (fixups applied). A fragmented $MFT keeps the rest of its run list in extension
 * records named by its $ATTRIBUTE_LIST: inside record 0 (`continuedIn`), or, when it is long, on the disk (`attributeList`).
 */
export function mftExtent(buf: Buffer, off: number): MftExtent {
  if (buf.readUInt32LE(off) !== RECORD_SIGNATURE) throw new NtfsFormatError('The $MFT record is not a file record.')
  const used = buf.readUInt32LE(off + 0x18)
  let runs: Run[] | null = null
  let realSize = 0
  let continuedIn: { record: number; startVcn: number }[] = []
  let attributeList: { runs: Run[]; size: number } | null = null
  forEachAttribute(buf, off, used, (a) => {
    if (a.type === ATTR_DATA && a.nameLen === 0 && a.nonResident && a.startVcn === 0) {
      runs = parseRuns(buf, a.runListOff, a.end)
      realSize = a.realSize
    } else if (a.type === ATTR_ATTRIBUTE_LIST) {
      if (a.nonResident) attributeList = { runs: parseRuns(buf, a.runListOff, a.end), size: a.realSize }
      else continuedIn = continuations(buf, a.valueOff, a.valueLen)
    }
  })
  if (!runs) throw new NtfsFormatError('The $MFT record has no data stream.')
  return { runs, realSize, continuedIn, attributeList }
}

/**
 * The run list of the unnamed $DATA extent that starts at `startVcn`, in an extension record of the $MFT (fixups applied). One
 * extension record may hold several extents, so the one asked for is picked by its starting VCN.
 */
export function moreRuns(buf: Buffer, off: number, startVcn: number): Run[] {
  if (buf.readUInt32LE(off) !== RECORD_SIGNATURE) throw new NtfsFormatError('An $MFT extension record is not a file record.')
  const used = buf.readUInt32LE(off + 0x18)
  let runs: Run[] | null = null
  forEachAttribute(buf, off, used, (a) => {
    if (a.type === ATTR_DATA && a.nameLen === 0 && a.nonResident && a.startVcn === startVcn) runs = parseRuns(buf, a.runListOff, a.end)
  })
  if (!runs) throw new NtfsFormatError('An $MFT extension record has no run list.')
  return runs
}

export interface RecordFacts {
  inUse: boolean
  isDirectory: boolean
  /** The raw flags word of the record header. */
  flags: number
  /** The record's own sequence number (how many times the slot was reused). */
  sequence: number
  /** Base record number (0 for a base record) and the sequence number carried in the reference. */
  base: number
  baseSequence: number
  firstAttr: number
  used: number
  attributes: { type: number; nonResident: boolean; name: string; length: number; startVcn: number }[]
  /** Every $FILE_NAME, DOS ones included, with the sequence number of the parent reference. */
  names: { parent: number; parentSequence: number; name: string; namespace: number }[]
  reparseTag: number | null
  /** $DATA of the unnamed stream held in this record: its size, or null when this record holds none. */
  dataSize: number | null
  hasAttributeList: boolean
}

/**
 * Everything the scanner looks at in one record (fixups applied), unfiltered, for diagnosing why a file is or is not counted.
 * Unlike parseRecord it keeps the DOS names and the sequence numbers, and it lists every attribute. Returns null when the
 * signature or header is not a file record.
 */
export function describeRecord(buf: Buffer, off: number, recordSize: number): RecordFacts | null {
  if (off + recordSize > buf.length || buf.readUInt32LE(off) !== RECORD_SIGNATURE) return null
  const firstAttr = buf.readUInt16LE(off + 0x14)
  const flags = buf.readUInt16LE(off + 0x16)
  const used = buf.readUInt32LE(off + 0x18)
  if (firstAttr < 0x30 || firstAttr >= recordSize || used > recordSize) return null
  const out: RecordFacts = {
    inUse: (flags & FLAG_IN_USE) !== 0,
    isDirectory: (flags & FLAG_DIRECTORY) !== 0,
    flags,
    sequence: buf.readUInt16LE(off + 0x10),
    base: buf.readUInt32LE(off + 0x20) + buf.readUInt16LE(off + 0x24) * 4294967296,
    baseSequence: buf.readUInt16LE(off + 0x26),
    firstAttr,
    used,
    attributes: [],
    names: [],
    reparseTag: null,
    dataSize: null,
    hasAttributeList: false
  }
  forEachAttribute(buf, off, used, (a) => {
    const nameOff = buf.readUInt16LE(a.start + 10)
    const name = a.nameLen > 0 && a.start + nameOff + a.nameLen * 2 <= a.end ? buf.toString('utf16le', a.start + nameOff, a.start + nameOff + a.nameLen * 2) : ''
    out.attributes.push({ type: a.type, nonResident: a.nonResident, name, length: a.end - a.start, startVcn: a.nonResident ? a.startVcn : 0 })
    if (a.type === ATTR_FILE_NAME && !a.nonResident && a.valueLen >= 0x42 && a.valueOff + a.valueLen <= off + recordSize) {
      const v = a.valueOff
      const nameLen = buf.readUInt8(v + 0x40)
      if (0x42 + nameLen * 2 <= a.valueLen) {
        out.names.push({
          parent: buf.readUInt32LE(v) + buf.readUInt16LE(v + 4) * 4294967296,
          parentSequence: buf.readUInt16LE(v + 6),
          name: buf.toString('utf16le', v + 0x42, v + 0x42 + nameLen * 2),
          namespace: buf.readUInt8(v + 0x41)
        })
      }
    } else if (a.type === ATTR_DATA && a.nameLen === 0) {
      if (a.nonResident) {
        if (a.startVcn === 0) out.dataSize = a.realSize
      } else out.dataSize = a.valueLen
    } else if (a.type === ATTR_ATTRIBUTE_LIST) out.hasAttributeList = true
    else if (a.type === ATTR_REPARSE_POINT && !a.nonResident && a.valueLen >= 4) out.reparseTag = buf.readUInt32LE(a.valueOff)
  })
  return out
}
