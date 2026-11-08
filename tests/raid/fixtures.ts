// Synthetic fixtures for the RAID module: ext2/ext4 images built from the on-disk format spec,
// md superblocks, and member splitters written independently of the engine (RAID 5 placement is
// taken from the md layout diagrams, not from the engine's formula).

import { md1Checksum } from '../../src/engine/raid/md'

/** Deterministic noise so free space never looks like valid metadata or zeros. */
export function noise(len: number, seed: number): Buffer {
  const b = Buffer.alloc(len)
  let x = seed >>> 0 || 1
  for (let i = 0; i < len; i++) {
    x ^= x << 13
    x >>>= 0
    x ^= x >>> 17
    x ^= x << 5
    x >>>= 0
    b[i] = x & 0xff
  }
  return b
}

// ------------------------------------------------------------------ ext

export function dirent(ino: number, name: string, type: number, recLen: number, typed = true): Buffer {
  const b = Buffer.alloc(recLen)
  b.writeUInt32LE(ino, 0)
  b.writeUInt16LE(recLen, 4)
  const n = Buffer.from(name, 'utf8')
  if (typed) {
    b[6] = n.length
    b[7] = type
  } else {
    b.writeUInt16LE(n.length, 6)
  }
  n.copy(b, 8)
  return b
}

/** A directory block; the last entry's rec_len runs to the end of the block. */
export function dirBlock(bs: number, entries: [number, string, number][], typed = true): Buffer {
  const parts: Buffer[] = []
  let used = 0
  entries.forEach(([ino, name, type], i) => {
    const min = (8 + Buffer.byteLength(name) + 3) & ~3
    const len = i === entries.length - 1 ? bs - used : min
    parts.push(dirent(ino, name, type, len, typed))
    used += len
  })
  return Buffer.concat(parts)
}

export function extentHeader(entries: number, max: number, depth: number): Buffer {
  const b = Buffer.alloc(12)
  b.writeUInt16LE(0xf30a, 0)
  b.writeUInt16LE(entries, 2)
  b.writeUInt16LE(max, 4)
  b.writeUInt16LE(depth, 6)
  return b
}

export function extentLeaf(lblk: number, len: number, pblk: number): Buffer {
  const b = Buffer.alloc(12)
  b.writeUInt32LE(lblk, 0)
  b.writeUInt16LE(len, 4)
  b.writeUInt16LE(Math.floor(pblk / 0x100000000), 6)
  b.writeUInt32LE(pblk % 0x100000000, 8)
  return b
}

export function extentIndex(lblk: number, leaf: number): Buffer {
  const b = Buffer.alloc(12)
  b.writeUInt32LE(lblk, 0)
  b.writeUInt32LE(leaf % 0x100000000, 4)
  b.writeUInt16LE(Math.floor(leaf / 0x100000000), 8)
  return b
}

interface InodeSpec {
  mode: number
  size: number
  mtime?: number
  flags?: number
  links?: number
  block: Buffer
}

interface ExtLayout {
  bs: number
  blocks: number
  inodes: number
  inodeSize: number
  firstDataBlock: number
  descSize: number
  gdtBlock: number
  inodeTable: number
  incompat: number
  roCompat: number
  compat: number
}

