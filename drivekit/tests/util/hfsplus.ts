// Builds small synthetic HFS+ / HFSX volumes for the tests: volume header, allocation bitmap,
// extents overflow B-tree and catalog B-tree (header node with node map, leaf nodes, map nodes),
// plus "stale" leaf nodes that the node map marks free, as HFS+ leaves them after freeing a node.
// Index nodes are not written: the scanner reads leaf nodes in file order and never descends the tree.

export interface Ext {
  start: number
  count: number
}

export interface HfsBuildOptions {
  hfsx?: boolean
  blockSize?: number
  totalBlocks?: number
  catalogNodeSize?: number
  /** Catalog file length in nodes (header, leaves, stale nodes, map nodes and spare nodes). */
  catalogNodes?: number
  /** Split the catalog file into this many pieces (more than 8 needs the extents overflow file). */
  catalogFragments?: number
  /** Bytes of node map in the header node; defaults to all the room there is. */
  headerMapBytes?: number
  /** Bytes of node map per map node; defaults to all the room there is. */
  mapNodeBytes?: number
}

export interface FileOpts {
  /** Store the data in this many separate pieces. */
  fragments?: number
  mtime?: Date
  compressed?: boolean
  fdType?: string
  fdCreator?: string
  special?: number
}

const MAC_EPOCH_DELTA = 2082844800
export const FILE_LINK_DIR = '\0\0\0\0HFS+ Private Data'

function utf16be(s: string): Buffer {
  return Buffer.from(s, 'utf16le').swap16()
}

function macDate(d: Date): number {
  return Math.floor(d.getTime() / 1000) + MAC_EPOCH_DELTA
}

export function catalogKey(parent: number, name: string): Buffer {
  const n = utf16be(name)
  const k = Buffer.alloc(8 + n.length)
  k.writeUInt16BE(6 + n.length, 0)
  k.writeUInt32BE(parent, 2)
  k.writeUInt16BE(name.length, 6)
  n.copy(k, 8)
  return k
}

function writeFork(b: Buffer, off: number, size: number, extents: Ext[], blockSize: number): void {
  b.writeBigUInt64BE(BigInt(size), off)
  b.writeUInt32BE(blockSize, off + 8)
  b.writeUInt32BE(extents.reduce((n, e) => n + e.count, 0), off + 12)
  extents.slice(0, 8).forEach((e, i) => {
    b.writeUInt32BE(e.start, off + 16 + i * 8)
    b.writeUInt32BE(e.count, off + 20 + i * 8)
  })
}

interface FileRec {
  id: number
  parent: number
  name: string
  size: number
  extents: Ext[]
  opts: FileOpts
}

export class HfsBuilder {
  readonly blockSize: number
  readonly totalBlocks: number
  readonly catalogNodeSize: number
  readonly catalogNodes: number
  readonly img: Buffer
  private o: HfsBuildOptions
  private used: Uint8Array
  private cursor: number
  private nextId = 16
  private live: Buffer[] = []
  private stale: Buffer[][] = []
  private overflow: { forkType: number; fileId: number; startBlock: number; extents: Ext[] }[] = []
  private files = new Map<number, FileRec>()
  readonly allocExt: Ext
  readonly extentsExt: Ext
  readonly catalogExts: Ext[] = []
  /** Catalog node number of each stale node group, filled in by build(). */
  staleNodeNumbers: number[] = []
  mapNodeNumbers: number[] = []

  constructor(o: HfsBuildOptions = {}) {
    this.o = o
    this.blockSize = o.blockSize ?? 4096
    this.totalBlocks = o.totalBlocks ?? 512
    this.catalogNodeSize = o.catalogNodeSize ?? 4096
    this.catalogNodes = o.catalogNodes ?? 16
    this.img = Buffer.alloc(this.blockSize * this.totalBlocks)
    this.used = new Uint8Array(this.totalBlocks)
    this.used[0] = 1 // boot blocks + volume header
    this.cursor = 1
    this.allocExt = this.take(Math.ceil(this.totalBlocks / 8 / this.blockSize))
    this.extentsExt = this.take(Math.ceil((4 * 4096) / this.blockSize))
    const catBlocks = Math.ceil((this.catalogNodes * this.catalogNodeSize) / this.blockSize)
    const frags = o.catalogFragments ?? 1
    const per = Math.floor(catBlocks / frags)
    for (let i = 0; i < frags; i++) {
      const count = i === frags - 1 ? catBlocks - per * (frags - 1) : per
      this.catalogExts.push(this.take(count))
      this.cursor++ // leave a free block between pieces
    }
    if (this.catalogExts.length > 8) this.overflow.push({ forkType: 0, fileId: 4, startBlock: per * 8, extents: this.catalogExts.slice(8) })
    // Root folder and its thread.
    this.addLive(catalogKey(1, 'Macintosh HD'), this.folderData(2))
    this.addLive(catalogKey(2, ''), this.threadData(3, 1, 'Macintosh HD'))
  }

