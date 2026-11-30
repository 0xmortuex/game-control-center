// HFS+ and HFSX quick scan (Mac drives), read-only.
//
// Everything comes from the catalog B-tree. Its nodes are read in file order and the B-tree's node
// map says which ones are in use. In-use leaf nodes hold the live folder and file records.
//
// Deleted files: HFS+ does not clear a B-tree node when it frees it, so a leaf node the map marks
// free can still hold the records it had before it was released (after a delete emptied it or a
// merge moved its records). A file record found there whose file ID is no longer in the live
// catalog is reported as deleted. That is the only source used. A record deleted from a node that
// stays in use is overwritten by the records after it, and the journal is not read, so most
// deleted files on a busy volume will not be found by Quick Scan; Deep Scan covers those.

import { categoryOf, extOf, type Extent, type FileEntry, type Quality } from '../../shared/types'
import type { BlockDevice } from '../device'
import { mergeExtents, readLogical, trimExtents } from '../extents'
import { joinPath, type QuickScanOptions, type QuickScanSummary } from './common'

const HEADER_OFFSET = 1024
/** Seconds from 1904-01-01 (HFS+ epoch) to 1970-01-01. */
const MAC_EPOCH_DELTA = 2082844800
const ROOT_PARENT_ID = 1
const ROOT_FOLDER_ID = 2
const EXTENTS_FILE_ID = 3
const CATALOG_FILE_ID = 4
const ALLOCATION_FILE_ID = 6
const MAX_BLOCK_SIZE = 1 << 20
const MAX_NODES = 1 << 28
/** The extents overflow file is held in memory; real ones are a few MB. */
const MAX_EXTENTS_FILE = 256 * 1024 * 1024
const READ_CHUNK = 1 << 20
/** File flag (ownerFlags) set on files stored with HFS+ compression (data lives in the resource fork or an attribute). */
const UF_COMPRESSED = 0x20
const FILE_LINK_DIR = '\0\0\0\0HFS+ Private Data'
const MAX_DEPTH = 4096

export interface HfsExtent {
  start: number
  count: number
}

export interface HfsFork {
  logicalSize: number
  totalBlocks: number
  /** The inline extents, up to the first empty one. */
  extents: HfsExtent[]
}

export interface HfsVolume {
  kind: 'hfsplus' | 'hfsx'
  blockSize: number
  totalBlocks: number
  allocation: HfsFork
  extentsFile: HfsFork
  catalog: HfsFork
}

/** `b` is the first 1536 bytes of a volume. True if it carries an HFS+ or HFSX volume header. */
export function looksLikeHfsPlus(b: Buffer): boolean {
  if (b.length < HEADER_OFFSET + 512) return false
  if (b[510] === 0x55 && b[511] === 0xaa) return false // a PC boot sector or partition table, not Mac boot blocks
  const sig = b.readUInt16BE(HEADER_OFFSET)
  const ver = b.readUInt16BE(HEADER_OFFSET + 2)
  return (sig === 0x482b && ver === 4) || (sig === 0x4858 && ver === 5)
}

function parseFork(b: Buffer, off: number): HfsFork | string {
  const size = b.readBigUInt64BE(off)
  if (size > BigInt(Number.MAX_SAFE_INTEGER)) return `size ${size} is too large`
  const extents: HfsExtent[] = []
  for (let i = 0; i < 8; i++) {
    const count = b.readUInt32BE(off + 20 + i * 8)
    if (count === 0) break
    extents.push({ start: b.readUInt32BE(off + 16 + i * 8), count })
  }
  return { logicalSize: Number(size), totalBlocks: b.readUInt32BE(off + 12), extents }
}

