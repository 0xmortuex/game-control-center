/**
 * A tiny NTFS volume built in memory for the disk-index tests: a boot sector, an $MFT whose own
 * record (0) carries the run list, and file records written the way NTFS writes them (header,
 * update sequence array and fixups, resident and non-resident attributes).
 *
 * Only what the scanner reads is built. Record sizes and cluster sizes are chosen by the test so
 * records can straddle read chunks.
 */
import type { MftSource } from '../src/main/tools/mft/scan'

export const REPARSE_SYMLINK = 0xa000000c
export const REPARSE_MOUNT_POINT = 0xa0000003
export const REPARSE_CLOUD = 0x9000001a

export interface NameSpec {
  parent: number
  name: string
  /** 0 POSIX, 1 Win32, 2 DOS, 3 Win32 and DOS. Default 1. */
  namespace?: number
}

export interface RecordSpec {
  /** Names the record carries; the first is its main name. */
  names: NameSpec[]
  dir?: boolean
  /** Size of the unnamed data stream. Left out: the record has none. */
  size?: number
  /** Keep the data stream's run list in an extension record, with this size there. */
  sizeInExtension?: { record: number; size: number }
  /** Keep some of the record's names (a hard link that did not fit, or all of them) in an extension record. The base record gets an $ATTRIBUTE_LIST. May share the record with `sizeInExtension`. */
  namesInExtension?: { record: number; names: NameSpec[] }
  /** Give the base record an $ATTRIBUTE_LIST that is non-resident (kept in clusters elsewhere; the scanner never reads it). */
  nonResidentList?: boolean
  /** A named stream (an alternate data stream) of this size. It must not count. */
  stream?: { name: string; size: number }
  reparse?: number
  inUse?: boolean
  /** This record extends another (base record number). */
  base?: number
}

export interface VolumeOptions {
  recordSize?: number
  bytesPerSector?: number
  sectorsPerCluster?: number
  /** Where the $MFT starts, in clusters. */
  mftLcn?: number
  /** Split the $MFT over this many runs (to test fragmentation). Default 1. */
  fragments?: number
  /** Put the rest of the $MFT's run list in an extension record named by an $ATTRIBUTE_LIST. */
  continued?: boolean
  /** With `continued`: keep the $MFT's attribute list in clusters of its own (a non-resident attribute list), as on a drive that has been used for years. */
  nonResidentList?: boolean
  /** Give the $MFT record a name, like a real volume does (the folder walk never sees system files). */
  systemFiles?: boolean
}

const align8 = (n: number): number => (n + 7) & ~7

function writeU64(buf: Buffer, off: number, v: number): void {
  buf.writeUInt32LE(v % 4294967296, off)
  buf.writeUInt32LE(Math.floor(v / 4294967296), off + 4)
}

function residentAttr(type: number, value: Buffer, name = '', id = 0): Buffer {
  const nameBytes = Buffer.from(name, 'utf16le')
  const valueOff = align8(0x18 + nameBytes.length)
  const len = align8(valueOff + value.length)
  const b = Buffer.alloc(len)
  b.writeUInt32LE(type, 0)
  b.writeUInt32LE(len, 4)
  b.writeUInt8(0, 8)
  b.writeUInt8(name.length, 9)
  b.writeUInt16LE(0x18, 10)
  b.writeUInt16LE(id, 14)
  b.writeUInt32LE(value.length, 0x10)
  b.writeUInt16LE(valueOff, 0x14)
  nameBytes.copy(b, 0x18)
  value.copy(b, valueOff)
  return b
}