  private take(count: number): Ext {
    if (this.cursor + count > this.totalBlocks) throw new Error('test HFS+ image is full')
    const e = { start: this.cursor, count }
    for (let i = 0; i < count; i++) this.used[e.start + i] = 1
    this.cursor += count
    return e
  }

  private addLive(key: Buffer, data: Buffer): void {
    this.live.push(Buffer.concat([key, data]))
  }

  folderData(id: number): Buffer {
    const d = Buffer.alloc(88)
    d.writeInt16BE(1, 0)
    d.writeUInt32BE(id, 8)
    return d
  }

  threadData(type: 3 | 4, parent: number, name: string): Buffer {
    const n = utf16be(name)
    const d = Buffer.alloc(10 + n.length)
    d.writeInt16BE(type, 0)
    d.writeUInt32BE(parent, 4)
    d.writeUInt16BE(name.length, 8)
    n.copy(d, 10)
    return d
  }

  fileData(id: number, size: number, extents: Ext[], o: FileOpts = {}): Buffer {
    const d = Buffer.alloc(248)
    d.writeInt16BE(2, 0)
    d.writeUInt32BE(id, 8)
    const t = macDate(o.mtime ?? new Date(Date.UTC(2021, 5, 15, 12, 0, 0)))
    d.writeUInt32BE(t, 12)
    d.writeUInt32BE(t, 16)
    if (o.compressed) d[41] = 0x20
    d.writeUInt32BE(o.special ?? 0, 44)
    d.write((o.fdType ?? '\0\0\0\0').padEnd(4, '\0'), 48, 'latin1')
    d.write((o.fdCreator ?? '\0\0\0\0').padEnd(4, '\0'), 52, 'latin1')
    writeFork(d, 88, size, extents, this.blockSize)
    return d
  }

  folder(parent: number, name: string, id = this.nextId++): number {
    this.addLive(catalogKey(parent, name), this.folderData(id))
    this.addLive(catalogKey(id, ''), this.threadData(3, parent, name))
    return id
  }

  /** Allocates and writes `data` in `fragments` pieces with a free block between them. Marks the blocks used unless `free`. */
  private store(data: Buffer, fragments: number, free: boolean): Ext[] {
    const blocks = Math.ceil(data.length / this.blockSize)
    if (blocks === 0) return []
    const out: Ext[] = []
    const per = Math.ceil(blocks / fragments)
    let left = blocks
    let pos = 0
    while (left > 0) {
      const e = this.take(Math.min(per, left))
      if (free) for (let i = 0; i < e.count; i++) this.used[e.start + i] = 0
      data.copy(this.img, e.start * this.blockSize, pos, Math.min(data.length, pos + e.count * this.blockSize))
      pos += e.count * this.blockSize
      left -= e.count
      out.push(e)
      if (left > 0) this.cursor++
    }
    return out
  }

  file(parent: number, name: string, data: Buffer, o: FileOpts = {}): number {
    const id = this.nextId++
    const extents = this.store(data, o.fragments ?? 1, false)
    let fileBlock = 0
    for (let i = 0; i < extents.length; i++) {
      if (i >= 8 && (i - 8) % 8 === 0) this.overflow.push({ forkType: 0, fileId: id, startBlock: fileBlock, extents: extents.slice(i, i + 8) })
      fileBlock += extents[i]!.count
    }
    this.addLive(catalogKey(parent, name), this.fileData(id, data.length, extents, o))
    this.files.set(id, { id, parent, name, size: data.length, extents, opts: o })
    return id
  }

  /** A hard link: an inode file in the private folder plus a link record pointing to it. */
  hardLink(linkDir: number, parent: number, name: string, data: Buffer, inode: number): void {
    this.file(linkDir, `iNode${inode}`, data)
    this.addLive(catalogKey(parent, name), this.fileData(this.nextId++, 0, [], { fdType: 'hlnk', fdCreator: 'hfs+', special: inode }))
  }

  /** Starts a new free (stale) leaf node; records added with stale*() go into the latest one. */
  staleNode(): void {
    this.stale.push([])
  }