/** Parses and checks the volume header. `b` is the first 1536 bytes of the volume. Throws on anything malformed. */
export function parseHfsPlusHeader(b: Buffer, volumeSize: number): HfsVolume {
  if (!looksLikeHfsPlus(b)) throw new Error('No HFS+ volume header found')
  const h = b.subarray(HEADER_OFFSET, HEADER_OFFSET + 512)
  const blockSize = h.readUInt32BE(40)
  if (blockSize < 512 || blockSize > MAX_BLOCK_SIZE || (blockSize & (blockSize - 1)) !== 0) {
    throw new Error(`HFS+ volume header: block size ${blockSize} is not valid`)
  }
  const totalBlocks = h.readUInt32BE(44)
  if (totalBlocks === 0) throw new Error('HFS+ volume header: the volume has no blocks')
  if (totalBlocks * blockSize > volumeSize) {
    throw new Error(`The HFS+ volume (${totalBlocks * blockSize} bytes) is larger than the partition (${volumeSize} bytes); the disk or image may be cut short`)
  }
  const fork = (off: number, what: string): HfsFork => {
    const f = parseFork(h, off)
    if (typeof f === 'string') throw new Error(`HFS+ volume header: ${what} file ${f}`)
    return f
  }
  return {
    kind: h.readUInt16BE(0) === 0x4858 ? 'hfsx' : 'hfsplus',
    blockSize,
    totalBlocks,
    allocation: fork(112, 'allocation'),
    extentsFile: fork(192, 'extents overflow'),
    catalog: fork(272, 'catalog')
  }
}

/** Extent records from the extents overflow file, keyed by `${forkType}:${fileId}`, sorted by startBlock. */
type Overflow = Map<string, { startBlock: number; extents: HfsExtent[] }[]>

interface ResolvedFork {
  /** Located blocks, in file order. All of the file when `problem` is unset, else the part that could be located. */
  blocks: HfsExtent[]
  problem?: string
}

/** Builds a fork's full block list from its inline extents plus any overflow records. */
function resolveFork(vol: HfsVolume, fork: HfsFork, overflow: Overflow, fileId: number, forkType: number): ResolvedFork {
  const blocks: HfsExtent[] = []
  let have = 0
  const add = (list: HfsExtent[]): string | undefined => {
    for (const e of list) {
      if (e.start + e.count > vol.totalBlocks) return 'its data location points outside the volume'
      if (have + e.count > fork.totalBlocks) return 'its extent list is longer than the file'
      blocks.push(e)
      have += e.count
    }
    return undefined
  }
  let problem = add(fork.extents)
  if (!problem && have < fork.totalBlocks) {
    for (const r of overflow.get(`${forkType}:${fileId}`) ?? []) {
      if (have >= fork.totalBlocks || r.startBlock > have) break
      if (r.startBlock < have) continue
      problem = add(r.extents)
      if (problem) break
    }
  }
  if (!problem && have < fork.totalBlocks) problem = 'part of its data location is missing from the extents overflow file'
  if (!problem && fork.logicalSize > have * vol.blockSize) problem = 'its size is larger than the space allocated to it'
  return problem ? { blocks, problem } : { blocks }
}

function toDevice(blocks: HfsExtent[], blockSize: number): Extent[] {
  return mergeExtents(blocks.map((e) => ({ offset: e.start * blockSize, length: e.count * blockSize })))
}

function systemFork(vol: HfsVolume, fork: HfsFork, overflow: Overflow, fileId: number, what: string): Extent[] {
  const r = resolveFork(vol, fork, overflow, fileId, 0)
  if (r.problem) throw new Error(`HFS+ ${what} file: ${r.problem}`)
  return trimExtents(toDevice(r.blocks, vol.blockSize), fork.logicalSize)
}

// ------------------------------------------------------------------ B-trees

interface Node {
  fLink: number
  kind: number
  height: number
  records: Buffer[]
}

/** Decodes a B-tree node, or returns why it can't be decoded. */
export function decodeNode(b: Buffer): Node | string {
  const n = b.length
  const num = b.readUInt16BE(10)
  const table = n - 2 * (num + 1)
  if (table < 14) return `${num} records do not fit in the node`
  const offs: number[] = []
  for (let i = 0; i <= num; i++) offs.push(b.readUInt16BE(n - 2 * (i + 1)))
  if (offs[0]! < 14) return 'record offset points into the node descriptor'
  for (let i = 0; i < num; i++) if (offs[i + 1]! <= offs[i]!) return 'record offsets are out of order'
  if (offs[num]! > table) return 'records overlap the offset table'
  const records: Buffer[] = []
  for (let i = 0; i < num; i++) records.push(b.subarray(offs[i]!, offs[i + 1]!))
  return { fLink: b.readUInt32BE(0), kind: b.readInt8(8), height: b[9]!, records }
}

interface BTree {
  name: string
  nodeSize: number
  totalNodes: number
  extents: Extent[]
  /** Node map, one bit per node, most significant bit first. */
  map: Buffer
}

const nodeInUse = (t: BTree, i: number): boolean => ((t.map[Math.floor(i / 8)]! >> (7 - (i % 8))) & 1) === 1

