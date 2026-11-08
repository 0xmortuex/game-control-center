// Moves a partition's data to a new start offset on the same disk and rewrites its partition table
// entry, so that a crash or power loss at any point can be resumed to the same result.
//
// Runs on a raw disk that is OFFLINE (no mounted volumes), inside DriveKit's elevated move worker
// (src/main/modules/partitions/mover.ts). Tests run it on image files and in-memory devices.
//
// Protocol (every "durable" means the device was flushed with FlushFileBuffers before going on):
//  1. prepareMove checks the raw table (GPT: both headers and entry arrays valid and equal; MBR:
//     primary entries only), finds exactly the planned partition, checks the new place, refuses
//     dynamic disks / Storage Spaces / BitLocker, and computes the table sectors after the move.
//     Nothing is written before this passes.
//  2. The start record (the move + table sectors before/after) is made durable in the journal,
//     copy A then copy B.
//  3. The partition is copied in chunks, towards the free side first: moving right copies from the
//     end backwards, moving left from the start forwards. For chunk i, in this order:
//       a. read its source bytes;
//       b. make the progress record "copy i" durable; when the chunk's destination overlaps its
//          own source (the move distance is less than the chunk), the record also holds the source
//          bytes read in (a);
//       c. write the chunk to its destination and make it durable.
//     Because of the copy direction, writing chunk i can only overwrite source bytes of chunk i
//     itself (only when it overlaps itself) or of chunks already completed, never of later chunks.
//  4. "table" is made durable, then the new table is written (GPT: backup entries + header, flush,
//     primary entries + header, flush; MBR: sector 0), then "done" is made durable.
//
// Resume reads the newest valid progress record and:
//  - none: starts at chunk 0 (no disk write had begun: (c) of chunk 0 only follows record "copy 0");
//  - "copy i": redoes chunk i, from the saved bytes when the record has them, else by reading the
//    source again (it is intact: chunk i does not overlap itself and later chunks never ran), then
//    continues with chunk i + 1. Chunks before i were durable before record i was written.
//  - "table": writes the table again (it was computed at the start and is idempotent);
//  - "done": only checks the table.
// Before any of this it checks the disk's table sectors: before the table stage they must still be
// exactly the ones recorded at the start; from the table stage on, each must be either the old or
// the new version. Anything else means the disk was changed by someone else, and resume refuses.
//
// GUARANTEED (tested against simulated crashes at every write and flush, with unflushed writes
// lost, kept or partly kept, and the interrupted write torn): when both the disk and the journal's
// disk honour FlushFileBuffers, a crash or power loss at any point followed by a resume gives a
// disk that is bit-for-bit what an uninterrupted move gives, even with a second crash during the
// resume. A crash before the first start record is complete leaves the disk untouched, and is
// reported as "not started".
//
// NOT GUARANTEED:
//  - Disks or controllers that acknowledge a flush before the data is on stable storage (some USB
//    bridges and consumer SSDs without power-loss protection): the ordering above can be lost.
//  - Anything else writing to the disk meanwhile. The disk is offline and resume compares the
//    table sectors, but data sectors written by another admin tool, or by Windows after someone
//    brings the disk back online (mounting writes to the half-moved volume), are not detected.
//  - Damage to the journal after it was written (a bad sector on the system disk, deleting
//    %ProgramData%\DriveKit\moves): the newest record is the only place the progress is kept. A
//    damaged first start copy is covered by the second; a lost newest progress record is not.
//  - Read errors on the disk itself: the move stops and can be resumed, but unreadable sectors
//    stay unreadable.
//  - File system internals are not touched: NTFS "hidden sectors" and the exFAT partition offset
//    still name the old start. Windows ignores them for data volumes (system disks are refused).
//  - The data is not verified by reading it back after the copy (only the partition table is).
//
// Not re-exported from index.ts: it uses node:zlib (and move-journal.ts node:crypto).

import { crc32 } from 'node:zlib'
import type { BlockDevice } from '../device'
import { checkGpt, entriesBytes, entriesSectors, findPrimaryGpt, headerCrcOf, readGptEntries, readGptHeader, usedGptEntries } from '../clone/gpt'
import { gptGuidString } from '../clone/partcheck'
import type { WritableDevice } from '../clone/writable'
import {
  journalSize,
  readLatest,
  readStart,
  writeProgress,
  writeStart,
  type JournalStart,
  type MoveSpec,
  type ProgressRecord,
  type TableRegion
} from './move-journal'

