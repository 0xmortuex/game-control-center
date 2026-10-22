/**
 * Reads an NTFS volume's file table ($MFT) straight from the disk and totals it per folder,
 * the way WizTree does: no folder is opened and no file is asked for its size, so it runs at
 * the speed of a sequential read instead of one system call per file.
 *
 * Read only. The raw volume needs administrator rights, which is why this runs in the
 * elevated helper (helper/handlers.ts); the bytes come in through a `MftSource`, so tests feed
 * it a volume built in memory.
 *
 * What it counts matches the folder walk (tools/space.ts): the unnamed data stream's size of
 * every file, each hard link where it appears, symbolic links and junctions counted but not
 * followed, alternate data streams ignored. What the walk cannot see (folders Windows refuses to
 * open, the NTFS system files) is included, because the file table lists it.
 */
import { FILE_TYPE_IDS } from '../../../shared/tools'
import type { MftBigFile, MftData, MftDir, MftScanStats } from '../../../shared/space-mft'
import { KEEP_MAX_PER_DIR, KEEP_MIN_BYTES, fileType, typeIndexOf } from '../space'
import {
  NtfsFormatError,
  FLAG_IN_USE,
  RECORD_SIGNATURE,
  REPARSE_MOUNT_POINT,
  REPARSE_SYMLINK,
  ROOT_RECORD,
  applyFixups,
  continuations,
  mftExtent,
  moreRuns,
  parseBoot,
  parseRecord,
  type BootInfo,
  type Run
} from './ntfs'

export interface MftSource {
  /** Exactly `length` bytes at `position` (both multiples of the sector size), or fewer at the end of the disk. */
  readAt(position: number, length: number): Promise<Buffer>
}

export interface LocatedMft {
  boot: BootInfo
  runs: Run[]
  /** How many file records the $MFT holds. */
  records: number
}

export class MftScanCancelledError extends Error {
  override name = 'MftScanCancelledError'
  constructor() {
    super('The scan was cancelled.')
  }
}

export interface MftScanOptions {
  signal?: AbortSignal
  onProgress?: (p: { records: number; total: number; files: number }) => void
  /** Bytes read at a time (default 4 MiB); tests use small values to cross record boundaries. */
  chunkBytes?: number
}

const TYPE_COUNT = FILE_TYPE_IDS.length
const DEFAULT_CHUNK = 4 * 1024 * 1024
const PROGRESS_EVERY = 32768
/** A folder's list of big files is cut back to the kept ones when it grows to this. */
const TRIM_AT = KEEP_MAX_PER_DIR * 4

/** Byte position on the disk of byte `logical` of the $MFT, or null when the runs do not reach it. */
function diskOffset(runs: readonly Run[], logical: number, bytesPerCluster: number): number | null {
  let rest = logical
  for (const r of runs) {
    const bytes = r.clusters * bytesPerCluster
    if (rest < bytes) return r.lcn === null ? null : r.lcn * bytesPerCluster + rest
    rest -= bytes
  }
  return null
}

/** The first `size` bytes of data described by `runs` (a sparse run reads as zeros). */
async function readRuns(source: MftSource, runs: readonly Run[], size: number, bytesPerCluster: number): Promise<Buffer> {
  const parts: Buffer[] = []
  let left = size
  for (const r of runs) {
    if (left <= 0) break
    const bytes = r.clusters * bytesPerCluster
    if (r.lcn === null) {
      parts.push(Buffer.alloc(Math.min(bytes, left)))
    } else {
      const got = await source.readAt(r.lcn * bytesPerCluster, bytes)
      if (got.length < bytes) throw new NtfsFormatError('An attribute list could not be read from the disk.')
      parts.push(got.subarray(0, Math.min(bytes, left)))
    }
    left -= bytes
  }
  return Buffer.concat(parts)
}