  private addStale(rec: Buffer): void {
    if (!this.stale.length) this.staleNode()
    this.stale[this.stale.length - 1]!.push(rec)
  }

  /** A deleted file: its record only survives in a free node. Its blocks are free unless `reused`. */
  staleFile(parent: number, name: string, data: Buffer, o: FileOpts & { reused?: boolean } = {}): number {
    const id = this.nextId++
    const extents = this.store(data, o.fragments ?? 1, !o.reused)
    const rec = this.fileData(id, data.length, extents, o)
    this.addStale(Buffer.concat([catalogKey(parent, name), rec]))
    return id
  }

  staleFolder(parent: number, name: string): number {
    const id = this.nextId++
    this.addStale(Buffer.concat([catalogKey(parent, name), this.folderData(id)]))
    return id
  }

  /** An old copy of a live file's record left in a free node (e.g. after a node merge). */
  staleCopy(id: number, name?: string): void {
    const f = this.files.get(id)!
    this.addStale(Buffer.concat([catalogKey(f.parent, name ?? f.name), this.fileData(id, f.size, f.extents, f.opts)]))
  }

  /** Raw bytes in a free node (garbage). */
  staleGarbage(rec: Buffer): void {
    this.addStale(rec)
  }

  /** Device offset of catalog node `n`. */
  catalogNodeOffset(n: number): number {
    let off = n * this.catalogNodeSize
    for (const e of this.catalogExts) {
      const len = e.count * this.blockSize
      if (off < len) return e.start * this.blockSize + off
      off -= len
    }
    throw new Error(`catalog node ${n} is past the end`)
  }

  private leafNodes(records: Buffer[], nodeSize: number): Buffer[][] {
    const nodes: Buffer[][] = [[]]
    let used = 14 + 2
    for (const r of records) {
      if (used + r.length + 2 > nodeSize) {
        nodes.push([])
        used = 14 + 2
      }
      nodes[nodes.length - 1]!.push(r)
      used += r.length + 2
    }
    return nodes[0]!.length ? nodes : []
  }

  private node(nodeSize: number, kind: number, height: number, records: Buffer[], fLink = 0): Buffer {
    if (14 + records.reduce((n, r) => n + r.length, 0) > nodeSize - 2 * (records.length + 1)) throw new Error('test node overflows')
    const b = Buffer.alloc(nodeSize)
    b.writeUInt32BE(fLink, 0)
    b.writeInt8(kind, 8)
    b[9] = height
    b.writeUInt16BE(records.length, 10)
    let off = 14
    records.forEach((r, i) => {
      b.writeUInt16BE(off, nodeSize - 2 * (i + 1))
      r.copy(b, off)
      off += r.length
    })
    b.writeUInt16BE(off, nodeSize - 2 * (records.length + 1))
    return b
  }

  private headerNode(nodeSize: number, totalNodes: number, usedNodes: number[], leaves: number[], maxKey: number, attributes: number, mapBytes: number, fLink: number): Buffer {
    const hdr = Buffer.alloc(106)
    hdr.writeUInt16BE(leaves.length ? 1 : 0, 0)
    hdr.writeUInt32BE(leaves[0] ?? 0, 2)
    hdr.writeUInt32BE(leaves[0] ?? 0, 10)
    hdr.writeUInt32BE(leaves[leaves.length - 1] ?? 0, 14)
    hdr.writeUInt16BE(nodeSize, 18)
    hdr.writeUInt16BE(maxKey, 20)
    hdr.writeUInt32BE(totalNodes, 22)
    hdr.writeUInt32BE(totalNodes - usedNodes.length, 26)
    hdr[37] = this.o.hfsx ? 0xbc : 0xcf
    hdr.writeUInt32BE(attributes, 38)
    const map = Buffer.alloc(mapBytes)
    for (const n of usedNodes) if (n < mapBytes * 8) map[n >> 3]! |= 0x80 >> (n & 7)
    return this.node(nodeSize, 1, 0, [hdr, Buffer.alloc(128), map], fLink)
  }

