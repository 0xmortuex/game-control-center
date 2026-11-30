// exFAT quick scan. A deleted exFAT file keeps its whole entry set (file, stream, name entries)
// with the "in use" bit cleared, so name, size, start cluster and the NoFatChain flag survive.

import { categoryOf, extOf, type Extent, type FileEntry } from '../../shared/types'
import type { BlockDevice } from '../device'
import { mergeExtents, trimExtents } from '../extents'
import { Bitmap, joinPath, type QuickScanOptions, type QuickScanSummary } from './common'

export interface ExfatGeometry {
  bps: number
  clusterSize: number
  fatOffset: number
  fatLength: number
  heapOffset: number
  clusterCount: number
  rootCluster: number
}

export function parseExfatBoot(b: Buffer): ExfatGeometry | null {
  if (b.length < 512 || b.toString('latin1', 3, 11) !== 'EXFAT   ' || b[510] !== 0x55 || b[511] !== 0xaa) return null
  const bpsShift = b[108]
  const spcShift = b[109]
  if (bpsShift < 9 || bpsShift > 12 || spcShift > 25 - bpsShift) return null
  const bps = 1 << bpsShift
  return {
    bps,
    clusterSize: bps << spcShift,
    fatOffset: b.readUInt32LE(80) * bps,
    fatLength: b.readUInt32LE(84) * bps,
    heapOffset: b.readUInt32LE(88) * bps,
    clusterCount: b.readUInt32LE(92),
    rootCluster: b.readUInt32LE(96)
  }
}

/** exFAT timestamp (DOS-style date/time packed in 32 bits) to ms. */
function exfatTime(v: number): number | undefined {
  if (v === 0) return undefined
  const sec = (v & 31) * 2
  const min = (v >> 5) & 63
  const hour = (v >> 11) & 31
  const day = (v >> 16) & 31
  const month = (v >> 21) & 15
  const year = 1980 + (v >>> 25)
  if (month < 1 || month > 12 || day < 1) return undefined
  return new Date(year, month - 1, day, hour, min, sec).getTime()
}

export interface ExfatEntry {
  name: string
  deleted: boolean
  isDir: boolean
  cluster: number
  size: number
  noFatChain: boolean
  mtime?: number
}

/** Parses a directory's raw entries, including deleted entry sets. Also returns the allocation bitmap location if present. */
export function parseExfatDir(buf: Buffer): { entries: ExfatEntry[]; bitmap?: { cluster: number; length: number } } {
  const entries: ExfatEntry[] = []
  let bitmap: { cluster: number; length: number } | undefined
  for (let off = 0; off + 32 <= buf.length; off += 32) {
    const t = buf[off]
    if (t === 0x00) break
    if (t === 0x81 && !bitmap) bitmap = { cluster: buf.readUInt32LE(off + 20), length: Number(buf.readBigUInt64LE(off + 24)) }
    const code = t & 0x7f
    if (code !== 0x05) continue // primary File entry (in use 0x85, deleted 0x05)
    const inUse = (t & 0x80) !== 0
    const secondary = buf[off + 1]
    if (secondary < 2 || off + 32 * (secondary + 1) > buf.length) continue
    const s = off + 32
    if ((buf[s] & 0x7f) !== 0x40) continue // stream extension must follow
    const nameLen = buf[s + 3]
    let name = ''
    for (let i = 2; i <= secondary && name.length < nameLen; i++) {
      const n = off + 32 * i
      if ((buf[n] & 0x7f) !== 0x41) break
      name += buf.toString('utf16le', n + 2, n + 32)
    }
    name = name.slice(0, nameLen)
    if (!name) continue
    entries.push({
      name,
      deleted: !inUse,
      isDir: (buf.readUInt16LE(off + 4) & 0x10) !== 0,
      cluster: buf.readUInt32LE(s + 20),
      size: Number(buf.readBigUInt64LE(s + 24)),
      noFatChain: (buf[s + 1] & 0x02) !== 0,
      mtime: exfatTime(buf.readUInt32LE(off + 12))
    })
    off += 32 * secondary
  }
  return { entries, bitmap }
}