class ExtBuilder {
  img: Buffer
  l: ExtLayout
  constructor(l: ExtLayout, seed: number) {
    this.l = l
    this.img = noise(l.bs * l.blocks, seed)
    // Boot block, superblock, GDT, bitmaps and inode table start out zeroed, like mkfs leaves them.
    const itBlocks = (l.inodes * l.inodeSize) / l.bs
    this.img.fill(0, 0, (l.inodeTable + itBlocks) * l.bs)
    const sb = Buffer.alloc(1024)
    sb.writeUInt32LE(l.inodes, 0)
    sb.writeUInt32LE(l.blocks, 4)
    sb.writeUInt32LE(l.firstDataBlock, 20)
    const log = Math.log2(l.bs / 1024)
    sb.writeUInt32LE(log, 24)
    sb.writeUInt32LE(log, 28)
    sb.writeUInt32LE(l.bs * 8, 32)
    sb.writeUInt32LE(l.bs * 8, 36)
    sb.writeUInt32LE(l.inodes, 40)
    sb.writeUInt16LE(0xef53, 56)
    sb.writeUInt16LE(1, 58)
    sb.writeUInt32LE(1, 76)
    sb.writeUInt32LE(11, 84)
    sb.writeUInt16LE(l.inodeSize, 88)
    sb.writeUInt32LE(l.compat, 92)
    sb.writeUInt32LE(l.incompat, 96)
    sb.writeUInt32LE(l.roCompat, 100)
    Buffer.from('0123456789abcdef0123456789abcdef', 'hex').copy(sb, 104)
    sb.write('nasvol', 120, 'latin1')
    if (l.descSize === 64) sb.writeUInt16LE(64, 254)
    sb.copy(this.img, 1024)
    const gd = Buffer.alloc(l.descSize)
    gd.writeUInt32LE(l.inodeTable - 2, 0)
    gd.writeUInt32LE(l.inodeTable - 1, 4)
    gd.writeUInt32LE(l.inodeTable, 8)
    gd.copy(this.img, l.gdtBlock * l.bs)
  }
  inode(ino: number, s: InodeSpec): void {
    const b = Buffer.alloc(this.l.inodeSize)
    b.writeUInt16LE(s.mode, 0)
    b.writeUInt32LE(s.size % 0x100000000, 4)
    b.writeUInt32LE(s.mtime ?? 1700000000, 16)
    b.writeUInt16LE(s.links ?? 1, 26)
    b.writeUInt32LE(s.flags ?? 0, 32)
    s.block.copy(b, 40, 0, 60)
    b.writeUInt32LE(Math.floor(s.size / 0x100000000), 108)
    b.copy(this.img, this.l.inodeTable * this.l.bs + (ino - 1) * this.l.inodeSize)
  }
  block(n: number, data: Buffer): void {
    if (data.length > this.l.bs) throw new Error('block data too long')
    this.img.fill(0, n * this.l.bs, (n + 1) * this.l.bs)
    data.copy(this.img, n * this.l.bs)
  }
}

const S_IFDIR = 0x41ed
const S_IFREG = 0x81a4
const S_IFLNK = 0xa1ff
const FL_EXTENTS = 0x80000

export function pat(len: number, seed: number): Buffer {
  const b = Buffer.alloc(len)
  for (let i = 0; i < len; i++) b[i] = (i * 13 + seed * 101 + (i >> 8)) & 0xff
  return b
}

function iblock(...parts: Buffer[]): Buffer {
  const b = Buffer.alloc(60)
  Buffer.concat(parts).copy(b)
  return b
}

function extentsBlock(...extents: [number, number, number][]): Buffer {
  return iblock(extentHeader(extents.length, 4, 0), ...extents.map(([l, n, p]) => extentLeaf(l, n, p)))
}

export interface ExtFixture {
  img: Buffer
  /** Expected contents by path. */
  files: Record<string, Buffer>
}

/**
 * ext4, 4 KiB blocks, 512 blocks (2 MiB), one group, 64-bit descriptors, extents, filetype.
 *   /hello.txt     one extent
 *   /big.bin       extent tree of depth 1 (index in the inode, leaf in block 70) with a hole at block 5
 *   /zeros.bin     an unwritten (uninitialised) extent over noise: must read as zeros
 *   /docs/note.md  file inside a subdirectory
 *   /link          fast symlink
 *   /lost+found
 */
