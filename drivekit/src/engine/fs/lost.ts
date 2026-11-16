// Lost partition search: finds FAT and exFAT volumes that no partition table entry points to
// (left behind by repartitioning or reformatting), from their boot sectors. NTFS volumes are
// found too, but only listed: Quick Scan does not read NTFS.
//
// A sector only counts when it is a fully valid boot sector (the same checks readLayout uses),
// the volume fits on the device, and a backup boot sector is folded into its primary. Each
// volume's FAT and root directory are then checked, so a volume whose metadata was overwritten
// is reported as damaged instead of flooding the results with junk names. Folders below the root
// are checked the same way, and damaged ones are listed so Quick Scan's results from them are dropped.

import type { FsKind, LostVolume } from '../../shared/types'
import { SliceDevice, type BlockDevice } from '../device'
import type { QuickScanOptions, QuickScanSummary } from './common'
import { parseExfatBoot, scanExfat, type ExfatGeometry } from './exfat'
import { parseFatBoot, scanFat, type FatGeometry } from './fat'

const SECTOR = 512
const CHUNK = 8 * 1024 * 1024

export interface BootCandidate {
  offset: number
  boot: Buffer
}

interface NtfsBoot {
  bps: number
  clusterSize: number
  totalSectors: number
  mftLcn: number
}

function parseNtfsBoot(b: Buffer): NtfsBoot | null {
  if (b.length < 512 || b.toString('latin1', 3, 11) !== 'NTFS    ' || b[510] !== 0x55 || b[511] !== 0xaa) return null
  const bps = b.readUInt16LE(11)
  if (![512, 1024, 2048, 4096].includes(bps)) return null
  const spc = b[13]
  // Values above 0x80 encode clusters of 2^(256 - n) bytes (64 KiB and larger).
  let clusterSize: number
  if (spc >= 0xe1 && spc <= 0xf4) clusterSize = 2 ** (256 - spc)
  else if (spc > 0 && spc <= 0x80 && (spc & (spc - 1)) === 0) clusterSize = spc * bps
  else return null
  const totalSectors = Number(b.readBigUInt64LE(40))
  const mftLcn = Number(b.readBigUInt64LE(48))
  if (totalSectors === 0 || !Number.isSafeInteger(totalSectors * bps) || mftLcn === 0) return null
  if (mftLcn * clusterSize >= totalSectors * bps) return null
  return { bps, clusterSize, totalSectors, mftLcn }
}

// The shared parsers stay permissive on purpose: a partition the table lists is read even when its
// geometry is slightly off, since Quick Scan copes with a short FAT. A lost volume has nothing but
// its boot sector vouching for it, so it must also be self-consistent.

/** A FAT boot sector whose FATs are big enough to hold an entry for every cluster. */
function lostFatBoot(b: Buffer): FatGeometry | null {
  const g = parseFatBoot(b)
  if (!g) return null
  const fatBytes = Math.ceil(((g.clusterCount + 2) * (g.type === 12 ? 3 : g.type === 16 ? 4 : 8)) / 2)
  return g.fatSize * g.bps >= fatBytes ? g : null
}

/** An exFAT boot sector whose FAT and cluster heap lie inside the volume and agree on the cluster count. */
function lostExfatBoot(b: Buffer): ExfatGeometry | null {
  const g = parseExfatBoot(b)
  if (!g) return null
  const volBytes = Number(b.readBigUInt64LE(72)) * g.bps
  const nfats = b[110]!
  if (volBytes === 0 || !Number.isSafeInteger(volBytes) || (nfats !== 1 && nfats !== 2)) return null
  // The spec puts the FAT at sector 24 or later, the heap after every FAT, and the heap inside the volume.
  if (g.fatOffset < 24 * g.bps || g.fatLength < (g.clusterCount + 2) * 4) return null
  if (g.fatOffset + nfats * g.fatLength > g.heapOffset) return null
  if (g.clusterCount === 0 || g.heapOffset + g.clusterCount * g.clusterSize > volBytes) return null
  return g
}

/** True for a sector Quick Scan or the lost partition search can make sense of. */
function isBootSector(b: Buffer): boolean {
  return parseNtfsBoot(b) !== null || lostExfatBoot(b) !== null || lostFatBoot(b) !== null
}

/** Collects sectors that are valid FAT, exFAT or NTFS boot sectors. Feed it a device's bytes chunk by chunk. */
export class BootSectorFinder {
  readonly found: BootCandidate[] = []

