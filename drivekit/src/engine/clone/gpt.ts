// GPT header checks and backup-header relocation after cloning to a disk of a different size.
//
// The backup GPT (header + entry array) must sit at the very end of the disk. After a clone to a
// bigger disk it is stranded in the middle; after a used-space clone to a smaller disk it is
// missing. relocateBackupGpt rebuilds it at the real end and fixes every CRC.

import { crc32 } from 'node:zlib'
import type { BlockDevice } from '../device'
import type { WritableDevice } from './writable'

export interface GptHeader {
  lba: number
  sectorSize: number
  headerSize: number
  headerCrc: number
  myLba: number
  alternateLba: number
  firstUsableLba: number
  lastUsableLba: number
  entriesLba: number
  entryCount: number
  entrySize: number
  entriesCrc: number
  /** True when the stored header CRC matches the header bytes. */
  crcOk: boolean
  raw: Buffer
}

export function headerCrcOf(raw: Buffer, headerSize: number): number {
  const h = Buffer.from(raw.subarray(0, headerSize))
  h.writeUInt32LE(0, 16)
  return crc32(h)
}

function parseHeader(buf: Buffer, lba: number, sectorSize: number): GptHeader | null {
  if (buf.length < 92 || buf.toString('latin1', 0, 8) !== 'EFI PART') return null
  const headerSize = buf.readUInt32LE(12)
  if (headerSize < 92 || headerSize > sectorSize) return null
  const stored = buf.readUInt32LE(16)
  return {
    lba,
    sectorSize,
    headerSize,
    headerCrc: stored,
    myLba: Number(buf.readBigUInt64LE(24)),
    alternateLba: Number(buf.readBigUInt64LE(32)),
    firstUsableLba: Number(buf.readBigUInt64LE(40)),
    lastUsableLba: Number(buf.readBigUInt64LE(48)),
    entriesLba: Number(buf.readBigUInt64LE(72)),
    entryCount: buf.readUInt32LE(80),
    entrySize: buf.readUInt32LE(84),
    entriesCrc: buf.readUInt32LE(88),
    crcOk: headerCrcOf(buf, headerSize) === stored,
    raw: Buffer.from(buf.subarray(0, sectorSize))
  }
}

export async function readGptHeader(dev: BlockDevice, lba: number, sectorSize: number): Promise<GptHeader | null> {
  if ((lba + 1) * sectorSize > dev.size) return null
  return parseHeader(await dev.read(lba * sectorSize, sectorSize), lba, sectorSize)
}

/** Finds the primary GPT header (LBA 1) for 512- or 4096-byte sectors; null when the disk is not GPT. */
export async function findPrimaryGpt(dev: BlockDevice): Promise<GptHeader | null> {
  for (const ss of [512, 4096]) {
    const h = await readGptHeader(dev, 1, ss)
    if (h) return h
  }
  return null
}

export function entriesBytes(h: GptHeader): number {
  return h.entryCount * h.entrySize
}

export function entriesSectors(h: GptHeader): number {
  return Math.ceil(entriesBytes(h) / h.sectorSize)
}

function checkGeometry(h: GptHeader): void {
  if (h.entryCount === 0 || h.entryCount > 4096 || h.entrySize < 128 || h.entrySize > 4096 || h.entrySize % 8 !== 0) {
    throw new Error(`GPT header at LBA ${h.lba} has an invalid entry array (${h.entryCount} x ${h.entrySize})`)
  }
}

export async function readGptEntries(dev: BlockDevice, h: GptHeader): Promise<Buffer> {
  checkGeometry(h)
  const buf = await dev.read(h.entriesLba * h.sectorSize, entriesBytes(h))
  if (buf.length !== entriesBytes(h)) throw new Error(`GPT entry array at LBA ${h.entriesLba} is outside the device`)
  return buf
}

export interface GptPartitionEntry {
  index: number
  firstLba: number
  lastLba: number
}