export function makeExt4(seed = 7, shares = 0): ExtFixture {
  const bs = 4096
  const e = new ExtBuilder({ bs, blocks: 512, inodes: 128, inodeSize: 256, firstDataBlock: 0, descSize: 64, gdtBlock: 1, inodeTable: 4, incompat: 0x2 | 0x40 | 0x80, roCompat: 0x1, compat: 0 }, seed)
  const files: Record<string, Buffer> = {}
  e.inode(2, { mode: S_IFDIR, size: bs, flags: FL_EXTENTS, links: 4, block: extentsBlock([0, 1, 40]) })
  // Optional share folders spread over the volume, like the many folders of a real NAS volume.
  const shareEntries: [number, string, number][] = []
  for (let i = 0; i < shares; i++) {
    const ino = 20 + i
    const blk = 140 + i * 29
    shareEntries.push([ino, `share${i}`, 2])
    e.inode(ino, { mode: S_IFDIR, size: bs, flags: FL_EXTENTS, links: 2, block: extentsBlock([0, 1, blk]) })
    e.block(blk, dirBlock(bs, [[ino, '.', 2], [2, '..', 2]]))
  }
  e.block(40, dirBlock(bs, [[2, '.', 2], [2, '..', 2], [11, 'lost+found', 2], [12, 'hello.txt', 1], [13, 'docs', 2], [16, 'big.bin', 1], [17, 'zeros.bin', 1], [15, 'link', 7], ...shareEntries]))
  e.inode(11, { mode: S_IFDIR, size: bs, flags: FL_EXTENTS, links: 2, block: extentsBlock([0, 1, 50]) })
  e.block(50, dirBlock(bs, [[11, '.', 2], [2, '..', 2]]))
  files['/hello.txt'] = Buffer.from('Hello, RAID!\n')
  e.inode(12, { mode: S_IFREG, size: 13, flags: FL_EXTENTS, block: extentsBlock([0, 1, 100]), mtime: 1690000000 })
  e.block(100, files['/hello.txt'])
  e.inode(13, { mode: S_IFDIR, size: bs, flags: FL_EXTENTS, links: 2, block: extentsBlock([0, 1, 60]) })
  e.block(60, dirBlock(bs, [[13, '.', 2], [2, '..', 2], [14, 'note.md', 1]]))
  files['/docs/note.md'] = pat(3000, 3)
  e.inode(14, { mode: S_IFREG, size: 3000, flags: FL_EXTENTS, block: extentsBlock([0, 1, 130]) })
  e.block(130, files['/docs/note.md'])
  e.inode(15, { mode: S_IFLNK, size: 9, block: iblock(Buffer.from('hello.txt')) })
  // big.bin: depth-1 tree. Logical blocks 0-1 -> 120, 2-4 -> 200, 5 hole, 6-7 -> 300.
  const bigSize = 8 * bs - 100
  const big = Buffer.alloc(bigSize)
  const runs: [number, number, number][] = [[0, 2, 120], [2, 3, 200], [6, 2, 300]]
  for (const [l, n, p] of runs) {
    for (let i = 0; i < n; i++) {
      const data = pat(bs, 50 + l + i)
      e.block(p + i, data)
      data.copy(big, (l + i) * bs)
    }
  }
  files['/big.bin'] = big
  e.inode(16, { mode: S_IFREG, size: bigSize, flags: FL_EXTENTS, block: iblock(extentHeader(1, 4, 1), extentIndex(0, 70)) })
  e.block(70, Buffer.concat([extentHeader(3, (bs - 12) / 12, 0), ...runs.map(([l, n, p]) => extentLeaf(l, n, p))]))
  // zeros.bin: uninitialised extent (length + 32768) over noise.
  files['/zeros.bin'] = Buffer.alloc(8192)
  e.inode(17, { mode: S_IFREG, size: 8192, flags: FL_EXTENTS, block: extentsBlock([0, 32768 + 2, 400]) })
  return { img: e.img, files }
}

/**
 * ext2, 1 KiB blocks (first data block 1), 2048 blocks, 32-byte descriptors, block maps, no
 * filetype feature (16-bit name_len).
 *   /readme.txt  direct block
 *   /data.bin    15 blocks: 12 direct (block 5 is a hole) + 3 through the single indirect block
 *   /sub/deep.txt
 */
