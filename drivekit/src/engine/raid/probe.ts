// Recognises what an assembled array holds, and scores how plausible a guessed assembly is by
// checking file system structures that live at several places on the volume. A wrong member
// order or chunk size moves those structures, so their checks fail.

import type { FsKind } from '../../shared/types'
import { SliceDevice, type BlockDevice } from '../device'
import { parseExfatBoot } from '../fs/exfat'
import { detectFsFromBoot } from '../fs/detect'
import { parseFatBoot } from '../fs/fat'
import { readLayout } from '../partitions'
import { ExtError, ExtVolume, parseExtSuperblock, type ExtKind } from './ext'
import { LvmError, openLogicalVolumes, openPhysicalVolume, type PhysicalVolume } from './lvm'
import { readMdSuperblocks } from './md'

export type VolumeKind = FsKind | ExtKind | 'btrfs' | 'lvm' | 'md'

export interface VolumeSummary {
  index: number
  offset: number
  size: number
  kind: VolumeKind | null
  label?: string
  /** True when DriveKit can list this volume's files here (ext2/3/4). */
  browsable: boolean
  notes: string[]
  /** Set for an LVM logical volume; `offset` is then 0 and the volume is not a slice of the array. */
  lv?: { vg: string; name: string }
}

export interface ArraySummary {
  size: number
  scheme: 'mbr' | 'gpt' | 'none'
  volumes: VolumeSummary[]
}

const DEEP_SCAN = 'Export the volume as an image, then open it in Data Recovery (Open disk image) and run Deep Scan.'

export function isBtrfs(b64k: Buffer): boolean {
  // Btrfs superblock: 64 KiB in, magic "_BHRfS_M" at byte 0x40 of it.
  return b64k.length >= 0x10048 && b64k.toString('latin1', 0x10040, 0x10048) === '_BHRfS_M'
}

export function isLvm(b: Buffer): boolean {
  // LVM2 physical volume label: "LABELONE" in one of the first four sectors (normally sector 1).
  for (let s = 0; s < 4; s++) if (b.length >= s * 512 + 32 && b.toString('latin1', s * 512, s * 512 + 8) === 'LABELONE' && b.toString('latin1', s * 512 + 24, s * 512 + 32) === 'LVM2 001') return true
  return false
}

async function head(dev: BlockDevice): Promise<Buffer> {
  return dev.read(0, Math.min(dev.size, 0x10048))
}

/** What one volume (a partition, or the whole array when it has no table) contains. */
export async function identifyVolume(dev: BlockDevice): Promise<Omit<VolumeSummary, 'index' | 'offset' | 'size'>> {
  const b = await head(dev)
  const fs = detectFsFromBoot(b.subarray(0, 512))
  if (fs) {
    const quick = fs === 'ntfs' ? 'Data Recovery can Deep Scan it.' : 'Data Recovery can Quick Scan and Deep Scan it.'
    return { kind: fs, browsable: false, notes: [`${fs.toUpperCase()} volume. Export the volume as an image and open it in Data Recovery. ${quick}`] }
  }
  if (parseExtSuperblock(b.subarray(1024, 2048))) {
    try {
      const vol = await ExtVolume.open(dev)
      return {
        kind: vol.info.kind,
        label: vol.info.label || undefined,
        browsable: true,
        notes: [...vol.info.notes, 'Shows existing files only. Deleted files on ext4 cannot be listed by name; ' + DEEP_SCAN]
      }
    } catch (e) {
      if (!(e instanceof ExtError)) throw e
      return { kind: 'ext4', browsable: false, notes: [`ext superblock found but the volume can't be read: ${e.message}`] }
    }
  }
  if (isBtrfs(b)) return { kind: 'btrfs', browsable: false, notes: [`Btrfs browsing is not supported yet. ${DEEP_SCAN}`] }
  if (isLvm(b)) {
    try {
      const pv = await openPhysicalVolume(dev)
      const vg = pv?.vg
      const note = vg
        ? `LVM physical volume of volume group "${vg.name}" (used by Synology SHR and others). Its logical volumes are listed as separate volumes.`
        : 'LVM physical volume without metadata of its own; its volume group is described on another physical volume.'
      return { kind: 'lvm', browsable: false, notes: [note] }
    } catch (e) {
      if (!(e instanceof LvmError)) throw e
      return { kind: 'lvm', browsable: false, notes: [`LVM label found but the volume group can't be read: ${e.message}`] }
    }
  }
  const md = await readMdSuperblocks(dev)
  if (md.length) return { kind: 'md', browsable: false, notes: ['This volume is itself a Linux RAID member (nested md array). Export it and add it as a member to assemble the inner array.'] }
  return { kind: null, browsable: false, notes: [`No known file system here. ${DEEP_SCAN}`] }
}

