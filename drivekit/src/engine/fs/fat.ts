// FAT12 / FAT16 / FAT32 quick scan: reads the directory tree and reports deleted entries.
//
// When FAT deletes a file it marks the directory entry with 0xE5 and frees the cluster chain,
// but leaves the start cluster and size in place. So a deleted file is recovered by reading
// its clusters contiguously from the start cluster. That is exact for unfragmented files,
// which most files on removable media are.

import { categoryOf, extOf, type Extent, type FileEntry } from '../../shared/types'
import type { BlockDevice } from '../device'
import { mergeExtents, trimExtents } from '../extents'
import { joinPath, type QuickScanOptions, type QuickScanSummary } from './common'

export interface FatGeometry {
  type: 12 | 16 | 32
  bps: number
  spc: number
  reserved: number
  nfats: number
  rootEntries: number
  fatSize: number
  totalSectors: number
  rootCluster: number
  firstDataSector: number
  clusterCount: number
  clusterSize: number
}

const pow2 = (n: number) => n > 0 && (n & (n - 1)) === 0

export function parseFatBoot(b: Buffer): FatGeometry | null {
  if (b.length < 512 || b[510] !== 0x55 || b[511] !== 0xaa) return null
  if (b[0] !== 0xeb && b[0] !== 0xe9) return null
  const bps = b.readUInt16LE(11)
  const spc = b[13]
  const reserved = b.readUInt16LE(14)
  const nfats = b[16]
  const rootEntries = b.readUInt16LE(17)
  const tot16 = b.readUInt16LE(19)
  const fat16 = b.readUInt16LE(22)
  const tot32 = b.readUInt32LE(32)
  if (![512, 1024, 2048, 4096].includes(bps) || !pow2(spc) || reserved === 0 || nfats < 1 || nfats > 2) return null
  const fatSize = fat16 || b.readUInt32LE(36)
  const totalSectors = tot16 || tot32
  if (fatSize === 0 || totalSectors === 0) return null
  const rootDirSectors = Math.ceil((rootEntries * 32) / bps)
  const firstDataSector = reserved + nfats * fatSize + rootDirSectors
  if (firstDataSector >= totalSectors) return null
  const clusterCount = Math.floor((totalSectors - firstDataSector) / spc)
  const type = clusterCount < 4085 ? 12 : clusterCount < 65525 ? 16 : 32
  if (type === 32 && rootEntries !== 0) return null
  return {
    type,
    bps,
    spc,
    reserved,
    nfats,
    rootEntries,
    fatSize,
    totalSectors,
    rootCluster: type === 32 ? b.readUInt32LE(44) : 0,
    firstDataSector,
    clusterCount,
    clusterSize: bps * spc
  }
}

export function lfnChecksum(sfn: Buffer): number {
  let sum = 0
  for (let i = 0; i < 11; i++) sum = ((((sum & 1) << 7) | (sum >> 1)) + sfn[i]) & 0xff
  return sum
}

function lfnChars(b: Buffer, off: number): string {
  const units: number[] = []
  for (const [s, e] of [[1, 11], [14, 26], [28, 32]]) {
    for (let i = off + s; i < off + e; i += 2) units.push(b.readUInt16LE(i))
  }
  let out = ''
  for (const u of units) {
    if (u === 0x0000 || u === 0xffff) break
    out += String.fromCharCode(u)
  }
  return out
}

function sfnToName(sfn: Buffer, firstByte: number | null, ntRes: number): string {
  const raw = Buffer.from(sfn)
  if (firstByte !== null) raw[0] = firstByte
  if (raw[0] === 0x05) raw[0] = 0xe5
  let base = raw.toString('latin1', 0, 8).trimEnd()
  let ext = raw.toString('latin1', 8, 11).trimEnd()
  if (ntRes & 0x08) base = base.toLowerCase()
  if (ntRes & 0x10) ext = ext.toLowerCase()
  return ext ? `${base}.${ext}` : base
}

function fatDate(d: number, t: number): number | undefined {
  if (d === 0) return undefined
  const year = 1980 + (d >> 9)
  const month = (d >> 5) & 15
  const day = d & 31
  if (month < 1 || month > 12 || day < 1) return undefined
  return new Date(year, month - 1, day, t >> 11, (t >> 5) & 63, (t & 31) * 2).getTime()
}