export function makeExt2(seed = 11): ExtFixture {
  const bs = 1024
  const e = new ExtBuilder({ bs, blocks: 2048, inodes: 64, inodeSize: 128, firstDataBlock: 1, descSize: 32, gdtBlock: 2, inodeTable: 5, incompat: 0, roCompat: 0x1, compat: 0 }, seed)
  const files: Record<string, Buffer> = {}
  const map = (...ptrs: number[]) => {
    const b = Buffer.alloc(60)
    ptrs.forEach((p, i) => b.writeUInt32LE(p, i * 4))
    return b
  }
  e.inode(2, { mode: S_IFDIR, size: bs, links: 3, block: map(20) })
  e.block(20, dirBlock(bs, [[2, '.', 0], [2, '..', 0], [12, 'readme.txt', 0], [13, 'data.bin', 0], [14, 'sub', 0]], false))
  files['/readme.txt'] = Buffer.from('ext2 says hi, 20 b.\n')
  e.inode(12, { mode: S_IFREG, size: 20, block: map(30) })
  e.block(30, files['/readme.txt'])
  const size = 15 * bs - 10
  const data = Buffer.alloc(size)
  const ptrs: number[] = []
  for (let i = 0; i < 12; i++) ptrs.push(i === 5 ? 0 : 100 + i)
  const indirect = [200, 201, 202]
  const all = [...ptrs, ...indirect]
  all.forEach((p, i) => {
    if (p === 0) return
    const d = pat(bs, 200 + i)
    e.block(p, d)
    d.copy(data, i * bs)
  })
  const ind = Buffer.alloc(bs)
  indirect.forEach((p, i) => ind.writeUInt32LE(p, i * 4))
  e.block(150, ind)
  files['/data.bin'] = data
  const blk = map(...ptrs)
  blk.writeUInt32LE(150, 48)
  e.inode(13, { mode: S_IFREG, size, block: blk })
  e.inode(14, { mode: S_IFDIR, size: bs, links: 2, block: map(40) })
  e.block(40, dirBlock(bs, [[14, '.', 0], [2, '..', 0], [15, 'deep.txt', 0]], false))
  files['/sub/deep.txt'] = Buffer.from('deep!')
  e.inode(15, { mode: S_IFREG, size: 5, block: map(41) })
  e.block(41, files['/sub/deep.txt'])
  return { img: e.img, files }
}

// ------------------------------------------------------------------ md superblocks

export interface Md1Spec {
  uuid: Buffer
  name: string
  level: number
  layout: number
  chunkSectors: number
  raidDisks: number
  dataOffsetSectors: number
  dataSizeSectors: number
  sizeSectors: number
  devNumber: number
  /** dev_roles indexed by dev_number. */
  roles: number[]
  events: number
}

/** md v1.x superblock (4 KiB) with a correct checksum. */
export function md1Superblock(s: Md1Spec, superOffsetSectors: number): Buffer {
  const b = Buffer.alloc(4096)
  b.writeUInt32LE(0xa92b4efc, 0)
  b.writeUInt32LE(1, 4)
  s.uuid.copy(b, 16)
  b.write(s.name, 32, 'utf8')
  b.writeBigUInt64LE(1700000000n, 64)
  b.writeInt32LE(s.level, 72)
  b.writeUInt32LE(s.layout, 76)
  b.writeBigUInt64LE(BigInt(s.sizeSectors), 80)
  b.writeUInt32LE(s.chunkSectors, 88)
  b.writeUInt32LE(s.raidDisks, 92)
  b.writeBigUInt64LE(BigInt(s.dataOffsetSectors), 128)
  b.writeBigUInt64LE(BigInt(s.dataSizeSectors), 136)
  b.writeBigUInt64LE(BigInt(superOffsetSectors), 144)
  b.writeUInt32LE(s.devNumber, 160)
  b.writeBigUInt64LE(BigInt(s.events), 200)
  b.writeUInt32LE(s.roles.length, 220)
  s.roles.forEach((r, i) => b.writeUInt16LE(r, 256 + i * 2))
  b.writeUInt32LE(md1Checksum(b), 216)
  return b
}