export async function scanExfat(dev: BlockDevice, opts: QuickScanOptions): Promise<QuickScanSummary> {
  const g = parseExfatBoot(await dev.read(0, 512))
  if (!g) throw new Error('Not an exFAT volume')
  if (g.fatLength > 512 * 1024 * 1024) throw new Error('FAT is too large')
  const fat = await dev.read(g.fatOffset, g.fatLength)
  const maxCluster = g.clusterCount + 1
  const valid = (c: number) => c >= 2 && c <= maxCluster
  const fatEntry = (c: number) => (c * 4 + 3 < fat.length ? fat.readUInt32LE(c * 4) : 0xffffffff)
  const offsetOf = (c: number) => g.heapOffset + (c - 2) * g.clusterSize

  const fatChain = (start: number, maxLen: number): number[] | null => {
    const out: number[] = []
    let c = start
    while (valid(c) && out.length < maxLen) {
      out.push(c)
      const n = fatEntry(c)
      if (n >= 0xfffffff8) return out
      if (!valid(n)) return null
      c = n
    }
    return out.length === maxLen ? out : null
  }
  const contiguous = (start: number, n: number) => Array.from({ length: n }, (_, i) => start + i)
  const toExtents = (clusters: number[]): Extent[] => mergeExtents(clusters.map((c) => ({ offset: offsetOf(c), length: g.clusterSize })))

  const clustersFor = (e: { cluster: number; size: number; noFatChain: boolean }, deleted: boolean): number[] | null => {
    const n = Math.max(1, Math.ceil(e.size / g.clusterSize))
    if (!valid(e.cluster) || e.cluster + (e.noFatChain ? n - 1 : 0) > maxCluster) return null
    if (e.noFatChain) return contiguous(e.cluster, n)
    // Windows leaves the FAT chain of a deleted file in place; use it if it is still consistent.
    const ch = fatChain(e.cluster, n)
    if (ch) return ch
    return deleted && e.cluster + n - 1 <= maxCluster ? contiguous(e.cluster, n) : null
  }

  const readClusters = async (clusters: number[]): Promise<Buffer> => {
    const parts: Buffer[] = []
    for (const x of toExtents(clusters)) parts.push(await dev.read(x.offset, x.length))
    return Buffer.concat(parts)
  }

  const rootClusters = fatChain(g.rootCluster, 4096) ?? [g.rootCluster]
  const root = parseExfatDir(await readClusters(rootClusters))
  let bitmap: Bitmap | null = null
  if (root.bitmap && valid(root.bitmap.cluster) && root.bitmap.length < 512 * 1024 * 1024) {
    const n = Math.ceil(root.bitmap.length / g.clusterSize)
    bitmap = new Bitmap((await readClusters(contiguous(root.bitmap.cluster, n))).subarray(0, root.bitmap.length))
  }
  // Bit 0 of the bitmap is cluster 2.
  const allocated = (c: number) => (bitmap ? bitmap.isSet(c - 2) : false)

  const visited = new Set<number>(rootClusters)
  const queue: { entries: ExfatEntry[]; path: string; deleted: boolean }[] = [{ entries: root.entries, path: '', deleted: false }]
  let count = 0
  let dirs = 0
  while (queue.length) {
    if (opts.signal?.aborted) return { fs: 'exfat', cancelled: true, count }
    const q = queue.shift()!
    for (const e of q.entries) {
      const deleted = e.deleted || q.deleted
      if (e.isDir) {
        const path = joinPath(q.path, e.name)
        if (!valid(e.cluster)) {
          opts.unwalkableDir?.(path, deleted, 'invalid start cluster')
          continue
        }
        if (visited.has(e.cluster)) continue
        if (e.size > 64 * 1024 * 1024) {
          opts.unwalkableDir?.(path, deleted, 'folder too large')
          continue
        }
        const cl = clustersFor(e, deleted)
        if (!cl) {
          opts.unwalkableDir?.(path, deleted, 'invalid cluster run')
          continue
        }
        cl.forEach((c) => visited.add(c))
        const raw = await readClusters(cl)
        if (opts.checkDir && !opts.checkDir(path, raw)) continue
        queue.push({ entries: parseExfatDir(raw).entries, path, deleted })
        continue
      }
      if (!deleted && !opts.includeExisting) continue
      const ext = extOf(e.name)
      let extents: Extent[] = []
      let quality: FileEntry['quality'] = 'good'
      let note: string | undefined
      if (e.size > 0) {
        const cl = clustersFor(e, deleted)
        if (!cl) {
          quality = 'partial'
          note = 'Data location lost'
        } else {
          extents = trimExtents(toExtents(cl), e.size)
          if (deleted && bitmap && cl.some(allocated)) quality = 'overwritten'
          if (deleted && !bitmap) quality = 'unknown'
        }
      }
      count++
      opts.onFound({
        origin: 'exfat',
        status: deleted ? 'deleted' : 'existing',
        name: e.name,
        dir: q.path,
        ext,
        category: categoryOf(ext),
        size: e.size,
        mtime: e.mtime,
        quality,
        extents,
        note
      })
    }
    dirs++
    opts.onProgress?.(dirs, dirs + queue.length)
  }
  return { fs: 'exfat', cancelled: false, count }
}