export interface ArrayVolumes {
  summary: ArraySummary
  /** Volume index -> the device to read it through (a partition slice or an LVM logical volume). */
  devices: Map<number, BlockDevice>
}

/**
 * Lists the volumes of an assembled array: its partitions (or the whole array), then the logical
 * volumes of any LVM volume groups whose physical volumes are among them.
 */
export async function openArrayVolumes(dev: BlockDevice): Promise<ArrayVolumes> {
  const layout = await readLayout(dev)
  const parts = layout.partitions.length ? layout.partitions : [{ index: 1, offset: 0, size: dev.size }]
  const volumes: VolumeSummary[] = []
  const devices = new Map<number, BlockDevice>()
  const pvs: PhysicalVolume[] = []
  for (const p of parts) {
    const slice = new SliceDevice(dev, p.offset, p.size)
    const v: VolumeSummary = { index: p.index, offset: p.offset, size: p.size, ...(await identifyVolume(slice)) }
    volumes.push(v)
    devices.set(p.index, slice)
    if (v.kind !== 'lvm') continue
    try {
      const pv = await openPhysicalVolume(slice)
      if (pv) pvs.push(pv)
    } catch (e) {
      // identifyVolume already put this error in the volume's notes.
      if (!(e instanceof LvmError)) throw e
    }
  }
  let next = Math.max(0, ...volumes.map((v) => v.index)) + 1
  for (const entry of openLogicalVolumes(pvs)) {
    const index = next++
    const what = `Logical volume ${entry.vg}/${entry.lv.name} (${entry.lv.kind || 'empty'}, ${entry.lv.segments.length || 'no'} readable segment(s)).`
    const base = { index, offset: 0, size: entry.lv.size, lv: { vg: entry.vg, name: entry.lv.name } }
    if (!entry.dev) {
      volumes.push({ ...base, kind: null, browsable: false, notes: [what, `It can't be read: ${entry.problem}`] })
      continue
    }
    const id = await identifyVolume(entry.dev)
    volumes.push({ ...base, ...id, notes: [what, ...id.notes] })
    devices.set(index, entry.dev)
  }
  return { summary: { size: dev.size, scheme: layout.scheme, volumes }, devices }
}

export async function summarizeArray(dev: BlockDevice): Promise<ArraySummary> {
  return (await openArrayVolumes(dev)).summary
}

// ------------------------------------------------------------------ scoring

export interface Evidence {
  score: number
  evidence: string[]
}

async function scoreFat(dev: BlockDevice, s0: Buffer, ev: Evidence): Promise<void> {
  const g = parseFatBoot(s0)
  if (!g) return
  ev.score += 10
  ev.evidence.push(`FAT${g.type} boot sector at the start`)
  if (g.nfats < 2) return
  // Both FAT copies must match; wrong striping puts different chunks under them.
  const len = Math.min(g.fatSize * g.bps, 256 * 1024)
  const a = await dev.read(g.reserved * g.bps, len)
  const b = await dev.read((g.reserved + g.fatSize) * g.bps, len)
  if (a.length === len && a.equals(b) && a.subarray(12).some((x) => x !== 0)) {
    ev.score += 25
    ev.evidence.push('both FAT copies match')
  } else if (a.length === len && !a.equals(b)) {
    ev.score -= 10
    ev.evidence.push('FAT copies differ')
  }
}

async function scoreNtfs(dev: BlockDevice, s0: Buffer, ev: Evidence): Promise<void> {
  ev.score += 10
  ev.evidence.push('NTFS boot sector at the start')
  const bps = s0.readUInt16LE(11)
  const cluster = bps * s0[13]!
  const mft = Number(s0.readBigUInt64LE(48)) * cluster
  const rec = Number.isSafeInteger(mft) ? await dev.read(mft, 4) : Buffer.alloc(0)
  if (rec.toString('latin1') === 'FILE') {
    ev.score += 20
    ev.evidence.push('$MFT found where the boot sector says')
  }
  const total = Number(s0.readBigUInt64LE(40)) * bps
  const backup = Number.isSafeInteger(total) ? await dev.read(total, 512) : Buffer.alloc(0)
  if (backup.length === 512 && backup.equals(s0.subarray(0, 512))) {
    ev.score += 15
    ev.evidence.push('backup NTFS boot sector matches')
  }
}