  /** `buf` holds the device's bytes from `pos` (sector-aligned); sectors starting in its first `lim` bytes are checked. */
  scan(pos: number, buf: Buffer, lim = buf.length): void {
    for (let o = 0; o < lim && o + SECTOR <= buf.length; o += SECTOR) {
      if (buf[o + 510] !== 0x55 || buf[o + 511] !== 0xaa || (buf[o] !== 0xeb && buf[o] !== 0xe9)) continue
      const b = buf.subarray(o, o + SECTOR)
      if (isBootSector(b)) this.found.push({ offset: pos + o, boot: Buffer.from(b) })
    }
  }
}

interface Probe {
  kind: FsKind
  size: number
  /** Where a backup copy of the boot sector may sit, in bytes after the primary. Empty when there is none. */
  backupDeltas: number[]
  /** Boot sector bytes a backup must share with its primary. */
  key: string
  fat?: FatGeometry
  ntfs?: NtfsBoot
}

function probe(b: Buffer): Probe {
  const ntfs = parseNtfsBoot(b)
  if (ntfs) {
    // The backup sits just past the volume, or in the partition's last sector (up to a cluster later).
    const size = ntfs.totalSectors * ntfs.bps
    const backupDeltas: number[] = []
    for (let d = 0; d < Math.min(ntfs.clusterSize, 64 * 1024); d += ntfs.bps) backupDeltas.push(size + d)
    return { kind: 'ntfs', size, backupDeltas, key: b.toString('hex', 11, 80), ntfs }
  }
  const ex = lostExfatBoot(b)
  if (ex) {
    // VolumeFlags and PercentInUse (106..112) change in use, so only the fields before them are compared.
    return { kind: 'exfat', size: Number(b.readBigUInt64LE(72)) * ex.bps, backupDeltas: [12 * ex.bps], key: b.toString('hex', 64, 106) }
  }
  const fat = lostFatBoot(b)
  if (!fat) throw new Error('Not a boot sector')
  const bk = fat.type === 32 ? b.readUInt16LE(50) : 0
  const backupDeltas = bk > 0 && bk < fat.reserved ? [bk * fat.bps] : []
  return { kind: `fat${fat.type}`, size: fat.totalSectors * fat.bps, backupDeltas, key: b.toString('hex', 11, fat.type === 32 ? 90 : 62), fat }
}

async function readU32(dev: BlockDevice, offset: number): Promise<number | null> {
  const b = await dev.read(offset, 4)
  return b.length === 4 ? b.readUInt32LE(0) : null
}

/** Does the volume's first metadata structure sit where this boot sector says, for a volume starting at `start`? */
async function metadataPlausible(dev: BlockDevice, start: number, p: Probe, boot: Buffer): Promise<boolean> {
  if (p.ntfs) {
    const b = await dev.read(start + p.ntfs.mftLcn * p.ntfs.clusterSize, 4)
    return b.toString('latin1') === 'FILE'
  }
  if (p.kind === 'exfat') return (await readU32(dev, start + lostExfatBoot(boot)!.fatOffset)) === 0xfffffff8
  const g = p.fat!
  const v = await readU32(dev, start + g.reserved * g.bps)
  if (v === null) return false
  // FAT entry 0 holds the media byte with every other bit set.
  const media = boot[21]
  if (g.type === 12) return (v & 0xffffff) === (0xffff00 | media)
  if (g.type === 16) return (v & 0xffff) === (0xff00 | media)
  return (v & 0x0fffffff) === (0x0fffff00 | media)
}

const SFN_BAD = new Set([...'"*+,./:;<=>?[\\]|'].map((c) => c.charCodeAt(0)))
const LFN_BAD = new Set([...'"*/:<>?\\|'].map((c) => c.charCodeAt(0)))
const LFN_UNITS = [1, 3, 5, 7, 9, 14, 16, 18, 20, 22, 24, 28, 30]

/**
 * Checks one 32-byte FAT directory entry against the rules every FAT driver follows when writing
 * one: no control or reserved characters in names, no undefined attribute bits, well-formed long
 * name entries. Overwritten directory clusters fail this almost at once.
 */
export function fatDirentValid(e: Buffer): boolean {
  const attr = e[11]!
  if (attr === 0x0f) {
    const ord = e[0]!
    const seq = ord & 0x1f
    if (ord !== 0xe5 && ((ord & 0xa0) !== 0 || seq < 1 || seq > 20)) return false
    if (e[12] !== 0 || e.readUInt16LE(26) !== 0) return false
    for (const i of LFN_UNITS) {
      const u = e.readUInt16LE(i)
      if (u === 0x0000) break
      if (u === 0xffff) continue
      if (u < 0x20 || LFN_BAD.has(u)) return false
    }
    return true
  }
  if (attr & 0xc0) return false
  const name = e.toString('latin1', 0, 11)
  if (name === '.          ' || name === '..         ') return true
  for (let i = 0; i < 11; i++) {
    const c = e[i]!
    if (i === 0 && (c === 0xe5 || c === 0x05)) continue
    if (i === 0 && c === 0x20) return false
    if (c < 0x20 || c === 0x7f) return false
    // A volume label may contain characters a file name may not.
    if (!(attr & 0x08) && SFN_BAD.has(c)) return false
  }
  return true
}

