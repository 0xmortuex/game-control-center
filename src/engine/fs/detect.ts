import type { FsKind } from '../../shared/types'
import type { BlockDevice } from '../device'
import { parseExfatBoot, scanExfat } from './exfat'
import { parseFatBoot, scanFat } from './fat'
import { looksLikeHfsPlus, scanHfsPlus } from './hfsplus'
import type { QuickScanOptions, QuickScanSummary } from './common'

export function detectFsFromBoot(b: Buffer): FsKind | null {
  if (b.length >= 11 && b.toString('latin1', 3, 11) === 'NTFS    ') return 'ntfs'
  if (parseExfatBoot(b)) return 'exfat'
  const fat = parseFatBoot(b)
  if (fat) return `fat${fat.type}` as FsKind
  return null
}

export async function detectFs(dev: BlockDevice): Promise<FsKind | null> {
  const b = await dev.read(0, 1536)
  return detectFsFromBoot(b.subarray(0, 512)) ?? (looksLikeHfsPlus(b) ? 'hfsplus' : null)
}

/** File systems Quick Scan can read. */
export function quickScanSupported(fs: FsKind | null): boolean {
  return fs === 'exfat' || fs === 'fat12' || fs === 'fat16' || fs === 'fat32' || fs === 'hfsplus'
}

export class UnsupportedFsError extends Error {}

/** Runs Quick Scan on a single volume. */
export async function quickScan(dev: BlockDevice, opts: QuickScanOptions): Promise<QuickScanSummary> {
  const fs = await detectFs(dev)
  if (fs === 'exfat') return scanExfat(dev, opts)
  if (fs === 'fat12' || fs === 'fat16' || fs === 'fat32') return scanFat(dev, opts)
  if (fs === 'hfsplus') return scanHfsPlus(dev, opts)
  if (fs === 'ntfs') throw new UnsupportedFsError('Quick Scan does not support NTFS yet. Use Deep Scan for this partition.')
  throw new UnsupportedFsError('No FAT or exFAT file system found here. Use Deep Scan.')
}
