// On-disk format of the journal that makes a partition move resumable (the protocol is in move.ts).
//
// The journal is one fixed-size file, kept on a different disk than the one being changed:
//
//   [0, START_REGION/2)              start record, copy A
//   [START_REGION/2, START_REGION)   start record, copy B (written only after A is durable)
//   [START_REGION, +SLOT)            progress slot 0
//   [START_REGION + SLOT, +SLOT)     progress slot 1
//
// The start record holds the move (disk, partition, offsets, chunk size) plus the partition table
// sectors before and after the move, so a resume never recomputes them (a newer DriveKit resumes
// exactly what an older one started). Progress record `seq` goes to slot seq % 2, so the previous
// record survives a torn write of the next one. Every record carries a SHA-256 over its contents;
// a record that does not verify is treated as never written.
//
// Not re-exported from index.ts: it uses node:crypto, and the renderer imports index.ts.

import { createHash } from 'node:crypto'
import type { BlockDevice } from '../device'
import type { WritableDevice } from '../clone/writable'

export const JOURNAL_VERSION = 1
/** Bytes reserved for the two copies of the start record. */
export const START_REGION = 2 * 1024 * 1024
const START_COPY = START_REGION / 2
/** Bytes before the data in a progress slot. */
export const SLOT_HEADER = 4096

const START_MAGIC = Buffer.from('DKMVJRN1', 'latin1')
const SLOT_MAGIC = Buffer.from('DKMVSLOT', 'latin1')

export type MoveStyle = 'GPT' | 'MBR'

/** What is moved where. Offsets and lengths are bytes. */
export interface MoveSpec {
  style: MoveStyle
  diskSize: number
  sectorSize: number
  /** GPT disk GUID ("{...}", lower case); null on MBR. */
  diskGuid: string | null
  /** MBR disk signature; null on GPT. */
  signature: number | null
  /** GPT unique partition GUID ("{...}", lower case); null on MBR. */
  partGuid: string | null
  from: number
  to: number
  length: number
}

/** One run of partition table bytes, before and after the move. */
export interface TableRegion {
  role: 'mbr' | 'gpt-primary-header' | 'gpt-primary-entries' | 'gpt-backup-entries' | 'gpt-backup-header'
  offset: number
  before: Buffer
  after: Buffer
}

export interface JournalStart {
  version: number
  spec: MoveSpec
  chunkSize: number
  chunks: number
  /** Table regions in write order; the disk is flushed after each group. */
  table: TableRegion[][]
  startedAt: string
}

export type Stage = 'copy' | 'table' | 'done'
const STAGE_CODE: Record<Stage, number> = { copy: 1, table: 2, done: 3 }
const STAGE_OF: Record<number, Stage> = { 1: 'copy', 2: 'table', 3: 'done' }

export interface ProgressRecord {
  seq: number
  stage: Stage
  /** Copy order index of the chunk (copy stage only). */
  chunk: number
  /** The chunk's source bytes, saved before writing when the chunk overlaps its own source. */
  data: Buffer | null
}

export class JournalError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'JournalError'
  }
}

export function journalSize(chunkSize: number): number {
  return START_REGION + 2 * (SLOT_HEADER + chunkSize)
}

const slotOffset = (chunkSize: number, slot: number) => START_REGION + slot * (SLOT_HEADER + chunkSize)

function sha256(...parts: Buffer[]): Buffer {
  const h = createHash('sha256')
  for (const p of parts) h.update(p)
  return h.digest()
}

async function readFull(dev: BlockDevice, offset: number, length: number): Promise<Buffer> {
  const b = await dev.read(offset, length)
  if (b.length !== length) throw new JournalError(`The move journal is shorter than expected (wanted ${length} bytes at ${offset}).`)
  return b
}

// ------------------------------------------------------------------ start record

interface StartJson extends Omit<JournalStart, 'table'> {
  table: { role: TableRegion['role']; offset: number; before: string; after: string }[][]
}

export function encodeStart(s: JournalStart): Buffer {
  const json: StartJson = { ...s, table: s.table.map((g) => g.map((r) => ({ role: r.role, offset: r.offset, before: r.before.toString('base64'), after: r.after.toString('base64') }))) }
  const body = Buffer.from(JSON.stringify(json), 'utf8')
  const len = Buffer.alloc(4)
  len.writeUInt32LE(body.length)
  const rec = Buffer.concat([START_MAGIC, len, body])
  const out = Buffer.concat([rec, sha256(rec)])
  if (out.length > START_COPY) throw new JournalError(`The partition table is too large for the move journal (${out.length} bytes).`)
  return out
}

function decodeStartCopy(buf: Buffer): { start: JournalStart; hash: Buffer } | null {
  if (!buf.subarray(0, 8).equals(START_MAGIC)) return null
  const len = buf.readUInt32LE(8)
  if (12 + len + 32 > buf.length) return null
  const rec = buf.subarray(0, 12 + len)
  const hash = buf.subarray(12 + len, 12 + len + 32)
  if (!sha256(rec).equals(hash)) return null
  const j = JSON.parse(rec.subarray(12).toString('utf8')) as StartJson
  if (j.version !== JOURNAL_VERSION) throw new JournalError(`The move journal was written by a different DriveKit version (format ${String(j.version)}).`)
  const table = j.table.map((g) => g.map((r) => ({ role: r.role, offset: r.offset, before: Buffer.from(r.before, 'base64'), after: Buffer.from(r.after, 'base64') })))
  return { start: { ...j, table }, hash: Buffer.from(hash) }
}

