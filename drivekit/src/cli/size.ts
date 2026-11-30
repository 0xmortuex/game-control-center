// Works out how big a raw disk or volume is without any IOCTL.
//
// Windows reports size 0 for \\.\PhysicalDriveN, and the IOCTL that asks the driver needs native
// code, which the rescue tool can't ship (it is plain Node on WinPE). So the size comes from the
// data itself:
//   - GPT: the primary header names the backup header's LBA, which is the disk's last sector. Exact.
//   - A volume (\\.\E:) or a stick with no partition table: the file system's boot sector gives
//     the volume length. Exact for the file system; slack after it is not counted.
//   - MBR: the end of the last partition. A lower bound: unpartitioned space at the end is missed.
// Anything else needs --disk-size. Every number is checked before it is trusted.

import type { BlockDevice } from '../engine/device'
import { detectFsFromBoot } from '../engine/fs/detect'
import { readLayout } from '../engine/partitions'

export interface SizeGuess {
  size: number
  exact: boolean
  how: string
}

/** Big enough for any disk, small enough that aligned reads stay safe integers. */
export const PROVISIONAL_SIZE = Math.floor(Number.MAX_SAFE_INTEGER / 65536) * 65536

/** Volume length from an NTFS, exFAT or FAT boot sector, or null. */
export function volumeSizeFromBoot(b: Buffer): number | null {
  if (b.length < 512 || b[510] !== 0x55 || b[511] !== 0xaa) return null
  if (b.toString('latin1', 3, 11) === 'NTFS    ') {
    const bps = b.readUInt16LE(11)
    const total = Number(b.readBigUInt64LE(0x28))
    // NTFS counts every sector except the backup boot sector at the very end.
    return validBps(bps) && total > 0 ? safe((total + 1) * bps) : null
  }
  if (b.toString('latin1', 3, 11) === 'EXFAT   ') {
    const shift = b[108]!
    const len = Number(b.readBigUInt64LE(72))
    return shift >= 9 && shift <= 12 && len > 0 ? safe(len * 2 ** shift) : null
  }
  const bps = b.readUInt16LE(11)
  const spc = b[13]!
  if (!validBps(bps) || spc === 0 || (spc & (spc - 1)) !== 0 || b[16] === 0) return null
  const total = b.readUInt16LE(19) || b.readUInt32LE(32)
  return total > 0 ? safe(total * bps) : null
}

function validBps(n: number): boolean {
  return n >= 512 && n <= 4096 && (n & (n - 1)) === 0
}

function safe(n: number): number | null {
  return Number.isSafeInteger(n) && n > 0 ? n : null
}

/** `dev` must have been opened with PROVISIONAL_SIZE (or any size at least as big as the disk). */
export async function discoverSize(dev: BlockDevice, sectorSize = 512): Promise<SizeGuess> {
  const s0 = await dev.read(0, 512)
  // Same test readLayout uses, so an MBR's boot code is never mistaken for a FAT boot sector.
  const fsSize = detectFsFromBoot(s0) ? volumeSizeFromBoot(s0) : null
  if (fsSize) return { size: fsSize, exact: true, how: 'file system boot sector' }
  if (s0.length === 512 && s0[510] === 0x55 && s0[511] === 0xaa) {
    const protective = [0, 1, 2, 3].some((i) => s0[446 + 16 * i + 4] === 0xee)
    if (protective) {
      for (const ss of [...new Set([sectorSize, 512, 4096])]) {
        const h = await dev.read(ss, 92)
        if (h.length < 92 || h.toString('latin1', 0, 8) !== 'EFI PART') continue
        const alt = Number(h.readBigUInt64LE(32))
        const lastUsable = Number(h.readBigUInt64LE(48))
        const size = safe((alt + 1) * ss)
        if (size && alt > lastUsable) return { size, exact: true, how: 'GPT backup header location' }
      }
    }
    const layout = await readLayout(dev)
    const end = Math.max(0, ...layout.partitions.map((p) => p.offset + p.size))
    if (end > 0) return { size: end, exact: false, how: 'end of the last partition (unpartitioned space at the end is not counted)' }
  }
  throw new Error(`Can't tell the size of ${dev.path}: no partition table or file system at its start. Pass --disk-size <bytes>.`)
}