export interface RawDirent {
  name: string
  deleted: boolean
  isDir: boolean
  cluster: number
  size: number
  mtime?: number
  /** True when the first character of a deleted short name is unknown. */
  guessedFirstChar: boolean
}

/** Parses a buffer of 32-byte FAT directory entries, deleted ones included. */
export function parseFatDir(buf: Buffer, fat32: boolean): RawDirent[] {
  const out: RawDirent[] = []
  let lfn: { chk: number; parts: string[] } | null = null
  for (let off = 0; off + 32 <= buf.length; off += 32) {
    const b0 = buf[off]
    if (b0 === 0x00) break
    const attr = buf[off + 11]
    const deleted = b0 === 0xe5
    if (attr === 0x0f) {
      const chk = buf[off + 13]
      if (!lfn || lfn.chk !== chk) lfn = { chk, parts: [] }
      lfn.parts.push(lfnChars(buf, off))
      continue
    }
    const sfn = buf.subarray(off, off + 11)
    const pending = lfn
    lfn = null
    if (attr & 0x08 || b0 === 0x2e) continue // volume label, "." and ".."
    let longName: string | null = null
    let firstByte: number | null = null
    if (pending) {
      const joined = pending.parts.slice().reverse().join('')
      if (!deleted) {
        if (lfnChecksum(sfn) === pending.chk) longName = joined
      } else {
        // The 0xE5 marker overwrote the first byte; find the byte that makes the checksum match.
        const probe = Buffer.from(sfn)
        for (let c = 0x20; c < 0x100 && firstByte === null; c++) {
          probe[0] = c
          if (lfnChecksum(probe) === pending.chk) firstByte = c
        }
        if (firstByte !== null) longName = joined
      }
    }
    const guessed = deleted && firstByte === null
    const name = longName || sfnToName(sfn, deleted ? (firstByte ?? 0x5f) : null, buf[off + 12])
    const hi = fat32 ? buf.readUInt16LE(off + 20) : 0
    out.push({
      name,
      deleted,
      isDir: (attr & 0x10) !== 0,
      cluster: (hi << 16) | buf.readUInt16LE(off + 26),
      size: buf.readUInt32LE(off + 28),
      mtime: fatDate(buf.readUInt16LE(off + 24), buf.readUInt16LE(off + 22)),
      guessedFirstChar: guessed
    })
  }
  return out
}

function looksLikeDirCluster(b: Buffer): boolean {
  for (let off = 0; off + 32 <= b.length; off += 32) {
    const b0 = b[off]
    if (b0 === 0x00) return off > 0
    const attr = b[off + 11]
    if (attr !== 0x0f && attr & 0xc0) return false
    if (b0 !== 0xe5 && b0 !== 0x2e && b0 < 0x20) return false
  }
  return true
}

function hasEndMarker(b: Buffer): boolean {
  for (let off = 0; off + 32 <= b.length; off += 32) if (b[off] === 0x00) return true
  return false
}