/** Every entry of a FAT directory, up to its end marker, passes fatDirentValid. */
function fatDirValid(raw: Buffer): boolean {
  for (let off = 0; off + 32 <= raw.length; off += 32) {
    if (raw[off] === 0x00) break
    if (!fatDirentValid(raw.subarray(off, off + 32))) return false
  }
  return true
}

const EXFAT_IN_USE = new Set([0x81, 0x82, 0x83, 0x85, 0xa0, 0xa1, 0xa2, 0xc0, 0xc1])

/** Every in-use entry of an exFAT directory, up to its end marker, has a defined type. */
function exfatDirValid(raw: Buffer): boolean {
  for (let off = 0; off + 32 <= raw.length; off += 32) {
    const t = raw[off]!
    if (t === 0x00) break
    if (t & 0x80 && !EXFAT_IN_USE.has(t)) return false
  }
  return true
}

/**
 * Walks the volume's folders the way Quick Scan will and records the ones whose entries fail the
 * directory checks, so Quick Scan's results from them (and below them) can be left out. Quick Scan
 * names folders by path, so a damaged folder whose path a good folder shares makes the whole folder
 * tree untrustworthy: that is reported as damage instead.
 */
async function checkFolders(
  vol: BlockDevice,
  scan: (dev: BlockDevice, opts: QuickScanOptions) => Promise<QuickScanSummary>,
  valid: (raw: Buffer) => boolean,
  damaged: string[],
  out: LostVolume
): Promise<void> {
  const bad: string[] = []
  const good: string[] = []
  try {
    await scan(vol, {
      includeExisting: true,
      onFound: () => {},
      checkDir: (path, raw) => {
        const ok = valid(raw)
        ;(ok ? good : bad).push(path)
        return ok
      },
      // A live folder that cannot be walked is damage. Deleted folders routinely point at clusters that
      // were reused since, on healthy volumes too, so those are not counted (their entries are not reported).
      unwalkableDir: (path, deleted) => {
        if (!deleted) bad.push(path)
      }
    })
  } catch (e) {
    damaged.push(`folder tree (${(e as Error).message})`)
    return
  }
  // Folders below a damaged one are not walked, so a good path at or under a damaged one is a clash.
  if (bad.some((d) => good.some((g) => g === d || g.startsWith(`${d}/`)))) damaged.push('folder tree')
  else if (bad.length) out.damagedFolders = bad
}

function fatLabel(b: Buffer, type: number): string | undefined {
  const at = type === 32 ? 64 : 36
  if (b[at + 2] !== 0x29) return undefined
  const label = b.toString('latin1', at + 7, at + 18).trim()
  return label && label !== 'NO NAME' ? label : undefined
}

async function checkFat(dev: BlockDevice, start: number, p: Probe, boot: Buffer, out: LostVolume): Promise<void> {
  const g = p.fat!
  const damaged: string[] = []
  if (!(await metadataPlausible(dev, start, p, boot))) damaged.push('file allocation table')
  let root: Buffer | null
  if (g.type === 32) {
    root = g.rootCluster >= 2 && g.rootCluster <= g.clusterCount + 1 ? await dev.read(start + (g.firstDataSector + (g.rootCluster - 2) * g.spc) * g.bps, g.clusterSize) : null
  } else {
    root = await dev.read(start + (g.reserved + g.nfats * g.fatSize) * g.bps, g.rootEntries * 32)
  }
  if (!(root !== null && fatDirValid(root))) damaged.push('root directory')
  if (!damaged.length) await checkFolders(new BootCopyDevice(new SliceDevice(dev, start, p.size), boot), scanFat, fatDirValid, damaged, out)
  const label = fatLabel(boot, g.type)
  if (label) out.label = label
  if (damaged.length) out.damaged = damaged
}