export type { MoveSpec } from './move-journal'

export const MOVE_ALIGN = 1024 * 1024
export const DEFAULT_CHUNK = 16 * 1024 * 1024

/** A failed move. `touched` is true once the disk may have been written to. */
export class MoveError extends Error {
  readonly touched: boolean
  constructor(message: string, touched: boolean) {
    super(message)
    this.name = 'MoveError'
    this.touched = touched
  }
}

export interface MoveProgress {
  stage: 'copy' | 'table' | 'done'
  done: number
  total: number
}

export interface MoveOptions {
  /** Chunk size for a new move (a resume uses the one in the journal). Multiple of the sector size. */
  chunkSize?: number
  onProgress?(p: MoveProgress): void
}

export interface MoveResult {
  /** False only when a resume found that the interrupted move never wrote to the disk. */
  moved: boolean
  resumed: boolean
}

// ------------------------------------------------------------------ type GUIDs

/** Windows dynamic disk (LDM) metadata and data, and Storage Spaces pool members. */
const POOLED_GPT_TYPES = ['{5808c8aa-7e8f-42e0-85d2-e1e90434cfb3}', '{af9b60a0-1431-4f62-bc68-3311714a69ad}', '{e75caf8f-f680-4cee-afa3-b001e56efc2d}']
const PROTECTED_GPT_TYPES = ['{c12a7328-f81f-11d2-ba4b-00a0c93ec93b}', '{e3c9e316-0b5c-4db8-817d-f92df00215ae}', '{de94bba4-06d1-4d40-a16a-bfd50179d6ac}']
const MBR_EXTENDED = [0x05, 0x0f, 0x85]
const MBR_DYNAMIC = 0x42
const MBR_PROTECTED = [0xee, 0xef, 0x27]

/** BitLocker identifier GUID {4967d63b-2e29-4ad8-8399-f6a339e3d001} as stored on disk. */
const FVE_GUID = Buffer.from('3bd66749292ed84a8399f6a339e3d001', 'hex')

/** True when a volume's first sector is a BitLocker (or BitLocker To Go) volume header. */
export function isBitLockerBoot(b: Buffer): boolean {
  if (b.length >= 11 && b.toString('latin1', 3, 11) === '-FVE-FS-') return true
  return (b.length >= 176 && b.subarray(160, 176).equals(FVE_GUID)) || (b.length >= 440 && b.subarray(424, 440).equals(FVE_GUID))
}

// ------------------------------------------------------------------ helpers

function refuse(msg: string): never {
  throw new MoveError(msg, false)
}

async function readExact(dev: BlockDevice, offset: number, length: number): Promise<Buffer> {
  const b = await dev.read(offset, length)
  if (b.length !== length) throw new Error(`Could not read ${length} bytes at ${offset} of ${dev.path}`)
  // Callers keep chunks while the device changes: never hand out a view of a shared buffer.
  return Buffer.from(b)
}

const int = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0

export function checkSpec(spec: MoveSpec): void {
  const { sectorSize: ss } = spec
  if (spec.style !== 'GPT' && spec.style !== 'MBR') refuse(`Unknown partition style ${JSON.stringify(spec.style)}.`)
  if (!int(ss) || ss < 512 || (ss & (ss - 1)) !== 0) refuse(`Invalid sector size ${ss}.`)
  for (const [k, v] of [['disk size', spec.diskSize], ['from', spec.from], ['to', spec.to], ['length', spec.length]] as const) {
    if (!int(v)) refuse(`Invalid ${k} ${String(v)}.`)
    if (v % ss !== 0) refuse(`The ${k} ${v} is not a multiple of the ${ss}-byte sector size.`)
  }
  if (spec.length === 0) refuse('The partition is empty.')
  if (spec.from === spec.to) refuse('The partition already starts there.')
  if (spec.to % MOVE_ALIGN !== 0) refuse('The new start must be on a 1 MB boundary.')
  if (spec.from + spec.length > spec.diskSize || spec.to + spec.length > spec.diskSize) refuse('The partition does not fit on the disk at that place.')
  if (spec.style === 'GPT' && (!spec.partGuid || !spec.diskGuid)) refuse('A GPT move needs the disk and partition GUIDs.')
  if (spec.style === 'MBR' && (spec.signature === null || !int(spec.signature))) refuse('An MBR move needs the disk signature.')
  if (spec.style === 'MBR' && ss !== 512) refuse(`DriveKit only moves partitions on MBR disks with 512-byte sectors (this one has ${ss}).`)
}