function nonResidentAttr(type: number, runs: Buffer, real: number, startVcn: number, name = '', id = 0): Buffer {
  const nameBytes = Buffer.from(name, 'utf16le')
  const runOff = align8(0x40 + nameBytes.length)
  const len = align8(runOff + runs.length)
  const b = Buffer.alloc(len)
  b.writeUInt32LE(type, 0)
  b.writeUInt32LE(len, 4)
  b.writeUInt8(1, 8)
  b.writeUInt8(name.length, 9)
  b.writeUInt16LE(0x40, 10)
  b.writeUInt16LE(id, 14)
  writeU64(b, 0x10, startVcn)
  writeU64(b, 0x18, startVcn)
  b.writeUInt16LE(runOff, 0x20)
  writeU64(b, 0x28, real)
  writeU64(b, 0x30, real)
  writeU64(b, 0x38, real)
  nameBytes.copy(b, 0x40)
  runs.copy(b, runOff)
  return b
}

function fileNameValue(n: NameSpec): Buffer {
  const name = Buffer.from(n.name, 'utf16le')
  const b = Buffer.alloc(0x42 + name.length)
  writeU64(b, 0, n.parent + 2 ** 48) // sequence number 1 in the top 16 bits
  b.writeUInt8(n.name.length, 0x40)
  b.writeUInt8(n.namespace ?? 1, 0x41)
  name.copy(b, 0x42)
  return b
}

/** The bytes of a run list: [clusters, lcn | null] each, offsets relative to the previous run. */
export function encodeRuns(runs: { lcn: number | null; clusters: number }[]): Buffer {
  const out: number[] = []
  let prev = 0
  const le = (v: number, signed: boolean): number[] => {
    for (let n = 1; n <= 8; n++) {
      const lim = signed ? 2 ** (8 * n - 1) : 2 ** (8 * n)
      if (signed ? v >= -lim && v < lim : v < lim) {
        const bytes: number[] = []
        let x = v < 0 ? v + 2 ** (8 * n) : v
        for (let i = 0; i < n; i++) {
          bytes.push(x % 256)
          x = Math.floor(x / 256)
        }
        return bytes
      }
    }
    throw new Error('run too large')
  }
  for (const r of runs) {
    const len = le(r.clusters, false)
    const off = r.lcn === null ? [] : le(r.lcn - prev, true)
    out.push((off.length << 4) | len.length, ...len, ...off)
    if (r.lcn !== null) prev = r.lcn
  }
  out.push(0)
  return Buffer.from(out)
}

export function buildRecord(spec: RecordSpec | null, recordSize: number, extra: Buffer[] = []): Buffer {
  const rec = Buffer.alloc(recordSize)
  if (spec === null) return rec
  const usaOff = 0x30
  const usaCount = recordSize / 512 + 1
  const firstAttr = align8(usaOff + usaCount * 2)
  const attrs: Buffer[] = []
  spec.names.forEach((n) => attrs.push(residentAttr(0x30, fileNameValue(n), '', 1)))
  if (spec.size !== undefined && !spec.dir) {
    // Small data lives in the record itself, big data is described by a run list (its real size is what the scanner reads).
    attrs.push(spec.size < 600 ? residentAttr(0x80, Buffer.alloc(spec.size), '', 2) : nonResidentAttr(0x80, Buffer.from([0]), spec.size, 0, '', 2))
  }
  attrs.push(...extra)
  if (spec.reparse !== undefined) {
    const v = Buffer.alloc(8)
    v.writeUInt32LE(spec.reparse, 0)
    attrs.push(residentAttr(0xc0, v, '', 4))
  }
  if (spec.stream) attrs.push(nonResidentAttr(0x80, Buffer.from([0]), spec.stream.size, 0, spec.stream.name, 5))
  let p = firstAttr
  for (const a of attrs) {
    a.copy(rec, p)
    p += a.length
  }
  rec.writeUInt32LE(0xffffffff, p)
  const used = align8(p + 8)
  rec.write('FILE', 0, 'ascii')
  rec.writeUInt16LE(usaOff, 4)
  rec.writeUInt16LE(usaCount, 6)
  rec.writeUInt16LE(1, 0x10)
  rec.writeUInt16LE(firstAttr, 0x14)
  rec.writeUInt16LE((spec.inUse === false ? 0 : 1) | (spec.dir ? 2 : 0), 0x16)
  rec.writeUInt32LE(used, 0x18)
  rec.writeUInt32LE(recordSize, 0x1c)
  writeU64(rec, 0x20, spec.base ?? 0)
  return rec
}