async function readNodes(dev: BlockDevice, t: BTree, first: number, count: number): Promise<Buffer> {
  const len = count * t.nodeSize
  const b = await readLogical(dev, t.extents, first * t.nodeSize, len)
  if (b.length !== len) throw new Error(`HFS+ ${t.name} B-tree: nodes ${first}-${first + count - 1} are past the end of the file`)
  return b
}

async function readNode(dev: BlockDevice, t: BTree, i: number, kind: number): Promise<Node> {
  if (i >= t.totalNodes) throw new Error(`HFS+ ${t.name} B-tree: node ${i} is past the last node (${t.totalNodes})`)
  const node = decodeNode(await readNodes(dev, t, i, 1))
  if (typeof node === 'string') throw new Error(`HFS+ ${t.name} B-tree node ${i} is damaged: ${node}`)
  if (node.kind !== kind) throw new Error(`HFS+ ${t.name} B-tree node ${i} has kind ${node.kind}, expected ${kind}`)
  return node
}

async function openBTree(dev: BlockDevice, extents: Extent[], logicalSize: number, name: string): Promise<BTree> {
  const h = await readLogical(dev, extents, 0, 512)
  if (h.length < 512) throw new Error(`HFS+ ${name} B-tree: the file is too small for a header node`)
  if (h.readInt8(8) !== 1) throw new Error(`HFS+ ${name} B-tree: node 0 is not a header node`)
  const nodeSize = h.readUInt16BE(14 + 18)
  if (nodeSize < 512 || nodeSize > 32768 || (nodeSize & (nodeSize - 1)) !== 0) throw new Error(`HFS+ ${name} B-tree: node size ${nodeSize} is not valid`)
  const totalNodes = h.readUInt32BE(14 + 22)
  if (totalNodes < 1 || totalNodes > MAX_NODES) throw new Error(`HFS+ ${name} B-tree: node count ${totalNodes} is not valid`)
  if (totalNodes * nodeSize > logicalSize) throw new Error(`HFS+ ${name} B-tree: ${totalNodes} nodes of ${nodeSize} bytes do not fit in the ${logicalSize}-byte file`)
  if ((h.readUInt32BE(14 + 38) & 2) === 0) throw new Error(`HFS+ ${name} B-tree: does not use 16-bit key lengths`)
  const t: BTree = { name, nodeSize, totalNodes, extents, map: Buffer.alloc(0) }
  const header = await readNode(dev, t, 0, 1)
  if (header.records.length < 3) throw new Error(`HFS+ ${name} B-tree: the header node has no node map`)
  const parts = [header.records[2]!]
  let bits = parts[0]!.length * 8
  const seen = new Set<number>([0])
  let next = header.fLink
  while (bits < totalNodes) {
    if (next === 0) throw new Error(`HFS+ ${name} B-tree: the node map covers ${bits} of ${totalNodes} nodes`)
    if (seen.has(next)) throw new Error(`HFS+ ${name} B-tree: map node chain loops at node ${next}`)
    seen.add(next)
    const m = await readNode(dev, t, next, 2)
    if (!m.records.length) throw new Error(`HFS+ ${name} B-tree: map node ${next} is empty`)
    parts.push(m.records[0]!)
    bits += m.records[0]!.length * 8
    next = m.fLink
  }
  t.map = Buffer.concat(parts)
  return t
}

/**
 * Calls `visit` for every node after the header, in file order, in chunks of about 1 MB.
 * Returns false if cancelled.
 */
async function eachNode(dev: BlockDevice, t: BTree, signal: AbortSignal | undefined, visit: (i: number, b: Buffer) => void, progress?: (done: number) => void): Promise<boolean> {
  const per = Math.max(1, Math.floor(READ_CHUNK / t.nodeSize))
  for (let first = 1; first < t.totalNodes; first += per) {
    if (signal?.aborted) return false
    const count = Math.min(per, t.totalNodes - first)
    const buf = await readNodes(dev, t, first, count)
    for (let k = 0; k < count; k++) visit(first + k, buf.subarray(k * t.nodeSize, (k + 1) * t.nodeSize))
    progress?.(first + count - 1)
  }
  return true
}

