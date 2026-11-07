// Read-only ext2/ext3/ext4 reader for NAS volumes: lists directories and maps files to byte
// extents so they can be copied out. Only existing files are listed. Recovering deleted files on
// ext4 is not supported: ext4 clears the extent data of a deleted inode, so names cannot be tied
// back to data (use Deep Scan on an exported image instead).
// On-disk format: https://www.kernel.org/doc/html/latest/filesystems/ext4/

import type { Extent } from '../../shared/types'
import type { Reader } from '../device'
import { mergeExtents, readLogical } from '../extents'

export class ExtError extends Error {}

const MAGIC = 0xef53
const INCOMPAT_COMPRESSION = 0x1
const INCOMPAT_FILETYPE = 0x2
const INCOMPAT_RECOVER = 0x4
const INCOMPAT_JOURNAL_DEV = 0x8
const INCOMPAT_META_BG = 0x10
const INCOMPAT_EXTENTS = 0x40
const INCOMPAT_64BIT = 0x80
const INCOMPAT_FLEX_BG = 0x200
const INCOMPAT_DIRDATA = 0x1000
const INCOMPAT_INLINE_DATA = 0x8000
const INCOMPAT_ENCRYPT = 0x10000
const COMPAT_HAS_JOURNAL = 0x4
const RO_COMPAT_SPARSE_SUPER = 0x1
const RO_COMPAT_EXT4 = 0x8 | 0x10 | 0x20 | 0x40 | 0x400 // huge_file, gdt_csum, dir_nlink, extra_isize, metadata_csum

const FL_EXTENTS = 0x80000
const FL_INLINE_DATA = 0x10000000

const EXT_MAGIC = 0xf30a
const MAX_DIR_BYTES = 256 * 1024 * 1024
/** Limits on what one inode's block map or extent tree may make us read and hold, so a hostile image fails fast. */
export const MAX_RUNS = 1_000_000
export const MAX_POINTER_BLOCKS = 100_000
export const MAX_EXTENT_NODES = 10_000
/** Most names one directory may hold before it is treated as damaged. */
export const MAX_DIR_ENTRIES = 1_000_000
/** Most byte runs one recovery selection may hold in total, across all its files. */
export const MAX_SELECTION_EXTENTS = 5_000_000

type Run = { lblk: number; len: number; pblk: number; uninit: boolean }

export type ExtKind = 'ext2' | 'ext3' | 'ext4'

export interface ExtInfo {
  kind: ExtKind
  blockSize: number
  blocksCount: number
  groupCount: number
  inodesPerGroup: number
  inodeSize: number
  label: string
  uuid: string
  /** Notes worth showing the user (journal needs recovery, encrypted names, ...). */
  notes: string[]
}

export type ExtFileType = 'file' | 'dir' | 'symlink' | 'other'

export interface ExtEntry {
  name: string
  /** '/'-separated path from the volume root, starting with '/'. */
  path: string
  ino: number
  type: ExtFileType
  size: number
  mtime?: number
}

export interface ExtDirListing {
  entries: ExtEntry[]
  /** Damaged parts of the directory that were skipped, so the user knows the list may be incomplete. */
  problems: string[]
}

export interface Inode {
  ino: number
  mode: number
  type: ExtFileType
  size: number
  mtime?: number
  flags: number
  links: number
  block: Buffer
}

/** Superblock checks without reading anything else, for detection. */
export function parseExtSuperblock(sb: Buffer): { blockSize: number; blocksCount: number; uuid: string; label: string } | null {
  if (sb.length < 1024 || sb.readUInt16LE(56) !== MAGIC) return null
  const log = sb.readUInt32LE(24)
  if (log > 6) return null
  const blockSize = 1024 << log
  const incompat = sb.readUInt32LE(96)
  const blocksCount = sb.readUInt32LE(4) + (incompat & INCOMPAT_64BIT ? sb.readUInt32LE(336) * 0x100000000 : 0)
  if (blocksCount === 0 || sb.readUInt32LE(32) === 0 || sb.readUInt32LE(40) === 0) return null
  return { blockSize, blocksCount, uuid: sb.subarray(104, 120).toString('hex'), label: sb.toString('latin1', 120, 136).replace(/\0.*$/s, '') }
}

function typeOfMode(mode: number): ExtFileType {
  const t = mode & 0xf000
  return t === 0x8000 ? 'file' : t === 0x4000 ? 'dir' : t === 0xa000 ? 'symlink' : 'other'
}