/** Reads the boot sector and the $MFT's own record to find where the file table is. Throws NtfsFormatError for anything that is not a sound NTFS volume. */
export async function locateMft(source: MftSource): Promise<LocatedMft> {
  const boot = parseBoot(await source.readAt(0, 4096))
  const first = await source.readAt(boot.mftLcn * boot.bytesPerCluster, boot.recordSize)
  if (first.length < boot.recordSize || !applyFixups(first, 0, boot.recordSize)) throw new NtfsFormatError('The $MFT record could not be read.')
  const extent = mftExtent(first, 0)
  let runs = extent.runs
  let more = extent.continuedIn
  if (extent.attributeList) {
    // The attribute list is long enough to live in clusters of its own: read it, then it names the continuations as usual.
    const list = await readRuns(source, extent.attributeList.runs, extent.attributeList.size, boot.bytesPerCluster)
    more = continuations(list)
  }
  // In VCN order, each located through the runs found so far (a continuation of the $MFT lies in a part of the $MFT already known).
  for (const c of more) {
    const at = diskOffset(runs, c.record * boot.recordSize, boot.bytesPerCluster)
    if (at === null) throw new NtfsFormatError('A continuation of the $MFT is outside the part of it that was found.')
    const rec = await source.readAt(at, boot.recordSize)
    if (rec.length < boot.recordSize || !applyFixups(rec, 0, boot.recordSize)) throw new NtfsFormatError('An $MFT extension record could not be read.')
    // Each extent continues exactly where the previous one ended; anything else would make the scan read some records twice and miss others.
    const have = runs.reduce((n, r) => n + r.clusters, 0)
    if (have !== c.startVcn) throw new NtfsFormatError(`The $MFT run list is not continuous: an extent starts at cluster ${c.startVcn} of the file but the runs found so far cover ${have}.`)
    runs = runs.concat(moreRuns(rec, 0, c.startVcn))
  }
  return { boot, runs, records: Math.floor(extent.realSize / boot.recordSize) }
}

interface BigRec {
  name: string
  size: number
  ty: number
}

class DirAcc {
  known = false
  parent = -1
  name = ''
  link = false
  size = 0
  files = 0
  smallFiles = 0
  smallBytes = 0
  links = 0
  types: Float64Array | null = null
  big: BigRec[] | null = null
  constructor(readonly ref: number) {}

  add(name: string, size: number): void {
    this.files++
    this.size += size
    const ty = typeIndexOf(fileType(name))
    ;(this.types ??= new Float64Array(TYPE_COUNT))[ty] = (this.types[ty] ?? 0) + size
    if (size >= KEEP_MIN_BYTES) {
      const big = (this.big ??= [])
      big.push({ name, size, ty })
      if (big.length >= TRIM_AT) this.trim()
    } else {
      this.smallFiles++
      this.smallBytes += size
    }
  }

  /** Keep the biggest KEEP_MAX_PER_DIR; the rest count as small files. */
  trim(): void {
    const big = this.big
    if (!big || big.length <= KEEP_MAX_PER_DIR) return
    big.sort((a, b) => b.size - a.size)
    for (const f of big.splice(KEEP_MAX_PER_DIR)) {
      this.smallFiles++
      this.smallBytes += f.size
    }
  }
}

/**
 * A base record that has an $ATTRIBUTE_LIST: some of its attributes (names, the data stream) may be in extension records, which can
 * lie anywhere in the table. Settled after the pass, when every extension record has been seen. The list itself is never read:
 * each extension record names its base record in its own header.
 */
interface Pending {
  ref: number
  isDir: boolean
  names: { parent: number; name: string }[]
  /** The size from the base record, or null when the data stream is not there. */
  size: number | null
  link: boolean
}

/** Records below this are the NTFS system files and reserved slots; an unnamed one there is normal. */
const FIRST_USER_RECORD = 24
/** How many lost-subtree roots are reported. */
const LOST_SAMPLES = 10