export function usedGptEntries(h: GptHeader, entries: Buffer): GptPartitionEntry[] {
  const out: GptPartitionEntry[] = []
  for (let i = 0; i < h.entryCount; i++) {
    const e = entries.subarray(i * h.entrySize, (i + 1) * h.entrySize)
    if (e.subarray(0, 16).every((b) => b === 0)) continue
    out.push({ index: i, firstLba: Number(e.readBigUInt64LE(32)), lastLba: Number(e.readBigUInt64LE(40)) })
  }
  return out
}

export interface GptSideReport {
  found: boolean
  headerCrcOk: boolean
  entriesCrcOk: boolean
  header: Omit<GptHeader, 'raw'> | null
}

export interface GptCheck {
  sectorSize: number
  lastLba: number
  primary: GptSideReport
  backup: GptSideReport
  /** Empty when both headers and both entry arrays are valid and point at each other. */
  problems: string[]
}

async function side(dev: BlockDevice, h: GptHeader | null, problems: string[], name: string): Promise<{ rep: GptSideReport; entries: Buffer | null }> {
  if (!h) return { rep: { found: false, headerCrcOk: false, entriesCrcOk: false, header: null }, entries: null }
  let entries: Buffer | null = null
  try {
    entries = await readGptEntries(dev, h)
  } catch (e) {
    problems.push(`${name} entries unreadable: ${(e as Error).message}`)
  }
  const { raw: _raw, ...header } = h
  return { rep: { found: true, headerCrcOk: h.crcOk, entriesCrcOk: entries !== null && crc32(entries) === h.entriesCrc, header }, entries }
}

/** Validates primary and backup GPT the way firmware and Windows do. */
export async function checkGpt(dev: BlockDevice): Promise<GptCheck> {
  const primary = await findPrimaryGpt(dev)
  if (!primary) throw new Error('No GPT header found at LBA 1')
  const ss = primary.sectorSize
  const lastLba = Math.floor(dev.size / ss) - 1
  const backup = await readGptHeader(dev, lastLba, ss)
  const problems: string[] = []
  const p = await side(dev, primary, problems, 'Primary')
  const b = await side(dev, backup, problems, 'Backup')
  if (!p.rep.headerCrcOk) problems.push('Primary header CRC is wrong')
  if (!p.rep.entriesCrcOk) problems.push('Primary partition entries CRC is wrong')
  if (primary.myLba !== 1) problems.push(`Primary header says it is at LBA ${primary.myLba}`)
  if (primary.alternateLba !== lastLba) problems.push(`Primary header points at backup LBA ${primary.alternateLba}, but the last LBA is ${lastLba}`)
  if (primary.lastUsableLba >= lastLba) problems.push('Primary last usable LBA overlaps the backup area')
  if (!backup) problems.push(`No backup header at the last LBA (${lastLba})`)
  else {
    if (!b.rep.headerCrcOk) problems.push('Backup header CRC is wrong')
    if (!b.rep.entriesCrcOk) problems.push('Backup partition entries CRC is wrong')
    if (backup.myLba !== lastLba) problems.push(`Backup header says it is at LBA ${backup.myLba}`)
    if (backup.alternateLba !== 1) problems.push(`Backup header points at primary LBA ${backup.alternateLba}`)
    if (backup.entriesLba <= primary.lastUsableLba) problems.push('Backup entries overlap the usable area')
    if (p.entries && b.entries && !p.entries.equals(b.entries)) problems.push('Primary and backup partition entries differ')
    if (backup.firstUsableLba !== primary.firstUsableLba || backup.lastUsableLba !== primary.lastUsableLba) problems.push('Primary and backup usable ranges differ')
  }
  return { sectorSize: ss, lastLba, primary: p.rep, backup: b.rep, problems }
}

export interface GptRelocation {
  sectorSize: number
  oldBackupLba: number
  newBackupLba: number
  newBackupEntriesLba: number
  oldLastUsableLba: number
  newLastUsableLba: number
  /** True when the protective MBR's size field was updated. */
  protectiveMbrUpdated: boolean
  /** True when the stale backup header left in the middle of the disk was wiped. */
  staleBackupWiped: boolean
}