async function scoreExt(dev: BlockDevice, ev: Evidence): Promise<void> {
  ev.score += 10
  ev.evidence.push('ext superblock at 1 KiB')
  let vol: ExtVolume
  try {
    vol = await ExtVolume.open(dev)
  } catch (e) {
    if (!(e instanceof ExtError)) throw e
    ev.evidence.push(`ext volume unreadable: ${e.message}`)
    return
  }
  const info = vol.info
  // Backup superblocks sit at the start of groups 1, 3, 5, ... far from the primary.
  let backups = 0
  for (let g = 1; g < info.groupCount && backups < 2; g++) {
    if (!vol.groupHasSuper(g)) continue
    const at = vol.groupFirstBlock(g) * info.blockSize
    const sb = parseExtSuperblock(await dev.read(at, 1024))
    if (sb && sb.uuid === info.uuid) {
      ev.score += 15
      backups++
    } else {
      ev.score -= 5
      ev.evidence.push(`no backup superblock in group ${g}`)
      break
    }
  }
  if (backups) ev.evidence.push(`${backups} backup superblock(s) match`)
  try {
    const root = await vol.inode(2)
    if (root.type !== 'dir') {
      ev.evidence.push('root inode is not a folder')
      return
    }
    const { entries, problems } = await vol.dirEntries(root)
    const dot = entries.find((e) => e.name === '.')
    const dotdot = entries.find((e) => e.name === '..')
    if (dot?.ino !== 2 || dotdot?.ino !== 2) {
      ev.evidence.push('root folder is damaged')
      return
    }
    ev.score += 20
    let good = 0
    let subdirs = 0
    let files = 0
    let mapped = 0
    let bad = 0
    for (const e of entries.slice(0, 64)) {
      if (e.name === '.' || e.name === '..') continue
      const ino = await vol.inode(e.ino)
      const expect = ExtVolume.direntType(e.ftype)
      if (ino.type === 'other' || (expect && expect !== ino.type)) {
        // A name whose inode doesn't match is a sign that part of the volume came from the wrong place.
        bad++
        continue
      }
      good++
      // Extent trees and indirect blocks live elsewhere on the volume, so walking them tests more stripes.
      if (ino.type === 'file' && files < 32) {
        files++
        try {
          await vol.fileExtents(ino)
          mapped++
        } catch (err) {
          if (!(err instanceof ExtError)) throw err
          ev.score -= 2
        }
      }
      if (ino.type === 'dir' && subdirs < 16) {
        const sub = await vol.dirEntries(ino)
        if (sub.entries[0]?.name === '.' && sub.entries[0].ino === e.ino && sub.entries[1]?.name === '..' && sub.entries[1].ino === 2) {
          ev.score += 6
          subdirs++
        }
      }
    }
    ev.score += Math.min(good, 20) + Math.min(mapped, 20) * 2 - bad * 4 - problems.length * 3
    ev.evidence.push(`root folder readable: ${good} valid entries${bad ? `, ${bad} that don't match their inode` : ''}, ${subdirs} subfolder(s) and ${mapped} of ${files} file maps check out`)
  } catch (e) {
    if (!(e instanceof ExtError)) throw e
    ev.evidence.push(`ext folders unreadable: ${e.message}`)
  }
}

async function scoreFs(dev: BlockDevice, ev: Evidence): Promise<boolean> {
  const b = await head(dev)
  const s0 = b.subarray(0, 512)
  const fs = detectFsFromBoot(s0)
  if (fs === 'ntfs') await scoreNtfs(dev, s0, ev)
  else if (fs === 'exfat') {
    const g = parseExfatBoot(s0)!
    ev.score += 10
    ev.evidence.push('exFAT boot sector at the start')
    const fat = await dev.read(g.fatOffset, 4)
    if (fat.length === 4 && fat.readUInt32LE(0) === 0xfffffff8) {
      ev.score += 10
      ev.evidence.push('exFAT FAT found')
    }
  } else if (fs) await scoreFat(dev, s0, ev)
  else if (parseExtSuperblock(b.subarray(1024, 2048))) await scoreExt(dev, ev)
  else if (isBtrfs(b)) {
    ev.score += 10
    ev.evidence.push('Btrfs superblock at 64 KiB')
  } else if (isLvm(b)) {
    ev.score += 10
    ev.evidence.push('LVM label at the start')
  } else return false
  return true
}

/** Plausibility of `dev` as an assembled volume. Higher is better; 0 means nothing recognisable. */
export async function scoreVolume(dev: BlockDevice): Promise<Evidence> {
  const ev: Evidence = { score: 0, evidence: [] }
  if (await scoreFs(dev, ev)) return ev
  const layout = await readLayout(dev)
  if (layout.scheme === 'none' || !layout.partitions.length) return ev
  ev.score += layout.scheme === 'gpt' ? 10 : 5
  ev.evidence.push(`${layout.scheme.toUpperCase()} partition table with ${layout.partitions.length} partition(s)`)
  for (const p of layout.partitions.slice(0, 8)) {
    const sub: Evidence = { score: 0, evidence: [] }
    await scoreFs(new SliceDevice(dev, p.offset, p.size), sub)
    ev.score += sub.score
    for (const e of sub.evidence) ev.evidence.push(`partition ${p.index}: ${e}`)
  }
  return ev
}