function sameSpec(a: MoveSpec, b: MoveSpec): boolean {
  return (
    a.style === b.style &&
    a.diskSize === b.diskSize &&
    a.sectorSize === b.sectorSize &&
    a.diskGuid === b.diskGuid &&
    a.signature === b.signature &&
    a.partGuid === b.partGuid &&
    a.from === b.from &&
    a.to === b.to &&
    a.length === b.length
  )
}

/** Byte range of chunk i in copy order, relative to the partition start. */
export function chunkAt(spec: MoveSpec, chunkSize: number, i: number): { off: number; len: number } {
  const n = Math.ceil(spec.length / chunkSize)
  if (!Number.isSafeInteger(i) || i < 0 || i >= n) throw new RangeError(`Chunk ${i} out of range`)
  if (spec.to > spec.from) {
    // Moving right: from the end backwards.
    const end = spec.length - i * chunkSize
    const off = Math.max(0, end - chunkSize)
    return { off, len: end - off }
  }
  const off = i * chunkSize
  return { off, len: Math.min(chunkSize, spec.length - off) }
}

/** True when a chunk's destination overlaps its own source, so its bytes must be saved first. */
export function overlapsItself(spec: MoveSpec, len: number): boolean {
  return Math.abs(spec.to - spec.from) < len
}

// ------------------------------------------------------------------ table checks and patches

const MAX_CHS_LBA = 1024 * 255 * 63

/** CHS bytes (head, sector|cylinder-high, cylinder-low) for an LBA, 255 heads x 63 sectors, capped like Windows does. */
export function chsOf(lba: number): [number, number, number] {
  if (lba >= MAX_CHS_LBA) return [0xfe, 0xff, 0xff]
  const c = Math.floor(lba / (255 * 63))
  const h = Math.floor(lba / 63) % 255
  const s = (lba % 63) + 1
  return [h, (s & 0x3f) | ((c >> 2) & 0xc0), c & 0xff]
}