/** md v0.90 superblock: 32-bit words, this_disk descriptor at word 992. */
export function md090Superblock(o: { level: number; raidDisks: number; chunk: number; layout: number; sizeKb: number; raidDisk: number; uuid: number[] }): Buffer {
  const b = Buffer.alloc(4096)
  const w = (i: number, v: number) => b.writeUInt32LE(v >>> 0, i * 4)
  w(0, 0xa92b4efc)
  w(1, 0)
  w(2, 90)
  w(5, o.uuid[0]!)
  w(7, o.level)
  w(8, o.sizeKb)
  w(9, o.raidDisks)
  w(10, o.raidDisks)
  w(13, o.uuid[1]!)
  w(14, o.uuid[2]!)
  w(15, o.uuid[3]!)
  w(39, 5)
  w(64, o.layout)
  w(65, o.chunk)
  w(992, o.raidDisk)
  w(995, o.raidDisk)
  w(996, 6) // active + sync
  return b
}

// ------------------------------------------------------------------ splitters

/** Per-stripe placement for 4 disks, from the md layout diagrams: data index within the stripe, or 'P'. */
export const RAID5_4DISK: Record<string, string[]> = {
  'left-symmetric': ['0 1 2 P', '1 2 P 0', '2 P 0 1', 'P 0 1 2'],
  'left-asymmetric': ['0 1 2 P', '0 1 P 2', '0 P 1 2', 'P 0 1 2'],
  'right-asymmetric': ['P 0 1 2', '0 P 1 2', '0 1 P 2', '0 1 2 P'],
  'right-symmetric': ['P 0 1 2', '2 P 0 1', '1 2 P 0', '0 1 2 P']
}

export function splitRaid5x4(vol: Buffer, chunk: number, layout: string): Buffer[] {
  const table = RAID5_4DISK[layout]!.map((r) => r.split(' '))
  const stripes = Math.ceil(vol.length / (3 * chunk))
  const disks = [0, 1, 2, 3].map(() => Buffer.alloc(stripes * chunk))
  for (let s = 0; s < stripes; s++) {
    const data = [0, 1, 2].map((i) => {
      const c = Buffer.alloc(chunk)
      vol.copy(c, 0, (s * 3 + i) * chunk, Math.min(vol.length, (s * 3 + i + 1) * chunk))
      return c
    })
    const parity = Buffer.alloc(chunk)
    for (const d of data) for (let i = 0; i < chunk; i++) parity[i]! ^= d[i]!
    table[s % 4]!.forEach((cell, disk) => (cell === 'P' ? parity : data[Number(cell)]!).copy(disks[disk]!, s * chunk))
  }
  return disks
}

export function splitRaid0(vol: Buffer, chunk: number, n: number): Buffer[] {
  const per = Math.ceil(vol.length / chunk / n) * chunk
  const disks = Array.from({ length: n }, () => Buffer.alloc(per))
  for (let k = 0; k * chunk < vol.length; k++) vol.copy(disks[k % n]!, Math.floor(k / n) * chunk, k * chunk, Math.min(vol.length, (k + 1) * chunk))
  return disks
}

/** Puts `before` bytes of noise in front of each member (a data offset) and `after` bytes behind. */
export function withPadding(disks: Buffer[], before: number, after = 0, seed = 99): Buffer[] {
  return disks.map((d, i) => Buffer.concat([noise(before, seed + i), d, noise(after, seed + 50 + i)]))
}

/**
 * RAID 6 placement per stripe for 4 and 5 disks: data index within the stripe, 'P' or 'Q'. Worked out
 * by hand from the level-6 cases of raid5_compute_sector; they match the md layout diagrams.
 */