const DIRENT_TYPE: Record<number, ExtFileType> = { 1: 'file', 2: 'dir', 7: 'symlink' }

function joinPath(dir: string, name: string): string {
  return dir === '/' ? `/${name}` : `${dir}/${name}`
}

export class ExtVolume {
  readonly info: ExtInfo
  private r: Reader
  private sb: Buffer
  private incompat: number
  private firstDataBlock: number
  private blocksPerGroup: number
  private descSize: number
  private gdCache = new Map<number, Buffer>()

  private constructor(r: Reader, sb: Buffer) {
    this.r = r
    this.sb = sb
    const compat = sb.readUInt32LE(92)
    const incompat = sb.readUInt32LE(96)
    const roCompat = sb.readUInt32LE(100)
    this.incompat = incompat
    if (incompat & INCOMPAT_JOURNAL_DEV) throw new ExtError('This is an ext journal device, not a file system')
    if (incompat & INCOMPAT_COMPRESSION) throw new ExtError('ext compression is not supported')
    if (incompat & INCOMPAT_DIRDATA) throw new ExtError('ext dirdata (Lustre) is not supported')
    const p = parseExtSuperblock(sb)
    if (!p) throw new ExtError('No ext2/3/4 superblock found')
    const rev = sb.readUInt32LE(76)
    const inodeSize = rev === 0 ? 128 : sb.readUInt16LE(88)
    if (inodeSize < 128 || inodeSize > p.blockSize || (inodeSize & (inodeSize - 1)) !== 0) throw new ExtError(`Invalid inode size ${inodeSize}`)
    this.firstDataBlock = sb.readUInt32LE(20)
    this.blocksPerGroup = sb.readUInt32LE(32)
    const inodesPerGroup = sb.readUInt32LE(40)
    // Each group's block and inode bitmaps are one block, so neither count can exceed 8 bits per byte of a block.
    if (this.blocksPerGroup > p.blockSize * 8) throw new ExtError(`Invalid blocks per group ${this.blocksPerGroup}`)
    if (inodesPerGroup > p.blockSize * 8) throw new ExtError(`Invalid inodes per group ${inodesPerGroup}`)
    if (this.firstDataBlock >= p.blocksCount) throw new ExtError(`Invalid first data block ${this.firstDataBlock}`)
    this.descSize = incompat & INCOMPAT_64BIT ? Math.max(64, sb.readUInt16LE(254)) : 32
    if (this.descSize > 1024 || (this.descSize & (this.descSize - 1)) !== 0) throw new ExtError(`Invalid group descriptor size ${this.descSize}`)
    const groupCount = Math.ceil((p.blocksCount - this.firstDataBlock) / this.blocksPerGroup)
    if (groupCount < 1) throw new ExtError('ext superblock has no block groups')
    const ext4 = (incompat & (INCOMPAT_EXTENTS | INCOMPAT_64BIT | INCOMPAT_FLEX_BG | INCOMPAT_INLINE_DATA)) !== 0 || (roCompat & RO_COMPAT_EXT4) !== 0
    const notes: string[] = []
    if (incompat & INCOMPAT_RECOVER) notes.push('The journal was not replayed (the NAS was not shut down cleanly), so the newest changes may be missing.')
    if (incompat & INCOMPAT_ENCRYPT) notes.push('Some folders may be encrypted; their names and contents cannot be read.')
    this.info = {
      kind: ext4 ? 'ext4' : compat & COMPAT_HAS_JOURNAL ? 'ext3' : 'ext2',
      blockSize: p.blockSize,
      blocksCount: p.blocksCount,
      groupCount,
      inodesPerGroup,
      inodeSize,
      label: p.label,
      uuid: p.uuid,
      notes
    }
  }

  static async open(r: Reader): Promise<ExtVolume> {
    const sb = await r.read(1024, 1024)
    if (!parseExtSuperblock(sb)) throw new ExtError('No ext2/3/4 superblock found')
    return new ExtVolume(r, Buffer.from(sb))
  }

  /** Superblock copy in group `g` (all groups without sparse_super; else 0, 1 and powers of 3, 5, 7). */
  groupHasSuper(g: number): boolean {
    if (g <= 1 || !(this.sb.readUInt32LE(100) & RO_COMPAT_SPARSE_SUPER)) return true
    for (const base of [3, 5, 7]) {
      let x = base
      while (x < g) x *= base
      if (x === g) return true
    }
    return false
  }