/** For an in-use node: its records if it's a leaf, null for other valid kinds. Throws if damaged. */
function liveLeaf(t: BTree, i: number, b: Buffer): Buffer[] | null {
  const kind = b.readInt8(8)
  if (kind === 0 || kind === 1 || kind === 2) return null
  if (kind !== -1) throw new Error(`HFS+ ${t.name} B-tree node ${i} is in use but has unknown kind ${kind}`)
  const node = decodeNode(b)
  if (typeof node === 'string') throw new Error(`HFS+ ${t.name} B-tree node ${i} is damaged: ${node}`)
  return node.records
}

/** For a free node: the records it still holds if it looks like an old leaf node, else null. Free space is unreliable, so nothing here throws. */
function staleLeaf(b: Buffer): Buffer[] | null {
  if (b.readInt8(8) !== -1 || b[9] !== 1) return null
  const node = decodeNode(b)
  return typeof node === 'string' ? null : node.records
}

async function readOverflow(dev: BlockDevice, vol: HfsVolume, signal: AbortSignal | undefined): Promise<Overflow | null> {
  const out: Overflow = new Map()
  const f = vol.extentsFile
  if (f.logicalSize === 0) return out
  if (f.logicalSize > MAX_EXTENTS_FILE) throw new Error(`HFS+ extents overflow file is ${f.logicalSize} bytes, more than Quick Scan reads (${MAX_EXTENTS_FILE})`)
  // The extents overflow file can't itself overflow.
  const t = await openBTree(dev, systemFork(vol, f, new Map(), EXTENTS_FILE_ID, 'extents overflow'), f.logicalSize, 'extents overflow')
  const done = await eachNode(dev, t, signal, (i, b) => {
    if (!nodeInUse(t, i)) return
    for (const r of liveLeaf(t, i, b) ?? []) {
      if (r.length < 12 + 64 || r.readUInt16BE(0) !== 10) throw new Error(`HFS+ extents overflow B-tree node ${i} has a malformed record`)
      const extents: HfsExtent[] = []
      for (let k = 0; k < 8; k++) {
        const count = r.readUInt32BE(12 + k * 8 + 4)
        if (count === 0) break
        extents.push({ start: r.readUInt32BE(12 + k * 8), count })
      }
      const key = `${r[2]}:${r.readUInt32BE(4)}`
      const list = out.get(key) ?? []
      list.push({ startBlock: r.readUInt32BE(8), extents })
      out.set(key, list)
    }
  })
  if (!done) return null
  for (const list of out.values()) list.sort((a, b) => a.startBlock - b.startBlock)
  return out
}

// ------------------------------------------------------------------ catalog records

interface CatFile {
  id: number
  parent: number
  name: string
  mtime?: number
  ownerFlags: number
  fdType: string
  fdCreator: string
  /** iNodeNum for a hard link. */
  special: number
  data: HfsFork
}

type CatRecord = { type: 'folder'; id: number; parent: number; name: string } | { type: 'file'; file: CatFile } | { type: 'thread' }

function macTime(v: number): number | undefined {
  return v === 0 ? undefined : (v - MAC_EPOCH_DELTA) * 1000
}