export async function scanFat(dev: BlockDevice, opts: QuickScanOptions): Promise<QuickScanSummary> {
  const g = parseFatBoot(await dev.read(0, 512))
  if (!g) throw new Error('Not a FAT volume')
  const fatBytes = g.fatSize * g.bps
  if (fatBytes > 512 * 1024 * 1024) throw new Error(`FAT is too large (${fatBytes} bytes)`)
  const fat = await dev.read(g.reserved * g.bps, fatBytes)
  const maxCluster = g.clusterCount + 1
  const eoc = g.type === 12 ? 0xff8 : g.type === 16 ? 0xfff8 : 0x0ffffff8

  const entry = (n: number): number => {
    if (g.type === 12) {
      const off = n + (n >> 1)
      if (off + 1 >= fat.length) return eoc
      const v = fat.readUInt16LE(off)
      return n & 1 ? v >> 4 : v & 0xfff
    }
    if (g.type === 16) return n * 2 + 1 < fat.length ? fat.readUInt16LE(n * 2) : eoc
    return n * 4 + 3 < fat.length ? fat.readUInt32LE(n * 4) & 0x0fffffff : eoc
  }
  const clusterOffset = (c: number) => (g.firstDataSector + (c - 2) * g.spc) * g.bps
  const validCluster = (c: number) => c >= 2 && c <= maxCluster

  const chain = (start: number): number[] => {
    const out: number[] = []
    let c = start
    while (validCluster(c) && out.length <= g.clusterCount) {
      out.push(c)
      const next = entry(c)
      if (next >= eoc || !validCluster(next)) break
      c = next
    }
    return out
  }
  const clusterExtents = (clusters: number[]): Extent[] =>
    mergeExtents(clusters.map((c) => ({ offset: clusterOffset(c), length: g.clusterSize })))

  const readClusters = async (clusters: number[]): Promise<Buffer> => {
    const parts: Buffer[] = []
    for (const e of clusterExtents(clusters)) parts.push(await dev.read(e.offset, e.length))
    return Buffer.concat(parts)
  }

  const visited = new Set<number>()
  const queue: { cluster: number; path: string; deleted: boolean }[] = []
  let count = 0
  let dirsDone = 0

  const handle = (entries: RawDirent[], path: string, parentDeleted: boolean) => {
    for (const d of entries) {
      const deleted = d.deleted || parentDeleted
      if (d.isDir) {
        if (!validCluster(d.cluster)) opts.unwalkableDir?.(joinPath(path, d.name), deleted, 'invalid start cluster')
        else if (!visited.has(d.cluster)) {
          visited.add(d.cluster)
          queue.push({ cluster: d.cluster, path: joinPath(path, d.name), deleted })
        }
        continue
      }
      if (!deleted && !opts.includeExisting) continue
      const ext = extOf(d.name)
      let extents: Extent[] = []
      let quality: FileEntry['quality'] = 'good'
      let note: string | undefined
      if (d.size > 0) {
        if (!deleted) {
          extents = trimExtents(clusterExtents(chain(d.cluster)), d.size)
        } else {
          const n = Math.ceil(d.size / g.clusterSize)
          if (!validCluster(d.cluster) || d.cluster + n - 1 > maxCluster) {
            quality = 'partial'
            note = 'Start cluster is invalid; data location lost'
          } else {
            const clusters = Array.from({ length: n }, (_, i) => d.cluster + i)
            if (clusters.some((c) => entry(c) !== 0)) quality = 'overwritten'
            extents = trimExtents(clusterExtents(clusters), d.size)
          }
        }
      }
      if (d.guessedFirstChar) note = note ?? 'First letter of the name was lost on deletion'
      count++
      opts.onFound({
        origin: 'fat',
        status: deleted ? 'deleted' : 'existing',
        name: d.name,
        dir: path,
        ext,
        category: categoryOf(ext),
        size: d.size,
        mtime: d.mtime,
        quality,
        extents,
        note
      })
    }
  }

  // Root directory.
  if (g.type === 32) {
    visited.add(g.rootCluster)
    handle(parseFatDir(await readClusters(chain(g.rootCluster)), true), '', false)
  } else {
    const rootOff = (g.reserved + g.nfats * g.fatSize) * g.bps
    handle(parseFatDir(await dev.read(rootOff, g.rootEntries * 32), false), '', false)
  }

  while (queue.length) {
    if (opts.signal?.aborted) return { fs: `fat${g.type}`, cancelled: true, count }
    const q = queue.shift()!
    let clusters: number[]
    if (!q.deleted) {
      clusters = chain(q.cluster)
    } else {
      // A deleted directory's chain is gone; read contiguous clusters while they still look like directory entries.
      clusters = []
      for (let c = q.cluster; validCluster(c) && clusters.length < 16; c++) {
        if (clusters.length && entry(c) !== 0) break
        const b = await dev.read(clusterOffset(c), g.clusterSize)
        if (!looksLikeDirCluster(b)) break
        clusters.push(c)
        if (hasEndMarker(b)) break
      }
      if (!clusters.length) {
        opts.unwalkableDir?.(q.path, true, 'no directory data found')
        continue
      }
    }
    const raw = await readClusters(clusters)
    if (!opts.checkDir || opts.checkDir(q.path, raw)) handle(parseFatDir(raw, g.type === 32), q.path, q.deleted)
    dirsDone++
    opts.onProgress?.(dirsDone, dirsDone + queue.length)
  }
  return { fs: `fat${g.type}`, cancelled: false, count }
}