async function prepareGpt(dev: BlockDevice, spec: MoveSpec): Promise<TableRegion[][]> {
  const ss = spec.sectorSize
  const primary = await findPrimaryGpt(dev)
  if (!primary) refuse('The disk has no GPT any more; refresh and plan again.')
  if (primary.sectorSize !== ss) refuse(`The GPT uses ${primary.sectorSize}-byte sectors, but the disk reports ${ss}.`)
  const check = await checkGpt(dev)
  if (check.problems.length) refuse(`The GPT on this disk is not healthy (${check.problems.join('; ')}). DriveKit only moves partitions on a disk whose GPT is intact.`)
  const backup = await readGptHeader(dev, check.lastLba, ss)
  if (!backup) refuse('The backup GPT header is missing.')
  if (gptGuidString(primary.raw.subarray(56, 72)) !== spec.diskGuid) refuse('The disk GUID in the GPT is not the one planned; refresh and plan again.')
  const entries = await readGptEntries(dev, primary)
  const used = usedGptEntries(primary, entries)
  const typeOf = (i: number) => gptGuidString(entries.subarray(i * primary.entrySize, i * primary.entrySize + 16))
  for (const e of used) {
    if (POOLED_GPT_TYPES.includes(typeOf(e.index))) refuse('This disk is a dynamic disk or part of a Storage Spaces pool. DriveKit does not move partitions on it.')
  }
  const first = spec.from / ss
  const last = first + spec.length / ss - 1
  const hits = used.filter((e) => e.firstLba <= last && e.lastLba >= first)
  if (hits.length !== 1 || hits[0]!.firstLba !== first || hits[0]!.lastLba !== last) refuse('The partition is not where it was planned (the partition table changed); nothing was written. Refresh and plan again.')
  const target = hits[0]!
  const at = target.index * primary.entrySize
  if (gptGuidString(entries.subarray(at + 16, at + 32)) !== spec.partGuid) refuse('The partition at that place has a different GUID than the one planned; nothing was written.')
  if (PROTECTED_GPT_TYPES.includes(typeOf(target.index))) refuse('DriveKit does not move EFI, Microsoft Reserved or recovery partitions.')
  const nFirst = spec.to / ss
  const nLast = nFirst + spec.length / ss - 1
  if (nFirst < primary.firstUsableLba || nLast > primary.lastUsableLba) refuse(`The new place is outside the usable area of the GPT (LBA ${primary.firstUsableLba} to ${primary.lastUsableLba}).`)
  const clash = used.find((e) => e !== target && e.firstLba <= nLast && e.lastLba >= nFirst)
  if (clash) refuse(`The new place overlaps partition entry ${clash.index + 1}.`)

  const regionLen = entriesSectors(primary) * ss
  const pBefore = await readExact(dev, primary.entriesLba * ss, regionLen)
  const bBefore = await readExact(dev, backup.entriesLba * ss, regionLen)
  const pAfter = Buffer.from(pBefore)
  pAfter.writeBigUInt64LE(BigInt(nFirst), at + 32)
  pAfter.writeBigUInt64LE(BigInt(nLast), at + 40)
  const crc = crc32(pAfter.subarray(0, entriesBytes(primary)))
  const bAfter = Buffer.from(bBefore)
  pAfter.copy(bAfter, 0, 0, entriesBytes(primary))
  const patchHeader = (raw: Buffer, size: number) => {
    const h = Buffer.from(raw)
    h.writeUInt32LE(crc, 88)
    h.writeUInt32LE(headerCrcOf(h, size), 16)
    return h
  }
  // Backup first, primary last: until the primary is rewritten, Windows still reads the old table.
  return [
    [
      { role: 'gpt-backup-entries', offset: backup.entriesLba * ss, before: bBefore, after: bAfter },
      { role: 'gpt-backup-header', offset: check.lastLba * ss, before: Buffer.from(backup.raw), after: patchHeader(backup.raw, backup.headerSize) }
    ],
    [
      { role: 'gpt-primary-entries', offset: primary.entriesLba * ss, before: pBefore, after: pAfter },
      { role: 'gpt-primary-header', offset: ss, before: Buffer.from(primary.raw), after: patchHeader(primary.raw, primary.headerSize) }
    ]
  ]
}

async function prepareMbr(dev: BlockDevice, spec: MoveSpec): Promise<TableRegion[][]> {
  const mbr = await readExact(dev, 0, 512)
  if (mbr[510] !== 0x55 || mbr[511] !== 0xaa) refuse('The disk has no MBR partition table any more; refresh and plan again.')
  if (mbr.readUInt32LE(440) !== spec.signature) refuse('The MBR disk signature is not the one planned; refresh and plan again.')
  const entries = [0, 1, 2, 3]
    .map((i) => {
      const o = 446 + 16 * i
      return { i, o, type: mbr[o + 4]!, start: mbr.readUInt32LE(o + 8), sectors: mbr.readUInt32LE(o + 12) }
    })
    .filter((e) => e.type !== 0 && e.sectors !== 0)
  if (entries.some((e) => e.type === 0xee)) refuse('The disk has a protective MBR: it is a GPT disk.')
  if (entries.some((e) => e.type === MBR_DYNAMIC)) refuse('This disk is a dynamic disk. DriveKit does not move partitions on it.')
  if (entries.some((e) => MBR_EXTENDED.includes(e.type))) refuse('The disk has an extended partition; DriveKit does not change the layout of such disks.')
  const first = spec.from / 512
  const last = first + spec.length / 512 - 1
  const hits = entries.filter((e) => e.start <= last && e.start + e.sectors - 1 >= first)
  if (hits.length !== 1 || hits[0]!.start !== first || hits[0]!.sectors !== spec.length / 512) refuse('The partition is not where it was planned (the partition table changed); nothing was written. Refresh and plan again.')
  const target = hits[0]!
  if (MBR_PROTECTED.includes(target.type)) refuse('DriveKit does not move EFI, protective or recovery partitions.')
  const nFirst = spec.to / 512
  const nLast = nFirst + spec.length / 512 - 1
  if (nFirst < 1 || nLast > 0xfffffffe) refuse('MBR can only address the first 2 TB of a disk (with 512-byte sectors); the new place is outside it.')
  const clash = entries.find((e) => e !== target && e.start <= nLast && e.start + e.sectors - 1 >= nFirst)
  if (clash) refuse(`The new place overlaps MBR partition ${clash.i + 1}.`)
  const after = Buffer.from(mbr)
  const [h1, s1, c1] = chsOf(nFirst)
  const [h2, s2, c2] = chsOf(nLast)
  after[target.o + 1] = h1
  after[target.o + 2] = s1
  after[target.o + 3] = c1
  after[target.o + 5] = h2
  after[target.o + 6] = s2
  after[target.o + 7] = c2
  after.writeUInt32LE(nFirst, target.o + 8)
  return [[{ role: 'mbr', offset: 0, before: mbr, after }]]
}