export async function scanMft(source: MftSource, located: LocatedMft, opts: MftScanOptions = {}): Promise<MftData & { stats: MftScanStats }> {
  const started = Date.now()
  const { boot, runs, records } = located
  const recordSize = boot.recordSize
  const slotOf = new Int32Array(records).fill(-1)
  const accs: DirAcc[] = []
  const slot = (ref: number): DirAcc | null => {
    if (ref < 0 || ref >= records) return null
    let s = slotOf[ref] as number
    if (s < 0) {
      s = accs.length
      slotOf[ref] = s
      accs.push(new DirAcc(ref))
    }
    return accs[s] as DirAcc
  }
  const extSizes = new Map<number, number>()
  const extNames = new Map<number, { parent: number; name: string }[]>()
  const pending: Pending[] = []
  const unplaced = { badFixup: 0, badHeader: 0, unnamedDirs: 0, unnamedFiles: 0, lostDirs: 0, filesInLostDirs: 0, lostRoots: [] as { ref: number; parent: number; name: string }[] }
  let files = 0
  let recordNo = 0
  const chunk = Math.max(boot.bytesPerCluster, opts.chunkBytes ?? DEFAULT_CHUNK)

  const isLink = (tag: number | null): boolean => tag === REPARSE_SYMLINK || tag === REPARSE_MOUNT_POINT

  const addFile = (names: readonly { parent: number; name: string }[], size: number, link: boolean): void => {
    for (const n of names) {
      const dir = slot(n.parent)
      if (!dir) continue
      if (link) dir.links++
      else {
        dir.add(n.name, size)
        files++
      }
    }
  }

  const setDir = (no: number, first: { parent: number; name: string }, link: boolean): void => {
    const d = slot(no)
    if (!d) return
    d.known = true
    d.parent = first.parent
    d.name = no === ROOT_RECORD ? '' : first.name
    d.link = link
  }

  const handle = (data: Buffer, off: number, no: number): void => {
    // Whether the record is marked in use, read before the fixups (flags are not in a protected byte pair).
    const looksInUse = data.readUInt32LE(off) === RECORD_SIGNATURE && (data.readUInt16LE(off + 0x16) & FLAG_IN_USE) !== 0
    if (!applyFixups(data, off, recordSize)) {
      if (looksInUse) unplaced.badFixup++
      return
    }
    const rec = parseRecord(data, off, recordSize)
    if (!rec) {
      if (looksInUse) unplaced.badHeader++
      return
    }
    if (!rec.inUse) return
    if (rec.base !== 0) {
      // An extension record: the file's size if it carries the first extent of the unnamed data stream, and any names (a hard link
      // whose name did not fit in the base record, or the only name of a record with many attributes).
      if (rec.dataSize !== null) extSizes.set(rec.base, rec.dataSize)
      if (rec.names.length > 0) {
        const list = extNames.get(rec.base)
        if (list) list.push(...rec.names)
        else extNames.set(rec.base, [...rec.names])
      }
      return
    }
    const link = isLink(rec.reparseTag)
    if (rec.hasAttributeList) {
      pending.push({ ref: no, isDir: rec.isDirectory, names: rec.names, size: rec.dataSize, link })
      return
    }
    const first = rec.names[0]
    if (!first) {
      if (no >= FIRST_USER_RECORD) {
        if (rec.isDirectory) unplaced.unnamedDirs++
        else unplaced.unnamedFiles++
      }
      return
    }
    if (rec.isDirectory) setDir(no, first, link)
    else addFile(rec.names, rec.dataSize ?? 0, link)
  }

  let nextProgress = PROGRESS_EVERY
  let carry: Buffer = Buffer.alloc(0)
  for (const run of runs) {
    if (recordNo >= records) break
    if (run.lcn === null) {
      recordNo += Math.floor((run.clusters * boot.bytesPerCluster) / recordSize)
      continue
    }
    let remaining = run.clusters * boot.bytesPerCluster
    let pos = run.lcn * boot.bytesPerCluster
    while (remaining > 0 && recordNo < records) {
      if (opts.signal?.aborted) throw new MftScanCancelledError()
      const want = Math.min(chunk, remaining)
      const got = await source.readAt(pos, want)
      if (got.length < want) throw new NtfsFormatError('The disk ended before the end of the $MFT.')
      pos += want
      remaining -= want
      const data = carry.length > 0 ? Buffer.concat([carry, got]) : got
      const whole = Math.floor(data.length / recordSize) * recordSize
      for (let off = 0; off < whole && recordNo < records; off += recordSize) handle(data, off, recordNo++)
      carry = Buffer.from(data.subarray(whole))
      if (opts.onProgress && recordNo >= nextProgress) {
        nextProgress = recordNo + PROGRESS_EVERY
        opts.onProgress({ records: recordNo, total: records, files })
      }
    }
  }

  // The whole table has been read, so every extension record has been seen: settle the records that had an attribute list.
  if (recordNo < records) throw new NtfsFormatError(`The $MFT run list covers only ${recordNo} of the ${records} file records; the scan would be incomplete.`)
  for (const p of pending) {
    const names = [...p.names, ...(extNames.get(p.ref) ?? [])]
    const first = names[0]
    if (!first) {
      if (p.ref >= FIRST_USER_RECORD) {
        if (p.isDir) unplaced.unnamedDirs++
        else unplaced.unnamedFiles++
      }
    } else if (p.isDir) setDir(p.ref, first, p.link)
    else addFile(names, p.size ?? extSizes.get(p.ref) ?? 0, p.link)
  }
  pending.length = 0

  // Only folders whose chain of parents reaches the root are real (the rest are left behind by deleted folders).
  const state = new Uint8Array(accs.length) // 0 not looked at, 1 reaches the root, 2 does not, 3 being looked at (a cycle ends here)
  const reaches = (start: DirAcc): boolean => {
    const stack: number[] = []
    let cur: DirAcc | null = start
    let ok = false
    for (;;) {
      const idx = slotOf[cur.ref] as number
      const st = state[idx] as number
      if (st === 1) { ok = true; break }
      if (st === 2 || st === 3) break
      if (!cur.known) { state[idx] = 2; break }
      if (cur.ref === ROOT_RECORD) { state[idx] = 1; ok = true; break }
      state[idx] = 3
      stack.push(idx)
      const parentRef: number = cur.parent
      const next: number = parentRef >= 0 && parentRef < records ? (slotOf[parentRef] as number) : -1
      if (next < 0) break
      cur = accs[next] as DirAcc
    }
    for (const idx of stack) state[idx] = ok ? 1 : 2
    return ok
  }

  const dirs: MftDir[] = []
  const bigFiles: MftBigFile[] = []
  let counted = 0
  for (const a of accs) {
    if (!a.known) continue
    if (!reaches(a)) {
      // A folder in use that is cut off from the root: its parent is missing, unnamed, or a cycle. Everything below it is left out.
      unplaced.lostDirs++
      unplaced.filesInLostDirs += a.files
      const parentAcc = a.parent >= 0 && a.parent < records ? accs[slotOf[a.parent] as number] : undefined
      if (unplaced.lostRoots.length < LOST_SAMPLES && !(parentAcc?.known ?? false)) unplaced.lostRoots.push({ ref: a.ref, parent: a.parent, name: a.name })
      continue
    }
    a.trim()
    dirs.push({
      ref: a.ref,
      parent: a.parent,
      name: a.name,
      size: a.size,
      files: a.files,
      smallFiles: a.smallFiles,
      smallBytes: a.smallBytes,
      links: a.links,
      types: a.types ? Array.from(a.types) : null,
      link: a.link
    })
    counted += a.files
    if (a.big) for (const f of a.big) bigFiles.push({ dir: a.ref, name: f.name, size: f.size, ty: f.ty })
  }
  return { dirs, bigFiles, stats: { records: recordNo, files: counted, dirs: dirs.length, elapsedMs: Date.now() - started, unplaced } }
}