  build(): Buffer {
    const bs = this.blockSize
    // Extents overflow B-tree: header + one leaf.
    const extRecs = this.overflow
      .sort((a, b) => a.fileId - b.fileId || a.startBlock - b.startBlock)
      .map((r) => {
        const b = Buffer.alloc(12 + 64)
        b.writeUInt16BE(10, 0)
        b[2] = r.forkType
        b.writeUInt32BE(r.fileId, 4)
        b.writeUInt32BE(r.startBlock, 8)
        r.extents.forEach((e, i) => {
          b.writeUInt32BE(e.start, 12 + i * 8)
          b.writeUInt32BE(e.count, 16 + i * 8)
        })
        return b
      })
    const extNodeSize = 4096
    const extTotal = (this.extentsExt.count * bs) / extNodeSize
    const extLeaves = this.leafNodes(extRecs, extNodeSize)
    if (extLeaves.length > extTotal - 1) throw new Error('test extents file too small')
    const extUsed = [0, ...extLeaves.map((_, i) => i + 1)]
    const extBase = this.extentsExt.start * bs
    this.headerNode(extNodeSize, extTotal, extUsed, extUsed.slice(1), 10, 2, extNodeSize - 256, 0).copy(this.img, extBase)
    extLeaves.forEach((recs, i) => this.node(extNodeSize, -1, 1, recs).copy(this.img, extBase + (i + 1) * extNodeSize))

    // Catalog B-tree: header, leaves, stale nodes, then map nodes at the end.
    const ns = this.catalogNodeSize
    const total = this.catalogNodes
    const sorted = [...this.live].sort((a, b) => a.readUInt32BE(2) - b.readUInt32BE(2) || Buffer.compare(a.subarray(8, 2 + a.readUInt16BE(0)), b.subarray(8, 2 + b.readUInt16BE(0))))
    const leaves = this.leafNodes(sorted, ns)
    const headerMapBytes = this.o.headerMapBytes ?? ns - 256
    const mapNodeBytes = this.o.mapNodeBytes ?? ns - 18
    const mapNodes = total > headerMapBytes * 8 ? Math.ceil((total - headerMapBytes * 8) / (mapNodeBytes * 8)) : 0
    const leafNums = leaves.map((_, i) => i + 1)
    this.staleNodeNumbers = this.stale.map((_, i) => leaves.length + 1 + i)
    this.mapNodeNumbers = Array.from({ length: mapNodes }, (_, i) => total - mapNodes + i)
    if (leaves.length + this.stale.length + mapNodes + 1 > total) throw new Error('test catalog too small')
    const usedNodes = [0, ...leafNums, ...this.mapNodeNumbers]
    const write = (n: number, b: Buffer) => b.copy(this.img, this.catalogNodeOffset(n))
    write(0, this.headerNode(ns, total, usedNodes, leafNums, 516, 6, headerMapBytes, this.mapNodeNumbers[0] ?? 0))
    leaves.forEach((recs, i) => write(i + 1, this.node(ns, -1, 1, recs, i + 1 < leaves.length ? i + 2 : 0)))
    this.stale.forEach((recs, i) => write(this.staleNodeNumbers[i]!, this.node(ns, -1, 1, recs)))
    this.mapNodeNumbers.forEach((n, i) => {
      const map = Buffer.alloc(mapNodeBytes)
      const base = headerMapBytes * 8 + i * mapNodeBytes * 8
      for (const u of usedNodes) if (u >= base && u < base + mapNodeBytes * 8) map[(u - base) >> 3]! |= 0x80 >> ((u - base) & 7)
      write(n, this.node(ns, 2, 0, [map], this.mapNodeNumbers[i + 1] ?? 0))
    })

    // Allocation bitmap.
    const bm = this.allocExt.start * bs
    for (let i = 0; i < this.totalBlocks; i++) if (this.used[i]) this.img[bm + (i >> 3)]! |= 0x80 >> (i & 7)

    // Volume header.
    const h = this.img.subarray(1024, 1536)
    h.write(this.o.hfsx ? 'HX' : 'H+', 0, 'latin1')
    h.writeUInt16BE(this.o.hfsx ? 5 : 4, 2)
    h.writeUInt32BE(1 << 8, 4) // unmounted cleanly
    h.write('10.0', 8, 'latin1')
    h.writeUInt32BE(bs, 40)
    h.writeUInt32BE(this.totalBlocks, 44)
    h.writeUInt32BE(this.used.reduce((n, u) => n + (u ? 0 : 1), 0), 48)
    h.writeUInt32BE(this.nextId, 64)
    writeFork(h, 112, Math.ceil(this.totalBlocks / 8), [this.allocExt], bs)
    h.writeBigUInt64BE(BigInt(this.allocExt.count * bs), 112)
    writeFork(h, 192, this.extentsExt.count * bs, [this.extentsExt], bs)
    writeFork(h, 272, total * ns, this.catalogExts, bs)
    return this.img
  }
}