export const RAID6_TABLES: Record<number, Record<string, string[]>> = {
  4: {
    'left-symmetric': ['Q 0 1 P', '0 1 P Q', '1 P Q 0', 'P Q 0 1'],
    'left-asymmetric': ['Q 0 1 P', '0 1 P Q', '0 P Q 1', 'P Q 0 1'],
    'right-asymmetric': ['P Q 0 1', '0 P Q 1', '0 1 P Q', 'Q 0 1 P'],
    'right-symmetric': ['P Q 0 1', '1 P Q 0', '0 1 P Q', 'Q 0 1 P']
  },
  5: {
    'left-symmetric': ['Q 0 1 2 P', '0 1 2 P Q', '1 2 P Q 0', '2 P Q 0 1', 'P Q 0 1 2'],
    'left-asymmetric': ['Q 0 1 2 P', '0 1 2 P Q', '0 1 P Q 2', '0 P Q 1 2', 'P Q 0 1 2'],
    'right-asymmetric': ['P Q 0 1 2', '0 P Q 1 2', '0 1 P Q 2', '0 1 2 P Q', 'Q 0 1 2 P'],
    'right-symmetric': ['P Q 0 1 2', '2 P Q 0 1', '1 2 P Q 0', '0 1 2 P Q', 'Q 0 1 2 P']
  }
}

/** Multiply by 2 in GF(2^8) with polynomial 0x11d: the kernel's bitwise reference (raid6/int.uc). */
function gfMul2(x: number): number {
  return ((x << 1) & 0xff) ^ (x & 0x80 ? 0x1d : 0)
}

/**
 * Splits `vol` into RAID 6 members. P is the XOR of the data chunks; Q is computed the way md's
 * gen_syndrome does, by Horner's rule over the data disks in syndrome order. That order starts at
 * raid6_d0 (the disk after Q, or disk 0 when Q is the last disk) and walks the disks in turn.
 */
export function splitRaid6(vol: Buffer, chunk: number, n: number, layout: string): Buffer[] {
  const table = RAID6_TABLES[n]![layout]!.map((r) => r.split(' '))
  const d = n - 2
  const stripes = Math.ceil(vol.length / (d * chunk))
  const disks = Array.from({ length: n }, () => Buffer.alloc(stripes * chunk))
  for (let s = 0; s < stripes; s++) {
    const row = table[s % n]!
    const data = Array.from({ length: d }, (_, i) => {
      const c = Buffer.alloc(chunk)
      vol.copy(c, 0, (s * d + i) * chunk, Math.min(vol.length, (s * d + i + 1) * chunk))
      return c
    })
    const qd = row.indexOf('Q')
    const d0 = qd === n - 1 ? 0 : qd + 1
    const syndrome: Buffer[] = []
    for (let k = 0; k < n; k++) {
      const cell = row[(d0 + k) % n]!
      if (cell !== 'P' && cell !== 'Q') syndrome.push(data[Number(cell)]!)
    }
    const p = Buffer.alloc(chunk)
    const q = Buffer.alloc(chunk)
    for (let i = 0; i < chunk; i++) {
      let wp = syndrome[d - 1]![i]!
      let wq = wp
      for (let z = d - 2; z >= 0; z--) {
        wp ^= syndrome[z]![i]!
        wq = gfMul2(wq) ^ syndrome[z]![i]!
      }
      p[i] = wp
      q[i] = wq
    }
    row.forEach((cell, disk) => (cell === 'P' ? p : cell === 'Q' ? q : data[Number(cell)]!).copy(disks[disk]!, s * chunk))
  }
  return disks
}

/**
 * Splits `vol` into md RAID 10 "near" members: the chunk stream with each chunk repeated `copies`
 * times, written row by row across the `n` disks (the mdadm man page's picture of the near layout).
 */
export function splitRaid10Near(vol: Buffer, chunk: number, n: number, copies: number): Buffer[] {
  const chunks = Math.ceil(vol.length / chunk)
  const stream: number[] = []
  for (let k = 0; k < chunks; k++) for (let j = 0; j < copies; j++) stream.push(k)
  const rows = Math.ceil(stream.length / n)
  const disks = Array.from({ length: n }, () => Buffer.alloc(rows * chunk))
  stream.forEach((k, idx) => vol.copy(disks[idx % n]!, Math.floor(idx / n) * chunk, k * chunk, Math.min(vol.length, (k + 1) * chunk)))
  return disks
}