/**
 * Rebuilds the backup GPT at the end of `dev` and points the primary header at it.
 * Refuses when the primary GPT is damaged or a partition would not fit.
 */
export async function relocateBackupGpt(dev: WritableDevice): Promise<GptRelocation> {
  const primary = await findPrimaryGpt(dev)
  if (!primary) throw new Error('Not a GPT disk: no header at LBA 1')
  if (!primary.crcOk) throw new Error('The primary GPT header CRC is wrong; refusing to rewrite it')
  const ss = primary.sectorSize
  const entries = await readGptEntries(dev, primary)
  if (crc32(entries) !== primary.entriesCrc) throw new Error('The primary GPT partition entries CRC is wrong; refusing to rewrite it')

  const totalLbas = Math.floor(dev.size / ss)
  const newLast = totalLbas - 1
  const nEntrySectors = entriesSectors(primary)
  const newEntriesLba = newLast - nEntrySectors
  const newLastUsable = newEntriesLba - 1
  if (newLastUsable < primary.firstUsableLba) throw new Error('The disk is too small for a GPT')
  for (const e of usedGptEntries(primary, entries)) {
    if (e.lastLba > newLastUsable) throw new Error(`Partition entry ${e.index + 1} ends at LBA ${e.lastLba}, past the last usable LBA ${newLastUsable} of this disk`)
  }

  const oldBackupLba = primary.alternateLba
  const oldLastUsable = primary.lastUsableLba

  // Primary header: new alternate + last usable, new CRC.
  const ph = Buffer.from(primary.raw)
  ph.writeBigUInt64LE(BigInt(newLast), 32)
  ph.writeBigUInt64LE(BigInt(newLastUsable), 48)
  ph.writeUInt32LE(headerCrcOf(ph, primary.headerSize), 16)

  // Backup header: same fields, swapped self/alternate, entries just before it.
  const bh = Buffer.alloc(ss)
  ph.copy(bh, 0, 0, primary.headerSize)
  bh.writeBigUInt64LE(BigInt(newLast), 24)
  bh.writeBigUInt64LE(1n, 32)
  bh.writeBigUInt64LE(BigInt(newEntriesLba), 72)
  bh.writeUInt32LE(headerCrcOf(bh, primary.headerSize), 16)

  const entryArea = Buffer.alloc(nEntrySectors * ss)
  entries.copy(entryArea)

  // Backup first, primary last: a crash in between leaves a primary that still matches its entries.
  await dev.write(newEntriesLba * ss, entryArea)
  await dev.write(newLast * ss, bh)
  await dev.flush()
  await dev.write(ss, ph)

  let staleBackupWiped = false
  if (oldBackupLba !== newLast && oldBackupLba > 1 && oldBackupLba <= newLastUsable) {
    // The old backup header now sits in free space; a stale "EFI PART" there confuses repair tools.
    if (await readGptHeader(dev, oldBackupLba, ss)) {
      await dev.write(oldBackupLba * ss, Buffer.alloc(ss))
      staleBackupWiped = true
    }
  }

  let protectiveMbrUpdated = false
  const mbr = Buffer.from(await dev.read(0, 512))
  if (mbr.length === 512 && mbr[510] === 0x55 && mbr[511] === 0xaa) {
    for (let i = 0; i < 4; i++) {
      const o = 446 + 16 * i
      if (mbr[o + 4] !== 0xee) continue
      const want = Math.min(newLast, 0xffffffff)
      if (mbr.readUInt32LE(o + 12) !== want) {
        mbr.writeUInt32LE(want, o + 12)
        await dev.write(0, mbr)
        protectiveMbrUpdated = true
      }
      break
    }
  }
  await dev.flush()
  return { sectorSize: ss, oldBackupLba, newBackupLba: newLast, newBackupEntriesLba: newEntriesLba, oldLastUsableLba: oldLastUsable, newLastUsableLba: newLastUsable, protectiveMbrUpdated, staleBackupWiped }
}