/** UTF-16BE, decomposed as HFS+ stores it, to NFC. A '/' in an HFS+ name is shown as ':' (as macOS does), since '/' separates folders here. */
export function decodeHfsName(b: Buffer): string {
  return Buffer.from(b).swap16().toString('utf16le').normalize('NFC').replace(/\//g, ':')
}

/** Decodes a catalog leaf record, or returns why it can't be decoded. */
export function decodeCatalogRecord(r: Buffer): CatRecord | string {
  if (r.length < 8) return 'record is too short'
  const keyLength = r.readUInt16BE(0)
  if (keyLength < 6 || keyLength % 2 !== 0 || 2 + keyLength > r.length) return `key length ${keyLength} is not valid`
  const parent = r.readUInt32BE(2)
  const nameLength = r.readUInt16BE(6)
  if (nameLength > 255 || 8 + 2 * nameLength > 2 + keyLength) return `name length ${nameLength} is not valid`
  const name = decodeHfsName(r.subarray(8, 8 + 2 * nameLength))
  const d = r.subarray(2 + keyLength)
  if (d.length < 2) return 'record has no data'
  const type = d.readInt16BE(0)
  if (type === 3 || type === 4) return { type: 'thread' }
  if (type === 1) {
    if (d.length < 88) return 'folder record is too short'
    return { type: 'folder', id: d.readUInt32BE(8), parent, name }
  }
  if (type === 2) {
    if (d.length < 248) return 'file record is too short'
    const data = parseFork(d, 88)
    if (typeof data === 'string') return `data fork ${data}`
    return {
      type: 'file',
      file: {
        id: d.readUInt32BE(8),
        parent,
        name,
        mtime: macTime(d.readUInt32BE(16)),
        ownerFlags: d[41]!,
        special: d.readUInt32BE(44),
        fdType: d.toString('latin1', 48, 52),
        fdCreator: d.toString('latin1', 52, 56),
        data
      }
    }
  }
  return `unknown record type ${type}`
}

// ------------------------------------------------------------------ scan

export async function scanHfsPlus(dev: BlockDevice, opts: QuickScanOptions): Promise<QuickScanSummary> {
  const vol = parseHfsPlusHeader(await dev.read(0, HEADER_OFFSET + 512), dev.size)
  const fs = vol.kind
  const bs = vol.blockSize
  const cancelled = (count: number): QuickScanSummary => ({ fs, cancelled: true, count })

  const overflow = await readOverflow(dev, vol, opts.signal)
  if (!overflow) return cancelled(0)
  const catalogExtents = systemFork(vol, vol.catalog, overflow, CATALOG_FILE_ID, 'catalog')
  const allocExtents = systemFork(vol, vol.allocation, overflow, ALLOCATION_FILE_ID, 'allocation')
  if (vol.allocation.logicalSize < Math.ceil(vol.totalBlocks / 8)) throw new Error('HFS+ allocation file is smaller than the volume needs')
  const cat = await openBTree(dev, catalogExtents, vol.catalog.logicalSize, 'catalog')
  const totalWork = 2 * Math.max(1, cat.totalNodes - 1)

  // Pass 1: live folders, hard link targets, and records left in free leaf nodes.
  const folders = new Map<number, { parent: number; name: string }>()
  const staleFolders = new Map<number, { parent: number; name: string }>()
  const staleFiles = new Map<number, CatFile>()
  const inodeCandidates: CatFile[] = []
  const pass1 = await eachNode(
    dev,
    cat,
    opts.signal,
    (i, b) => {
      if (nodeInUse(cat, i)) {
        for (const raw of liveLeaf(cat, i, b) ?? []) {
          const r = decodeCatalogRecord(raw)
          if (typeof r === 'string') throw new Error(`HFS+ catalog node ${i}: ${r}`)
          if (r.type === 'folder') folders.set(r.id, { parent: r.parent, name: r.name })
          else if (r.type === 'file' && /^iNode\d+$/.test(r.file.name)) inodeCandidates.push(r.file)
        }
        return
      }
      for (const raw of staleLeaf(b) ?? []) {
        const r = decodeCatalogRecord(raw)
        if (typeof r === 'string') continue // leftover bytes in free space, not a record
        if (r.type === 'folder' && !staleFolders.has(r.id)) staleFolders.set(r.id, { parent: r.parent, name: r.name })
        else if (r.type === 'file' && !staleFiles.has(r.file.id)) staleFiles.set(r.file.id, r.file)
      }
    },
    (done) => opts.onProgress?.(done, totalWork)
  )
  if (!pass1) return cancelled(0)

  let linkDir: number | undefined
  for (const [id, f] of folders) if (f.parent === ROOT_FOLDER_ID && f.name === FILE_LINK_DIR) linkDir = id
  const inodes = new Map<number, CatFile>()
  for (const f of inodeCandidates) if (f.parent === linkDir) inodes.set(Number(f.name.slice(5)), f)

  const pathCache = new Map<number, string>()
  /** Folder path of `id`, '' for the root. Unknown parents (folders that left no record) get a placeholder. */
  const dirOf = (id: number): string => {
    const cached = pathCache.get(id)
    if (cached !== undefined) return cached
    const names: string[] = []
    const seen = new Set<number>()
    let allLive = true
    let cur = id
    while (cur !== ROOT_FOLDER_ID) {
      if (seen.has(cur) || seen.size > MAX_DEPTH) {
        if (allLive) throw new Error(`HFS+ catalog: folder ${cur} is its own ancestor`)
        names.push(`Unknown folder ${cur}`)
        break
      }
      seen.add(cur)
      const live = folders.get(cur)
      const f = live ?? staleFolders.get(cur)
      if (!f || cur === ROOT_PARENT_ID) {
        names.push(`Unknown folder ${cur}`)
        allLive = false
        break
      }
      if (!live) allLive = false
      names.push(cur === linkDir ? 'HFS+ Private Data' : f.name)
      cur = f.parent
    }
    const path = names.reverse().reduce(joinPath, '')
    if (allLive) pathCache.set(id, path)
    return path
  }

  /** True if any of the blocks is now marked in use in the allocation file. */
  const anyAllocated = async (blocks: HfsExtent[]): Promise<boolean> => {
    for (const e of blocks) {
      const end = e.start + e.count
      let byte = Math.floor(e.start / 8)
      const lastByte = Math.floor((end - 1) / 8)
      while (byte <= lastByte) {
        const n = Math.min(lastByte - byte + 1, READ_CHUNK)
        const bits = await readLogical(dev, allocExtents, byte, n)
        if (bits.length !== n) throw new Error('HFS+ allocation file is shorter than the volume needs')
        for (let k = 0; k < n; k++) {
          const v = bits[k]!
          if (v === 0) continue
          for (let j = 0; j < 8; j++) {
            const blk = (byte + k) * 8 + j
            if (blk >= e.start && blk < end && (v & (0x80 >> j)) !== 0) return true
          }
        }
        byte += n
      }
    }
    return false
  }

  let count = 0
  /** The entry for a file record, plus the blocks its data was located in. */
  const entryOf = (f: CatFile, deleted: boolean): { entry: FileEntry; blocks: HfsExtent[] } => {
    let quality: Quality = 'good'
    let note: string | undefined
    let fork = f.data
    let forkId = f.id
    let problem: string | undefined
    if (f.fdType === 'hlnk' && f.fdCreator === 'hfs+') {
      const target = inodes.get(f.special)
      if (target) {
        fork = target.data
        forkId = target.id
      } else problem = 'it is a hard link whose target was not found'
    }
    let extents: Extent[] = []
    let blocks: HfsExtent[] = []
    if ((f.ownerFlags & UF_COMPRESSED) !== 0) {
      quality = 'partial'
      note = 'Stored with HFS+ compression, which Quick Scan cannot decompress'
    } else if (problem) {
      quality = 'partial'
      note = `Data location lost: ${problem}`
    } else if (fork.logicalSize > 0) {
      const r = resolveFork(vol, fork, overflow, forkId, 0)
      blocks = r.blocks
      const located = trimExtents(toDevice(r.blocks, bs), fork.logicalSize)
      if (r.problem) {
        quality = 'partial'
        const got = located.reduce((n, e) => n + e.length, 0)
        note = got > 0 ? `Only the first ${got} bytes could be located (${r.problem}); the rest is recovered as zeros` : `Data location lost: ${r.problem}`
        extents = got > 0 ? [...located, { offset: -1, length: fork.logicalSize - got }] : []
      } else extents = located
    }
    const ext = extOf(f.name)
    const entry: FileEntry = {
      origin: 'hfsplus',
      status: deleted ? 'deleted' : 'existing',
      name: f.name,
      dir: dirOf(f.parent),
      ext,
      category: categoryOf(ext),
      size: fork.logicalSize,
      mtime: f.mtime,
      quality,
      extents,
      note
    }
    return { entry, blocks }
  }

  // Pass 2: live files. Needed to list them, and to drop old copies of records that are still live.
  if (opts.includeExisting || staleFiles.size) {
    const pass2 = await eachNode(
      dev,
      cat,
      opts.signal,
      (i, b) => {
        if (!nodeInUse(cat, i)) return
        for (const raw of liveLeaf(cat, i, b) ?? []) {
          const r = decodeCatalogRecord(raw)
          if (typeof r === 'string') throw new Error(`HFS+ catalog node ${i}: ${r}`)
          if (r.type !== 'file') continue
          staleFiles.delete(r.file.id)
          // Files in the hard link folder are reported through their links.
          if (!opts.includeExisting || r.file.parent === linkDir) continue
          count++
          opts.onFound(entryOf(r.file, false).entry)
        }
      },
      (done) => opts.onProgress?.(cat.totalNodes - 1 + done, totalWork)
    )
    if (!pass2) return cancelled(count)
  }
  for (const f of staleFiles.values()) {
    if (opts.signal?.aborted) return cancelled(count)
    const { entry, blocks } = entryOf(f, true)
    if (entry.quality === 'good' && blocks.length && (await anyAllocated(blocks))) entry.quality = 'overwritten'
    count++
    opts.onFound(entry)
  }
  opts.onProgress?.(totalWork, totalWork)
  return { fs, cancelled: false, count }
}
