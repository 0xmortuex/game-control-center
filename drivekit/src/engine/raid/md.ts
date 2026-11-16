// Linux md (mdadm) superblock reader, read-only.
//   v0.90: 4 KiB block at the last 64 KiB-aligned 64 KiB of the device, data starts at 0.
//   v1.0: at the end (sectors - 16, rounded down to a multiple of 8), v1.1: at 0, v1.2: at 4 KiB. Data offset is in the superblock.
// Field offsets follow include/uapi/linux/raid/md_p.h.

import type { BlockDevice } from '../device'

export const MD_MAGIC = 0xa92b4efc
/** Most member slots an md superblock may claim. Real arrays are far smaller; anything above is damage or hostile. */
export const MAX_MEMBERS = 32
/** Largest dev_roles table a v1 superblock may have (the kernel's own limit for a 4 KiB superblock). */
const MAX_DEV = 1920

export interface MdInfo {
  version: '0.90' | '1.0' | '1.1' | '1.2'
  /** Byte offset of the superblock on the device. */
  at: number
  uuid: string
  name: string
  /** md level: -1 linear, 0, 1, 4, 5, 6, 10. */
  level: number
  /** md layout number (0..3 for RAID 5). */
  layout: number
  /** Bytes. */
  chunk: number
  raidDisks: number
  /** Slot of this device in the array, or null for a spare / faulty device. */
  role: number | null
  /** Bytes from the start of the device (as given to this reader) to the array data. */
  dataOffset: number
  /** Bytes of array data on this device, when the superblock says. */
  dataSize: number | undefined
  events: number
  checksumOk: boolean | undefined
}

function hex(b: Buffer): string {
  return b.toString('hex').replace(/^(.{8})(.{8})(.{8})(.{8})$/, '$1:$2:$3:$4')
}

function u64(b: Buffer, o: number): number {
  const v = b.readBigUInt64LE(o)
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`md superblock value too large at byte ${o}`)
  return Number(v)
}

/** calc_sb_1_csum: 32-bit words of the first 256 + 2 * max_dev bytes with sb_csum treated as 0, folded to 32 bits. */
export function md1Checksum(sb: Buffer): number {
  const maxDev = sb.readUInt32LE(220)
  let size = 256 + maxDev * 2
  let sum = 0
  let o = 0
  for (; size >= 4; size -= 4, o += 4) sum += o === 216 ? 0 : sb.readUInt32LE(o)
  if (size === 2) sum += sb.readUInt16LE(o)
  // Same folding as the kernel: low 32 bits plus the carry above them.
  return ((sum % 0x100000000) + Math.floor(sum / 0x100000000)) >>> 0
}

function parseV1(sb: Buffer, at: number, version: '1.0' | '1.1' | '1.2'): MdInfo | null {
  if (sb.length < 256 || sb.readUInt32LE(0) !== MD_MAGIC || sb.readUInt32LE(4) !== 1) return null
  const maxDev = sb.readUInt32LE(220)
  if (maxDev > MAX_DEV) return null
  const raidDisks = sb.readUInt32LE(92)
  if (raidDisks === 0 || raidDisks > MAX_MEMBERS) return null
  const devNumber = sb.readUInt32LE(160)
  let role: number | null = null
  if (devNumber < maxDev && 256 + maxDev * 2 <= sb.length) {
    const r = sb.readUInt16LE(256 + devNumber * 2)
    // 0xfffe faulty, 0xffff spare. Any other role must be a slot of the array.
    if (r < 0xfffe && r >= raidDisks) return null
    role = r >= 0xfffe ? null : r
  }
  const usedSize = u64(sb, 80)
  const dataSize = u64(sb, 136)
  return {
    version,
    at,
    uuid: hex(sb.subarray(16, 32)),
    name: sb.toString('utf8', 32, 64).replace(/\0.*$/s, ''),
    level: sb.readInt32LE(72),
    layout: sb.readUInt32LE(76),
    chunk: sb.readUInt32LE(88) * 512,
    raidDisks,
    role,
    dataOffset: u64(sb, 128) * 512,
    // `size` is what the array uses of each member; data_size is the whole data area.
    dataSize: (usedSize || dataSize) * 512 || undefined,
    events: u64(sb, 200),
    checksumOk: 256 + maxDev * 2 <= sb.length ? md1Checksum(sb) === sb.readUInt32LE(216) : undefined
  }
}

function parseV090(sb: Buffer, at: number): MdInfo | null {
  if (sb.length < 4096 || sb.readUInt32LE(0) !== MD_MAGIC || sb.readUInt32LE(4) !== 0 || sb.readUInt32LE(8) !== 90) return null
  const w = (i: number) => sb.readUInt32LE(i * 4)
  const uuid = Buffer.alloc(16)
  uuid.writeUInt32LE(w(5), 0)
  uuid.writeUInt32LE(w(13), 4)
  uuid.writeUInt32LE(w(14), 8)
  uuid.writeUInt32LE(w(15), 12)
  // this_disk descriptor starts at word 992: number, major, minor, raid_disk, state.
  const raidDisk = w(995)
  const state = w(996)
  const faulty = (state & 1) !== 0
  const raidDisks = w(10)
  if (raidDisks === 0 || raidDisks > MAX_MEMBERS) return null
  // In v0.90 a spare's descriptor holds a slot number at or past raid_disks, so such a role means spare, but
  // a number past the 27 descriptors a v0.90 superblock can hold is damage.
  if (raidDisk >= 27) return null
  return {
    version: '0.90',
    at,
    uuid: hex(uuid),
    name: '',
    level: sb.readInt32LE(7 * 4),
    layout: w(64),
    chunk: w(65),
    raidDisks,
    role: !faulty && raidDisk < raidDisks ? raidDisk : null,
    dataOffset: 0,
    dataSize: w(8) ? w(8) * 1024 : undefined,
    // Little-endian hosts store events_lo (word 39) before events_hi (word 40).
    events: w(40) * 0x100000000 + w(39),
    checksumOk: undefined
  }
}

/** All md superblocks found on `dev` (usually zero or one). Offsets are relative to `dev`. */
export async function readMdSuperblocks(dev: BlockDevice): Promise<MdInfo[]> {
  const out: MdInfo[] = []
  const sectors = Math.floor(dev.size / 512)
  const tryV1 = async (at: number, version: '1.0' | '1.1' | '1.2') => {
    if (at < 0 || at + 4096 > dev.size) return
    const info = parseV1(await dev.read(at, 4096), at, version)
    if (info) out.push(info)
  }
  await tryV1(4096, '1.2')
  await tryV1(0, '1.1')
  // Plain arithmetic, not `& ~7`: bitwise operators truncate to 32 bits, which breaks members of 1 TiB and more.
  if (sectors >= 24) await tryV1(Math.floor((sectors - 16) / 8) * 8 * 512, '1.0')
  if (dev.size >= 128 * 1024) {
    const at = (Math.floor(dev.size / 65536) - 1) * 65536
    const info = parseV090(await dev.read(at, 4096), at)
    if (info) out.push(info)
  }
  return out
}

export function mdLevelName(level: number): string {
  return level === -1 ? 'linear' : `raid${level}`
}