  groupFirstBlock(g: number): number {
    return this.firstDataBlock + g * this.blocksPerGroup
  }

  private async readBlocks(block: number, count: number): Promise<Buffer> {
    const bs = this.info.blockSize
    if (block < 0 || block + count > this.info.blocksCount) throw new ExtError(`Block ${block} is outside the volume`)
    const b = await this.r.read(block * bs, count * bs)
    if (b.length !== count * bs) throw new ExtError(`Short read at block ${block}`)
    return b
  }

  /** Raw group descriptor for group `g`, handling the meta_bg placement. */
  async groupDesc(g: number): Promise<Buffer> {
    if (g < 0 || g >= this.info.groupCount) throw new ExtError(`Block group ${g} does not exist`)
    const bs = this.info.blockSize
    const perBlock = bs / this.descSize
    const descBlockIdx = Math.floor(g / perBlock)
    let block: number
    const firstMetaBg = this.sb.readUInt32LE(260)
    if (this.incompat & INCOMPAT_META_BG && descBlockIdx >= firstMetaBg) {
      // meta_bg: the descriptor block sits at the start of the first group of its meta group.
      const first = descBlockIdx * perBlock
      block = this.groupFirstBlock(first) + (this.groupHasSuper(first) ? 1 : 0)
    } else {
      block = this.firstDataBlock + 1 + descBlockIdx
    }
    let buf = this.gdCache.get(block)
    if (!buf) {
      buf = await this.readBlocks(block, 1)
      this.gdCache.set(block, buf)
    }
    const o = (g % perBlock) * this.descSize
    return buf.subarray(o, o + this.descSize)
  }

  /** Block-bitmap, inode-bitmap and inode-table block numbers of group `g`. */
  async groupLocations(g: number): Promise<{ blockBitmap: number; inodeBitmap: number; inodeTable: number }> {
    const d = await this.groupDesc(g)
    const hi = (o: number) => (this.descSize >= 64 ? d.readUInt32LE(o) * 0x100000000 : 0)
    return { blockBitmap: d.readUInt32LE(0) + hi(32), inodeBitmap: d.readUInt32LE(4) + hi(36), inodeTable: d.readUInt32LE(8) + hi(40) }
  }

  async inode(ino: number): Promise<Inode> {
    const ipg = this.info.inodesPerGroup
    const total = this.sb.readUInt32LE(0)
    if (!Number.isSafeInteger(ino) || ino < 1 || ino > total) throw new ExtError(`Inode ${ino} does not exist`)
    const g = Math.floor((ino - 1) / ipg)
    const { inodeTable } = await this.groupLocations(g)
    const bs = this.info.blockSize
    const pos = inodeTable * bs + ((ino - 1) % ipg) * this.info.inodeSize
    if (inodeTable === 0 || pos + 128 > this.info.blocksCount * bs) throw new ExtError(`Inode table of group ${g} is outside the volume`)
    const b = await this.r.read(pos, 128)
    if (b.length !== 128) throw new ExtError(`Short read of inode ${ino}`)
    const mode = b.readUInt16LE(0)
    const type = typeOfMode(mode)
    const sizeHi = b.readUInt32LE(108)
    const mtime = b.readUInt32LE(16)
    return {
      ino,
      mode,
      type,
      // i_size_high was i_dir_acl in ext2, so only regular files use it.
      size: b.readUInt32LE(4) + (type === 'file' ? sizeHi * 0x100000000 : 0),
      mtime: mtime ? mtime * 1000 : undefined,
      flags: b.readUInt32LE(32),
      links: b.readUInt16LE(26),
      block: Buffer.from(b.subarray(40, 100))
    }
  }