/** Writes both copies of the start record, each made durable before the next step. */
export async function writeStart(journal: WritableDevice, s: JournalStart): Promise<Buffer> {
  if (journal.size < journalSize(s.chunkSize)) throw new JournalError(`The move journal file is ${journal.size} bytes; it needs ${journalSize(s.chunkSize)}.`)
  const rec = encodeStart(s)
  await journal.write(0, rec)
  await journal.flush()
  await journal.write(START_COPY, rec)
  await journal.flush()
  return rec.subarray(rec.length - 32)
}

export type StartRead = { kind: 'ok'; start: JournalStart; hash: Buffer } | { kind: 'not-started' }

/**
 * Reads the start record. Copy B is only written after copy A is durable, so when neither copy
 * verifies, the run stopped while writing copy A: before anything was written to the disk.
 */
export async function readStart(journal: BlockDevice): Promise<StartRead> {
  if (journal.size < START_REGION) throw new JournalError(`The move journal file is only ${journal.size} bytes.`)
  for (const at of [0, START_COPY]) {
    const got = decodeStartCopy(await readFull(journal, at, START_COPY))
    if (got) return { kind: 'ok', ...got }
  }
  return { kind: 'not-started' }
}

// ------------------------------------------------------------------ progress slots

function slotHeader(rec: ProgressRecord, startHash: Buffer): Buffer {
  const h = Buffer.alloc(SLOT_HEADER)
  SLOT_MAGIC.copy(h, 0)
  h.writeUInt32LE(rec.seq, 8)
  h[12] = STAGE_CODE[rec.stage]
  h[13] = rec.data ? 1 : 0
  h.writeUInt32LE(rec.chunk, 16)
  h.writeUInt32LE(rec.data ? rec.data.length : 0, 20)
  sha256(startHash, h.subarray(0, 24), rec.data ?? Buffer.alloc(0)).copy(h, 24)
  return h
}

/** Appends a progress record (into slot seq % 2) and makes it durable. */
export async function writeProgress(journal: WritableDevice, start: JournalStart, startHash: Buffer, rec: ProgressRecord): Promise<void> {
  if (!Number.isSafeInteger(rec.seq) || rec.seq < 1 || rec.seq > 0xffffffff) throw new JournalError(`Invalid journal sequence ${rec.seq}.`)
  if (rec.data && rec.data.length > start.chunkSize) throw new JournalError('A saved chunk is larger than the journal slot.')
  const h = slotHeader(rec, startHash)
  await journal.write(slotOffset(start.chunkSize, rec.seq % 2), rec.data ? Buffer.concat([h, rec.data]) : h)
  await journal.flush()
}

async function readSlot(journal: BlockDevice, start: JournalStart, startHash: Buffer, slot: number): Promise<ProgressRecord | null> {
  const at = slotOffset(start.chunkSize, slot)
  const h = await readFull(journal, at, SLOT_HEADER)
  if (!h.subarray(0, 8).equals(SLOT_MAGIC)) return null
  const stage = STAGE_OF[h[12]!]
  const hasData = h[13] === 1
  const dataLen = h.readUInt32LE(20)
  if (!stage || (hasData ? dataLen === 0 || dataLen > start.chunkSize : dataLen !== 0)) return null
  const data = hasData ? await readFull(journal, at + SLOT_HEADER, dataLen) : null
  if (!sha256(startHash, h.subarray(0, 24), data ?? Buffer.alloc(0)).equals(h.subarray(24, 56))) return null
  const seq = h.readUInt32LE(8)
  // A record must sit in the slot its sequence number selects.
  if (seq % 2 !== slot) return null
  return { seq, stage, chunk: h.readUInt32LE(16), data }
}

/** The newest progress record that verifies, or null when no progress was recorded. */
export async function readLatest(journal: BlockDevice, start: JournalStart, startHash: Buffer): Promise<ProgressRecord | null> {
  const a = await readSlot(journal, start, startHash, 0)
  const b = await readSlot(journal, start, startHash, 1)
  if (a && b) return a.seq > b.seq ? a : b
  return a ?? b
}

// ------------------------------------------------------------------ summary (read-only, for the UI)

export type JournalSummary =
  | { kind: 'not-started' }
  | { kind: 'ok'; spec: MoveSpec; stage: Stage | 'start'; chunksDone: number; chunks: number; startedAt: string }

/** What the Partition Manager shows about an interrupted move. Never writes. */
export async function summarizeJournal(journal: BlockDevice): Promise<JournalSummary> {
  const s = await readStart(journal)
  if (s.kind === 'not-started') return s
  const latest = await readLatest(journal, s.start, s.hash)
  const stage = latest ? latest.stage : 'start'
  // The chunk named by a copy record may be half written; the ones before it are complete.
  const chunksDone = !latest ? 0 : latest.stage === 'copy' ? latest.chunk : s.start.chunks
  return { kind: 'ok', spec: s.start.spec, stage, chunksDone, chunks: s.start.chunks, startedAt: s.start.startedAt }
}