/** Replace the last two bytes of each 512-byte stride with the update sequence number, keeping the originals in the array. */
export function applyWriteFixups(rec: Buffer, usn = 0x7777): void {
  const usaOff = rec.readUInt16LE(4)
  const count = rec.readUInt16LE(6)
  rec.writeUInt16LE(usn, usaOff)
  for (let i = 1; i < count; i++) {
    const end = i * 512 - 2
    rec.copy(rec, usaOff + i * 2, end, end + 2)
    rec.writeUInt16LE(usn, end)
  }
}

export interface Volume {
  image: Buffer
  source: MftSource & { reads: number }
  bytesPerCluster: number
  recordSize: number
  records: number
}

/**
 * `records` maps record numbers to what they hold. Record 0 is the $MFT itself and is written here;
 * record 5 (the root folder) is added when missing.
 */
export function buildVolume(records: Record<number, RecordSpec>, opts: VolumeOptions = {}): Volume {
  const recordSize = opts.recordSize ?? 1024
  const bytesPerSector = opts.bytesPerSector ?? 512
  const spc = opts.sectorsPerCluster ?? 8
  const cluster = bytesPerSector * spc
  const mftLcn = opts.mftLcn ?? Math.ceil(16384 / cluster)
  const all: Record<number, RecordSpec> = { 5: { names: [{ parent: 5, name: '.' }], dir: true }, ...records }
  const extensionRecords = Object.values(all).flatMap((r) => [...(r.sizeInExtension ? [r.sizeInExtension.record] : []), ...(r.namesInExtension ? [r.namesInExtension.record] : [])])
  const count = Math.max(...Object.keys(all).map(Number), ...extensionRecords, 24) + 1
  const mftBytes = count * recordSize
  const mftClusters = Math.ceil(mftBytes / cluster)
  const fragments = Math.max(1, opts.fragments ?? 1)
  // Where each fragment of the $MFT lies: spread out, each followed by a gap, so the runs are real.
  const per = Math.ceil(mftClusters / fragments)
  const runs: { lcn: number; clusters: number }[] = []
  let left = mftClusters
  let lcn = mftLcn
  for (let i = 0; i < fragments; i++) {
    const n = Math.min(per, left)
    runs.push({ lcn, clusters: n })
    left -= n
    lcn += n + 3
  }
  const volumeBytes = (lcn + 16) * cluster
  const listLcn = lcn + 2 // where a non-resident attribute list is kept
  let attributeListBytes: Buffer | null = null
  const image = Buffer.alloc(volumeBytes)
  // boot sector
  image.write('NTFS    ', 3, 'ascii')
  image.writeUInt16LE(bytesPerSector, 0x0b)
  image.writeUInt8(spc, 0x0d)
  writeU64(image, 0x28, Math.floor(volumeBytes / bytesPerSector))
  writeU64(image, 0x30, mftLcn)
  image.writeInt8(recordSize >= cluster ? recordSize / cluster : -Math.log2(recordSize), 0x40)

  // record 0: the $MFT, with its run list (and, when asked, a continuation in an extension record)
  const firstRuns = opts.continued ? runs.slice(0, 1) : runs
  const rest = opts.continued ? runs.slice(1) : []
  const dataAttr = nonResidentAttr(0x80, encodeRuns(firstRuns), mftBytes, 0, '', 3)
  const extra: Buffer[] = [dataAttr]
  let extRecord = -1
  if (opts.continued && rest.length > 0) {
    extRecord = 23 // a reserved record number nothing else uses, inside the first fragment
    const list = Buffer.alloc(0x28)
    list.writeUInt32LE(0x80, 0)
    list.writeUInt16LE(0x28, 4)
    list.writeUInt8(0, 6)
    writeU64(list, 8, firstRuns.reduce((s, r) => s + r.clusters, 0))
    writeU64(list, 0x10, extRecord)
    if (opts.nonResidentList) {
      attributeListBytes = list
      extra.push(nonResidentAttr(0x20, encodeRuns([{ lcn: listLcn, clusters: 1 }]), list.length, 0, '', 6))
    } else extra.push(residentAttr(0x20, list, '', 6))
  }
  const mftRecord = buildRecord({ names: opts.systemFiles ? [{ parent: 5, name: '$MFT' }] : [] }, recordSize, extra)
  const out: Buffer[] = []
  for (let n = 0; n < count; n++) {
    const spec = n === 0 ? null : (all[n] ?? null)
    out.push(n === 0 ? mftRecord : buildRecord(spec, recordSize, spec && (spec.sizeInExtension || spec.namesInExtension || spec.nonResidentList) ? [attributeListFor(spec)] : []))
  }
  // records that carry a data run list for a file in an extension record
  const all2 = out
  if (extRecord >= 0) {
    // The extension record of the $MFT itself: the rest of the run list, starting at the VCN after the first runs.
    const startVcn = firstRuns.reduce((s, r) => s + r.clusters, 0)
    const ext = buildRecord({ names: [], base: 0 }, recordSize, [nonResidentAttr(0x80, encodeRuns(shiftRuns(rest, firstRuns)), 0, startVcn, '', 7)])
    all2[extRecord] = ext
  }
  // file extension records (a file's size and/or names kept apart from its base record)
  for (const [k, spec] of Object.entries(all)) {
    const ref = Number(k)
    const bySize = spec.sizeInExtension
    const byNames = spec.namesInExtension
    for (const record of new Set([bySize?.record, byNames?.record].filter((x): x is number => x !== undefined))) {
      const extra = bySize?.record === record ? [nonResidentAttr(0x80, Buffer.from([0]), bySize.size, 0, '', 8)] : []
      all2[record] = buildRecord({ names: byNames?.record === record ? byNames.names : [], base: ref }, recordSize, extra)
    }
  }
  const mftImage = Buffer.concat(all2.map((r) => (applyWriteFixups(r), r)))
  if (attributeListBytes) attributeListBytes.copy(image, listLcn * cluster)
  // The extension records of this fixture sit past `count` only for the $MFT's continuation.
  let at = 0
  for (const r of runs) {
    const bytes = r.clusters * cluster
    mftImage.copy(image, r.lcn * cluster, at, Math.min(at + bytes, mftImage.length))
    at += bytes
  }
  let reads = 0
  const source = {
    get reads(): number {
      return reads
    },
    async readAt(position: number, length: number): Promise<Buffer> {
      reads++
      if (position % bytesPerSector !== 0 || length % bytesPerSector !== 0) throw new Error(`unaligned read ${position}+${length}`)
      return Buffer.from(image.subarray(position, Math.min(position + length, image.length)))
    }
  }
  return { image, source, bytesPerCluster: cluster, recordSize, records: all2.length }
}

/** Run lists in the $MFT's continuation are relative to the start of their own attribute: make them so. */
function shiftRuns(rest: { lcn: number; clusters: number }[], _first: { lcn: number; clusters: number }[]): { lcn: number; clusters: number }[] {
  return rest
}

/** An $ATTRIBUTE_LIST naming the extension record that holds a file's data size (the base record then has no $DATA of its own). */
function attributeListFor(spec: RecordSpec): Buffer {
  const record = spec.sizeInExtension?.record ?? spec.namesInExtension?.record ?? 0
  const list = Buffer.alloc(0x28)
  list.writeUInt32LE(0x80, 0)
  list.writeUInt16LE(0x28, 4)
  writeU64(list, 0x10, record)
  return spec.nonResidentList ? nonResidentAttr(0x20, Buffer.from([0]), list.length, 0, '', 6) : residentAttr(0x20, list, '', 6)
}