async function checkExfat(dev: BlockDevice, start: number, p: Probe, boot: Buffer, out: LostVolume): Promise<void> {
  const g = lostExfatBoot(boot)!
  const damaged: string[] = []
  if (!(await metadataPlausible(dev, start, p, boot))) damaged.push('file allocation table')
  // The root directory always holds the allocation bitmap and up-case table entries.
  let ok = g.rootCluster >= 2 && g.rootCluster <= g.clusterCount + 1
  if (ok) {
    const root = await dev.read(start + g.heapOffset + (g.rootCluster - 2) * g.clusterSize, g.clusterSize)
    let bitmap = false
    let upcase = false
    for (let off = 0; off + 32 <= root.length; off += 32) {
      const t = root[off]!
      if (t === 0x00) break
      if (t & 0x80 && !EXFAT_IN_USE.has(t)) {
        ok = false
        break
      }
      if (t === 0x81) bitmap = true
      if (t === 0x82) upcase = true
      if (t === 0x83 && root[off + 1]! <= 11) out.label = root.toString('utf16le', off + 2, off + 2 + 2 * root[off + 1]!) || undefined
    }
    ok = ok && bitmap && upcase
  }
  if (!ok) damaged.push('root directory')
  if (!damaged.length) await checkFolders(new BootCopyDevice(new SliceDevice(dev, start, p.size), boot), scanExfat, exfatDirValid, damaged, out)
  if (damaged.length) out.damaged = damaged
}

/**
 * Turns boot sector candidates into volumes: folds backups into their primary (or uses the
 * backup when the primary is gone), drops volumes that run off the device or start where a
 * listed partition starts, and checks each volume's FAT and root directory.
 */
export async function resolveLostVolumes(dev: BlockDevice, candidates: BootCandidate[], exclude: Iterable<number> = []): Promise<LostVolume[]> {
  const sorted = [...candidates].sort((a, b) => a.offset - b.offset)
  const byOffset = new Map(sorted.map((c) => [c.offset, c]))
  const skip = new Set(exclude)
  const used = new Set<number>()
  const starts = new Set<number>()
  const out: LostVolume[] = []
  for (const c of sorted) {
    if (used.has(c.offset)) continue
    const p = probe(c.boot)
    let start = c.offset
    let bootCopy: number | undefined
    let hasBackup = false
    for (const d of p.backupDeltas) {
      const q = byOffset.get(c.offset + d)
      const qp = q && probe(q.boot)
      if (q && qp && qp.kind === p.kind && qp.key === p.key) {
        used.add(q.offset)
        hasBackup = true
      }
    }
    if (!hasBackup && p.backupDeltas.length) {
      // No copy where the backup would be: this may be the backup of a primary that was overwritten.
      const origins = p.backupDeltas.map((d) => c.offset - d).filter((o) => o >= 0)
      // The backup of a partition the table lists is not a lost volume.
      if (origins.some((o) => skip.has(o))) continue
      if (!(c.offset + p.size <= dev.size && (await metadataPlausible(dev, c.offset, p, c.boot)))) {
        for (const o of origins) {
          if (!(await metadataPlausible(dev, o, p, c.boot))) continue
          start = o
          bootCopy = c.offset - o
          break
        }
      }
    }
    if (start + p.size > dev.size || skip.has(start) || starts.has(start)) continue
    starts.add(start)
    const v: LostVolume = { offset: start, size: p.size, kind: p.kind }
    if (bootCopy !== undefined) v.bootCopy = bootCopy
    if (p.fat) await checkFat(dev, start, p, c.boot, v)
    else if (p.kind === 'exfat') await checkExfat(dev, start, p, c.boot, v)
    out.push(v)
  }
  return out
}

/** Reads the whole device looking for lost volumes. Deep Scan does the same search during its own pass. */
export async function findLostVolumes(dev: BlockDevice, opts: { exclude?: Iterable<number>; signal?: AbortSignal } = {}): Promise<LostVolume[]> {
  const finder = new BootSectorFinder()
  for (let pos = 0; pos < dev.size; pos += CHUNK) {
    opts.signal?.throwIfAborted()
    finder.scan(pos, await dev.read(pos, Math.min(CHUNK, dev.size - pos)))
  }
  return resolveLostVolumes(dev, finder.found, opts.exclude)
}

/** Reads a volume with a copy of its boot sector in place of the overwritten primary. */
export class BootCopyDevice implements BlockDevice {
  private base: BlockDevice
  private boot: Buffer

  constructor(base: BlockDevice, boot: Buffer) {
    if (boot.length !== SECTOR) throw new Error('A boot sector copy must be 512 bytes')
    this.base = base
    this.boot = boot
  }

  get path(): string {
    return this.base.path
  }

  get size(): number {
    return this.base.size
  }

  async read(offset: number, length: number): Promise<Buffer> {
    const b = await this.base.read(offset, length)
    if (offset >= SECTOR || b.length === 0) return b
    const out = Buffer.from(b)
    this.boot.copy(out, 0, offset, Math.min(SECTOR, offset + out.length))
    return out
  }

  async close(): Promise<void> {}
}