  /** Physical block runs [logical block, count, physical block] from an extent tree node. */
  private async walkExtents(node: Buffer, depth: number, out: Run[], guard: { n: number }): Promise<void> {
    if (node.readUInt16LE(0) !== EXT_MAGIC) throw new ExtError('Damaged extent tree (bad magic)')
    const entries = node.readUInt16LE(2)
    const nodeDepth = node.readUInt16LE(6)
    if (nodeDepth !== depth || depth > 5) throw new ExtError('Damaged extent tree (bad depth)')
    if (12 + entries * 12 > node.length) throw new ExtError('Damaged extent tree (too many entries)')
    for (let i = 0; i < entries; i++) {
      const e = 12 + i * 12
      if (depth === 0) {
        let len = node.readUInt16LE(e + 4)
        const uninit = len > 32768
        if (uninit) len -= 32768
        const pblk = node.readUInt16LE(e + 6) * 0x100000000 + node.readUInt32LE(e + 8)
        if (out.length >= MAX_RUNS) throw new ExtError(`Extent tree has more than ${MAX_RUNS} extents (damaged)`)
        out.push({ lblk: node.readUInt32LE(e), len, pblk, uninit })
      } else {
        if (++guard.n > MAX_EXTENT_NODES) throw new ExtError(`Extent tree has more than ${MAX_EXTENT_NODES} index nodes (damaged)`)
        const child = node.readUInt32LE(e + 4) + node.readUInt16LE(e + 8) * 0x100000000
        await this.walkExtents(await this.readBlocks(child, 1), depth - 1, out, guard)
      }
    }
  }

  private async blockMap(ino: Inode): Promise<Run[]> {
    const bs = this.info.blockSize
    const per = bs / 4
    const nBlocks = Math.ceil(ino.size / bs)
    const out: Run[] = []
    let reads = 0
    const add = (lblk: number, pblk: number) => {
      const last = out[out.length - 1]
      if (last && last.lblk + last.len === lblk && last.pblk + last.len === pblk) last.len++
      else {
        if (out.length >= MAX_RUNS) throw new ExtError(`Inode ${ino.ino} maps to more than ${MAX_RUNS} separate runs (damaged block map)`)
        out.push({ lblk, len: 1, pblk, uninit: false })
      }
    }
    // Visits pointer block `ptr` covering `level` levels of indirection, starting at logical block `start`.
    // `path` holds the pointer blocks above this one: a block that points back to one of them is a loop.
    // Logical positions only grow and stop at the file's block count, so each data block is added at most once.
    const walk = async (ptr: number, level: number, start: number, path: number[]): Promise<void> => {
      if (start >= nBlocks || ptr === 0) return
      if (level === 0) return add(start, ptr)
      if (path.includes(ptr)) throw new ExtError(`Inode ${ino.ino} has an indirect block that points back to itself (block ${ptr})`)
      if (++reads > MAX_POINTER_BLOCKS) throw new ExtError(`Inode ${ino.ino} needs more than ${MAX_POINTER_BLOCKS} indirect blocks (damaged block map)`)
      const blk = await this.readBlocks(ptr, 1)
      const span = per ** (level - 1)
      const inner = [...path, ptr]
      for (let i = 0; i < per && start + i * span < nBlocks; i++) await walk(blk.readUInt32LE(i * 4), level - 1, start + i * span, inner)
    }
    for (let i = 0; i < 12; i++) await walk(ino.block.readUInt32LE(i * 4), 0, i, [])
    await walk(ino.block.readUInt32LE(48), 1, 12, [])
    await walk(ino.block.readUInt32LE(52), 2, 12 + per, [])
    await walk(ino.block.readUInt32LE(56), 3, 12 + per + per * per, [])
    return out
  }

  /** Byte runs of the file on this volume; holes and unwritten extents read as zeros (offset -1). */
  async fileExtents(ino: Inode): Promise<Extent[]> {
    if (ino.flags & FL_INLINE_DATA) throw new ExtError('File is stored inline in its inode; use inlineData()')
    if (ino.type === 'symlink' && ino.size < 60 && !(ino.flags & FL_EXTENTS)) throw new ExtError('Short symlinks have no data blocks')
    const bs = this.info.blockSize
    const runs = ino.flags & FL_EXTENTS ? await this.extentRuns(ino) : await this.blockMap(ino)
    runs.sort((a, b) => a.lblk - b.lblk)
    const out: Extent[] = []
    let next = 0
    for (const r of runs) {
      if (r.lblk < next) throw new ExtError(`Overlapping extents in inode ${ino.ino}`)
      if (r.pblk + r.len > this.info.blocksCount) throw new ExtError(`Inode ${ino.ino} points outside the volume`)
      if (r.lblk > next) out.push({ offset: -1, length: (r.lblk - next) * bs })
      out.push(r.uninit ? { offset: -1, length: r.len * bs } : { offset: r.pblk * bs, length: r.len * bs })
      next = r.lblk + r.len
    }
    // Trim to the file size; a sparse tail is a hole.
    let left = ino.size
    const trimmed: Extent[] = []
    for (const e of out) {
      if (left <= 0) break
      const len = Math.min(e.length, left)
      trimmed.push({ offset: e.offset, length: len })
      left -= len
    }
    if (left > 0) trimmed.push({ offset: -1, length: left })
    return mergeExtents(trimmed)
  }