/**
 * Checks everything that can be checked before the first write and returns the table sectors
 * before and after the move. Throws MoveError (touched: false) when the move must not run.
 */
export async function prepareMove(dev: BlockDevice, spec: MoveSpec): Promise<TableRegion[][]> {
  checkSpec(spec)
  if (dev.size !== spec.diskSize) refuse(`The disk is ${dev.size} bytes, but the plan expected ${spec.diskSize}.`)
  const table = spec.style === 'GPT' ? await prepareGpt(dev, spec) : await prepareMbr(dev, spec)
  if (isBitLockerBoot(await readExact(dev, spec.from, spec.sectorSize)))
    refuse('The partition is encrypted with BitLocker. Turn BitLocker off (fully decrypt it) before moving it.')
  return table
}

// ------------------------------------------------------------------ the copy

async function writeTable(disk: WritableDevice, table: TableRegion[][]): Promise<void> {
  for (const group of table) {
    for (const r of group) await disk.write(r.offset, r.after)
    await disk.flush()
  }
}

async function verifyTable(disk: WritableDevice, start: JournalStart): Promise<void> {
  for (const r of start.table.flat()) {
    if (!(await readExact(disk, r.offset, r.after.length)).equals(r.after)) throw new Error(`The new partition table did not read back correctly at byte ${r.offset}.`)
  }
  if (start.spec.style === 'GPT') {
    const c = await checkGpt(disk)
    if (c.problems.length) throw new Error(`The new GPT does not check out: ${c.problems.join('; ')}`)
  }
}

/** Runs the copy and table stages from `resumeAt` (the newest record, or null for a fresh start). */
async function run(disk: WritableDevice, journal: WritableDevice, start: JournalStart, hash: Buffer, resumeAt: ProgressRecord | null, opts: MoveOptions): Promise<void> {
  const { spec, chunkSize, chunks: n } = start
  const report = (p: MoveProgress) => opts.onProgress?.(p)
  const tableSeq = n + 1
  const doneSeq = n + 2
  let first = 0
  let redo: ProgressRecord | null = null
  if (resumeAt?.stage === 'copy') {
    first = resumeAt.chunk
    redo = resumeAt
  } else if (resumeAt) first = n
  let done = 0
  for (let i = 0; i < first; i++) done += chunkAt(spec, chunkSize, i).len
  for (let i = first; i < n; i++) {
    const { off, len } = chunkAt(spec, chunkSize, i)
    let data: Buffer
    if (redo && redo.chunk === i) {
      if (redo.data && redo.data.length !== len) throw new Error(`The journal holds ${redo.data.length} bytes for chunk ${i}, expected ${len}.`)
      data = redo.data ?? (await readExact(disk, spec.from + off, len))
      redo = null
    } else {
      data = await readExact(disk, spec.from + off, len)
      await writeProgress(journal, start, hash, { seq: i + 1, stage: 'copy', chunk: i, data: overlapsItself(spec, len) ? data : null })
    }
    await disk.write(spec.to + off, data)
    await disk.flush()
    done += len
    report({ stage: 'copy', done, total: spec.length })
  }
  if (!resumeAt || resumeAt.seq < doneSeq) {
    if (!resumeAt || resumeAt.seq < tableSeq) await writeProgress(journal, start, hash, { seq: tableSeq, stage: 'table', chunk: 0, data: null })
    report({ stage: 'table', done: spec.length, total: spec.length })
    await writeTable(disk, start.table)
    await writeProgress(journal, start, hash, { seq: doneSeq, stage: 'done', chunk: 0, data: null })
  }
  await verifyTable(disk, start)
  report({ stage: 'done', done: spec.length, total: spec.length })
}