  private async extentRuns(ino: Inode) {
    const out: Run[] = []
    await this.walkExtents(ino.block, ino.block.readUInt16LE(6), out, { n: 0 })
    return out
  }

  /** Data of an inline-data inode (ext4 inline_data). Only the part inside i_block is read. */
  inlineData(ino: Inode): Buffer {
    if (!(ino.flags & FL_INLINE_DATA)) throw new ExtError('Not an inline-data inode')
    if (ino.size > 60) throw new ExtError('Inline data longer than 60 bytes lives in an extended attribute, which is not supported yet')
    return ino.block.subarray(0, ino.size)
  }

  async readFile(ino: Inode, offset: number, length: number): Promise<Buffer> {
    if (ino.flags & FL_INLINE_DATA) return this.inlineData(ino).subarray(offset, offset + length)
    const extents = await this.fileExtents(ino)
    // readLogical wants a BlockDevice; the reader has the same read() shape.
    return readLogical({ path: 'ext', size: this.r.size, read: (o, l) => this.r.read(o, l), close: async () => {} }, extents, offset, length)
  }

  private parseDirBlock(b: Buffer, base: number, dirIno: number, out: { ino: number; name: string; ftype: number }[], problems: string[]): void {
    const bs = b.length
    const typed = (this.incompat & INCOMPAT_FILETYPE) !== 0
    let p = 0
    while (p + 8 <= bs) {
      const ino = b.readUInt32LE(p)
      const recLen = b.readUInt16LE(p + 4)
      const nameLen = typed ? b[p + 6]! : b.readUInt16LE(p + 6)
      if (recLen < 8 || recLen % 4 !== 0 || p + recLen > bs || nameLen + 8 > recLen) {
        problems.push(`Damaged entry in directory inode ${dirIno} at byte ${base + p}; the rest of that block was skipped`)
        return
      }
      if (ino !== 0 && nameLen > 0) {
        if (out.length >= MAX_DIR_ENTRIES) throw new ExtError(`Directory inode ${dirIno} has more than ${MAX_DIR_ENTRIES} entries (damaged)`)
        out.push({ ino, name: b.toString('utf8', p + 8, p + 8 + nameLen), ftype: typed ? b[p + 7]! : 0 })
      }
      p += recLen
    }
  }

  /** Raw entries of a directory inode, including '.' and '..'. */
  async dirEntries(dir: Inode): Promise<{ entries: { ino: number; name: string; ftype: number }[]; problems: string[] }> {
    if (dir.type !== 'dir') throw new ExtError(`Inode ${dir.ino} is not a directory`)
    const out: { ino: number; name: string; ftype: number }[] = []
    const problems: string[] = []
    if (dir.flags & FL_INLINE_DATA) {
      // Inline directory: 4-byte parent inode, then entries packed in the rest of i_block.
      out.push({ ino: dir.ino, name: '.', ftype: 2 }, { ino: dir.block.readUInt32LE(0), name: '..', ftype: 2 })
      this.parseDirBlock(dir.block.subarray(4, 60), 4, dir.ino, out, problems)
      if (dir.size > 60) problems.push('Part of this inline directory is stored in an extended attribute, which is not read yet')
      return { entries: out, problems }
    }
    if (dir.size > MAX_DIR_BYTES) throw new ExtError(`Directory inode ${dir.ino} is implausibly large (${dir.size} bytes)`)
    const bs = this.info.blockSize
    // htree (FL_INDEX) directories keep normal entries in every leaf block and hide the index inside
    // entries with inode 0 or inside the '..' record, so a linear pass finds every name.
    const extents = await this.fileExtents(dir)
    let pos = 0
    for (const e of extents) {
      for (let off = 0; off < e.length; off += bs) {
        if (e.offset >= 0) {
          const b = await this.r.read(e.offset + off, bs)
          if (b.length !== bs) throw new ExtError(`Short read in directory inode ${dir.ino}`)
          this.parseDirBlock(b, pos + off, dir.ino, out, problems)
        }
      }
      pos += e.length
    }
    return { entries: out, problems }
  }

  async readDir(dir: Inode, path: string): Promise<ExtDirListing> {
    const { entries, problems } = await this.dirEntries(dir)
    const list: ExtEntry[] = []
    for (const e of entries) {
      if (e.name === '.' || e.name === '..') continue
      try {
        const ino = await this.inode(e.ino)
        list.push({ name: e.name, path: joinPath(path, e.name), ino: e.ino, type: ino.type, size: ino.type === 'dir' ? 0 : ino.size, mtime: ino.mtime })
      } catch (err) {
        if (!(err instanceof ExtError)) throw err
        // Keep the name visible but say why it can't be opened.
        problems.push(`${e.name}: ${err.message}`)
      }
    }
    list.sort((a, b) => (a.type === 'dir') !== (b.type === 'dir') ? (a.type === 'dir' ? -1 : 1) : a.name.localeCompare(b.name))
    return { entries: list, problems }
  }

  /** Inode for a '/'-separated path. */
  async lookup(path: string): Promise<Inode> {
    let cur = await this.inode(2)
    const parts = path.split('/').filter((p) => p !== '')
    for (let i = 0; i < parts.length; i++) {
      if (cur.type !== 'dir') throw new ExtError(`/${parts.slice(0, i).join('/')} is not a folder`)
      const { entries } = await this.dirEntries(cur)
      const hit = entries.find((e) => e.name === parts[i])
      if (!hit) throw new ExtError(`/${parts.slice(0, i + 1).join('/')} was not found`)
      cur = await this.inode(hit.ino)
    }
    return cur
  }

  async listDir(path: string): Promise<ExtDirListing> {
    const dir = await this.lookup(path)
    if (dir.type !== 'dir') throw new ExtError(`${path} is not a folder`)
    return this.readDir(dir, path.split('/').filter(Boolean).length ? '/' + path.split('/').filter(Boolean).join('/') : '/')
  }

  /** Dirent file type (when the volume stores it) for detection checks. */
  static direntType(ftype: number): ExtFileType | undefined {
    return DIRENT_TYPE[ftype]
  }
}

export interface ExtFileRef {
  path: string
  name: string
  /** Parent folder, '/'-separated without a leading '/', '' for the root. */
  dir: string
  size: number
  mtime?: number
  extents: Extent[]
  /** Inline-data files: their bytes. */
  inline?: Buffer
}

/**
 * Expands selected paths (files or folders) into a flat list of regular files with their extents.
 * Symlinks and special files are skipped and reported, never followed.
 */
export async function collectFiles(vol: ExtVolume, paths: string[], limit = 200000, signal?: AbortSignal): Promise<{ files: ExtFileRef[]; skipped: string[] }> {
  const files: ExtFileRef[] = []
  const skipped: string[] = []
  const seen = new Set<number>()
  let extentCount = 0
  const visit = async (path: string, ino: Inode): Promise<void> => {
    if (signal?.aborted) return
    if (files.length >= limit) throw new ExtError(`More than ${limit} files selected; pick fewer folders`)
    const parts = path.split('/').filter(Boolean)
    if (ino.type === 'file') {
      const ref: ExtFileRef = { path, name: parts[parts.length - 1] ?? '', dir: parts.slice(0, -1).join('/'), size: ino.size, mtime: ino.mtime, extents: [] }
      if (ino.flags & FL_INLINE_DATA) ref.inline = vol.inlineData(ino)
      else ref.extents = await vol.fileExtents(ino)
      extentCount += ref.extents.length
      if (extentCount > MAX_SELECTION_EXTENTS) throw new ExtError(`The selected files are split into more than ${MAX_SELECTION_EXTENTS} pieces (damaged volume?); pick fewer files`)
      files.push(ref)
    } else if (ino.type === 'dir') {
      // Guards against directory loops in a damaged or wrongly assembled volume.
      if (seen.has(ino.ino)) return
      seen.add(ino.ino)
      const listing = await vol.readDir(ino, path || '/')
      skipped.push(...listing.problems)
      for (const e of listing.entries) await visit(e.path, await vol.inode(e.ino))
    } else {
      skipped.push(`${path}: ${ino.type === 'symlink' ? 'symbolic link' : 'special file'}, not copied`)
    }
  }
  for (const p of paths) {
    const clean = '/' + p.split('/').filter(Boolean).join('/')
    await visit(clean, await vol.lookup(clean))
  }
  return { files, skipped }
}