/**
 * Starts a move. `journal` must be a new, zero-filled file of journalSize(chunkSize) bytes on another
 * disk. Throws MoveError; `touched` says whether the disk may have been written.
 */
export async function startMove(disk: WritableDevice, journal: WritableDevice, spec: MoveSpec, opts: MoveOptions = {}): Promise<MoveResult> {
  checkSpec(spec)
  const chunkSize = opts.chunkSize ?? DEFAULT_CHUNK
  if (!int(chunkSize) || chunkSize === 0 || chunkSize % spec.sectorSize !== 0) refuse(`Invalid chunk size ${chunkSize}.`)
  if (disk.sectorSize !== spec.sectorSize) refuse(`The disk was opened with ${disk.sectorSize}-byte sectors, but the plan expected ${spec.sectorSize}.`)
  if (journal.size !== journalSize(chunkSize)) refuse(`The move journal file is ${journal.size} bytes; it must be ${journalSize(chunkSize)}.`)
  let table: TableRegion[][]
  try {
    table = await prepareMove(disk, spec)
  } catch (e) {
    // Reading and checking happen before the first write.
    if (e instanceof MoveError) throw e
    throw new MoveError((e as Error).message, false)
  }
  const start: JournalStart = { version: 1, spec, chunkSize, chunks: Math.ceil(spec.length / chunkSize), table, startedAt: new Date().toISOString() }
  let hash: Buffer
  try {
    hash = await writeStart(journal, start)
  } catch (e) {
    throw new MoveError(`Could not write the move journal: ${(e as Error).message}`, false)
  }
  try {
    await run(disk, journal, start, hash, null, opts)
  } catch (e) {
    throw new MoveError((e as Error).message, true)
  }
  return { moved: true, resumed: false }
}

/**
 * Resumes the move recorded in `journal`. `expect` is the move the user confirmed; it must match
 * the journal exactly. Pass null when the plan was made from a journal whose start record was never
 * completed (then nothing was written to the disk, and there is nothing to do).
 */
export async function resumeMove(disk: WritableDevice, journal: WritableDevice, expect: MoveSpec | null, opts: MoveOptions = {}): Promise<MoveResult> {
  const s = await readStart(journal)
  if (s.kind === 'not-started') {
    if (expect !== null) throw new MoveError('The move journal has no complete start record, but the plan expected one; refresh and plan again.', true)
    return { moved: false, resumed: true }
  }
  const { start, hash } = s
  if (expect === null || !sameSpec(start.spec, expect)) throw new MoveError('The move journal does not describe the move that was planned; refresh and plan again.', true)
  if (disk.size !== start.spec.diskSize || disk.sectorSize !== start.spec.sectorSize) throw new MoveError('The disk is not the size the interrupted move started on.', true)
  if (journal.size !== journalSize(start.chunkSize)) throw new MoveError('The move journal file has the wrong size.', true)
  const latest = await readLatest(journal, start, hash)
  if (latest) {
    const valid = latest.stage === 'copy' ? latest.seq === latest.chunk + 1 && latest.chunk < start.chunks : latest.seq === start.chunks + (latest.stage === 'table' ? 1 : 2)
    if (!valid) throw new MoveError('The move journal has an inconsistent progress record; DriveKit will not guess how far the move got.', true)
  }
  const tableStage = latest !== null && latest.stage !== 'copy'
  for (const r of start.table.flat()) {
    const now = await readExact(disk, r.offset, r.before.length)
    const ok = now.equals(r.before) || (tableStage && now.equals(r.after))
    if (!ok)
      throw new MoveError(
        'The partition table on the disk changed since the move started (something else wrote to it). DriveKit will not continue, because it can no longer tell what is on the disk.',
        true
      )
  }
  try {
    await run(disk, journal, start, hash, latest, opts)
  } catch (e) {
    throw new MoveError((e as Error).message, true)
  }
  return { moved: true, resumed: true }
}
