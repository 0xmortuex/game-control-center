/**
 * The space viewer's scanner and in-memory tree.
 *
 * Reading only. Links and junctions are never entered (they are counted), a
 * folder Windows will not open is counted and the scan carries on. Memory is
 * bounded for 1M+ files: one record per FOLDER, plus individual records only
 * for big files (1 MiB or more, at most 200 per folder, at most 400 000 in
 * total). Everything else in a folder is aggregated into one "small files"
 * entry that keeps its count and size.
 */
import path from 'node:path'
import { FILE_TYPE_IDS, type FileTypeId, type LargestFile, type SpaceNode, type SpaceSummary, type SpaceView } from '../../shared/tools'
import type { MftData, MftDir } from '../../shared/space-mft'
import { PathRefusedError, foldAscii, strictNormalize, type RealPathFn } from './allowlist'
import { isSkippable, mapLimit, realIo, throwIfAborted, type WalkIo } from './walk'

const win = path.win32
export const KEEP_MIN_BYTES = 1024 * 1024
export const KEEP_MAX_PER_DIR = 200
export const KEEP_MAX_TOTAL = 400_000
/** One folder view lists at most this many entries individually. */
export const MAX_VIEW_ROWS = 300
const LARGEST_KEPT = 100
const TYPE_COUNT = FILE_TYPE_IDS.length

const EXT_TYPES: Record<FileTypeId, string> = {
  video: 'mp4 mkv avi mov wmv webm flv m4v mpg mpeg bk2 usm ogv',
  audio: 'mp3 wav flac ogg m4a aac wma opus bank fsb wem',
  image: 'png jpg jpeg gif bmp webp tga dds psd tif tiff heic svg ico ktx ktx2 hdr exr',
  archive: 'zip rar 7z cab tar gz tgz bz2 xz zst pak vpk bsa ba2 wad pck bundle assets arc',
  document: 'pdf doc docx xls xlsx ppt pptx txt rtf odt ods md csv epub',
  code: 'js ts tsx jsx json xml html htm css py cs cpp h hpp c java rs go log db sqlite sqlite3 dat ini cfg yaml yml map lock',
  program: 'exe dll sys msi msix appx so ocx drv scr com node pdb lib obj',
  disc: 'iso vhd vhdx vmdk img wim esd bin vdi qcow2',
  other: ''
}
const EXT_TO_TYPE = new Map<string, FileTypeId>()
for (const id of FILE_TYPE_IDS) for (const ext of EXT_TYPES[id].split(' ')) if (ext !== '') EXT_TO_TYPE.set(ext, id)

export function fileType(name: string): FileTypeId {
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return 'other'
  return EXT_TO_TYPE.get(name.slice(dot + 1).toLowerCase()) ?? 'other'
}
const typeIndex = (t: FileTypeId): number => FILE_TYPE_IDS.indexOf(t)
export const typeIndexOf = typeIndex

interface Rec {
  kind: 'dir' | 'file'
  name: string
  parent: number
  size: number
  files: number
  /** Directory records only. */
  dirs: number[] | null
  keptFiles: number[] | null
  smallFiles: number
  smallBytes: number
  unreadable: boolean
  /** File records: the type index. Folder records: the slot in the per-type byte pool. */
  ty: number
}

export interface ScanOptions {
  io?: WalkIo
  signal?: AbortSignal
  /** How many folders are read at once. */
  concurrency?: number
  onProgress?: (p: { files: number; dirs: number; bytes: number; current: string }) => void
}

export class SpaceTree {
  private readonly recs: Rec[] = []
  private typePool = new Float64Array(1024 * TYPE_COUNT)
  private dirCount = 0
  private largestFiles: { id: number; size: number }[] = []
  private keptTotal = 0
  scannedFiles = 0
  scannedDirs = 0
  skippedLinks = 0
  unreadableDirs = 0
  unreadableSample: string[] = []
  elapsedMs = 0
  /** How it was scanned: by walking the folders, or from the disk's own file table (see tools/mft). */
  method: 'walk' | 'disk-index' = 'walk'
  /** Why the disk index was not used for this scan (the helper is not set up, the drive is not NTFS, ...); null when it was used or not tried. */
  diskIndexNote: string | null = null

  constructor(readonly rootPath: string) {}

  static async scan(rootPath: string, opts: ScanOptions = {}): Promise<SpaceTree> {
    const root = strictNormalize(rootPath)
    const tree = new SpaceTree(root)
    const started = Date.now()
    await tree.run(opts)
    if ((tree.recs[0] as Rec).unreadable) throw new Error(`${root} could not be opened (access denied or not found).`)
    tree.finish()
    tree.elapsedMs = Date.now() - started
    return tree
  }

  /**
   * A tree built from the per-folder totals of the disk-index scan instead of a walk. `rootPath` is a folder on the volume the
   * data came from (the drive itself, or a folder inside it): the tree is that folder and everything under it. The totals follow the
   * walk's rules: the biggest 400 000 big files are kept individually (the rest join their folder's small files), links are counted
   * and not entered. Throws when the folder is not in the data (the caller then walks instead).
   */
  static fromMft(rootPath: string, data: MftData, elapsedMs: number): SpaceTree {
    const root = strictNormalize(rootPath)
    const tree = new SpaceTree(root)
    tree.method = 'disk-index'
    const children = new Map<number, MftDir[]>()
    const byRef = new Map<number, MftDir>()
    for (const d of data.dirs) {
      byRef.set(d.ref, d)
      if (d.ref === d.parent) continue // the volume's root folder is its own parent
      let list = children.get(d.parent)
      if (!list) children.set(d.parent, (list = []))
      list.push(d)
    }
    // Find the folder to start from: the volume root, then one name at a time (NTFS names are not case-sensitive here).
    let startRef = 5
    for (const seg of root.slice(3).split('\\').filter((s) => s !== '')) {
      const next = (children.get(startRef) ?? []).find((d) => d.name.toLowerCase() === seg.toLowerCase() && !d.link)
      if (!next) throw new Error(`${root} is not in the disk index.`)
      startRef = next.ref
    }
    if (!byRef.has(startRef)) throw new Error(`${root} is not in the disk index.`)

    const idOfRef = new Map<number, number>()
    const apply = (d: MftDir, id: number): void => {
      const rec = tree.recs[id] as Rec
      rec.size = d.size
      rec.files = d.files
      rec.smallFiles = d.smallFiles
      rec.smallBytes = d.smallBytes
      if (d.types) for (let t = 0; t < TYPE_COUNT; t++) tree.typePool[rec.ty * TYPE_COUNT + t] = d.types[t] ?? 0
      tree.scannedFiles += d.files
      tree.skippedLinks += d.links
    }
    const rootId = tree.dirRec(root, -1)
    idOfRef.set(startRef, rootId)
    tree.scannedDirs = 1
    apply(byRef.get(startRef) as MftDir, rootId)
    // Breadth first, so a folder always comes after its parent (finish() relies on it).
    const queue = [startRef]
    for (let q = 0; q < queue.length; q++) {
      const ref = queue[q] as number
      const id = idOfRef.get(ref) as number
      for (const c of children.get(ref) ?? []) {
        if (c.link) {
          tree.skippedLinks++
          continue
        }
        const cid = tree.dirRec(c.name, id)
        ;((tree.recs[id] as Rec).dirs ??= []).push(cid)
        idOfRef.set(c.ref, cid)
        tree.scannedDirs++
        apply(c, cid)
        queue.push(c.ref)
      }
    }
    // The big files of the folders that are in the tree, the biggest KEEP_MAX_TOTAL of them kept individually.
    const inTree = data.bigFiles.filter((f) => idOfRef.has(f.dir))
    if (inTree.length > KEEP_MAX_TOTAL) inTree.sort((a, b) => b.size - a.size)
    const byDir = new Map<number, typeof inTree>()
    inTree.forEach((f, i) => {
      const dirId = idOfRef.get(f.dir) as number
      if (i >= KEEP_MAX_TOTAL) {
        const r = tree.recs[dirId] as Rec
        r.smallFiles++
        r.smallBytes += f.size
        return
      }
      let list = byDir.get(dirId)
      if (!list) byDir.set(dirId, (list = []))
      list.push(f)
    })
    for (const [dirId, list] of byDir) {
      list.sort((a, b) => b.size - a.size)
      for (const f of list) {
        const fid = tree.newRec({ kind: 'file', name: f.name, parent: dirId, size: f.size, files: 1, dirs: null, keptFiles: null, smallFiles: 0, smallBytes: 0, unreadable: false, ty: f.ty })
        ;((tree.recs[dirId] as Rec).keptFiles ??= []).push(fid)
        tree.keptTotal++
        tree.noteLargest(fid, f.size)
      }
    }
    tree.finish()
    tree.elapsedMs = elapsedMs
    return tree
  }

  private newRec(r: Rec): number {
    const id = this.recs.length
    this.recs.push(r)
    if (r.kind === 'dir') {
      r.ty = this.dirCount++ // the folder's slot in the per-type byte pool
      if (this.dirCount * TYPE_COUNT > this.typePool.length) {
        const bigger = new Float64Array(this.typePool.length * 2)
        bigger.set(this.typePool)
        this.typePool = bigger
      }
    }
    return id
  }

  private dirRec(name: string, parent: number): number {
    return this.newRec({ kind: 'dir', name, parent, size: 0, files: 0, dirs: null, keptFiles: null, smallFiles: 0, smallBytes: 0, unreadable: false, ty: 0 })
  }

  private async run(opts: ScanOptions): Promise<void> {
    const io = opts.io ?? realIo
    const concurrency = Math.max(1, opts.concurrency ?? 12)
    const root = this.dirRec(this.rootPath, -1)
    const queue: number[] = [root]
    let active = 0
    let failure: unknown = null
    let bytes = 0

    const scanDir = async (id: number): Promise<void> => {
      const rec = this.recs[id] as Rec
      const dirPath = this.pathOf(id)
      let entries
      try {
        entries = await io.readdir(dirPath)
      } catch (err) {
        if (!isSkippable(err)) throw err
        rec.unreadable = true
        this.unreadableDirs++
        if (this.unreadableSample.length < 50) this.unreadableSample.push(dirPath)
        return
      }
      this.scannedDirs++
      const fileNames: string[] = []
      for (const e of entries) {
        if (e.isLink) {
          this.skippedLinks++
        } else if (e.isDirectory) {
          const child = this.dirRec(e.name, id)
          ;(rec.dirs ??= []).push(child)
          queue.push(child)
        } else if (e.isFile) {
          fileNames.push(e.name)
        }
      }
      const stats = await mapLimit(fileNames, 8, async (n) => {
        try {
          return await io.lstat(win.join(dirPath, n))
        } catch (err) {
          if (isSkippable(err)) return null
          throw err
        }
      })
      const big: { name: string; size: number; ty: number }[] = []
      const poolBase = rec.ty * TYPE_COUNT
      fileNames.forEach((n, i) => {
        const st = stats[i]
        if (!st || !st.isFile || st.isLink) return
        const ty = typeIndex(fileType(n))
        rec.size += st.size
        rec.files++
        this.typePool[poolBase + ty] = (this.typePool[poolBase + ty] ?? 0) + st.size
        this.scannedFiles++
        bytes += st.size
        if (st.size >= KEEP_MIN_BYTES) big.push({ name: n, size: st.size, ty })
        else {
          rec.smallFiles++
          rec.smallBytes += st.size
        }
      })
      big.sort((a, b) => b.size - a.size)
      big.forEach((f, i) => {
        if (i < KEEP_MAX_PER_DIR && this.keptTotal < KEEP_MAX_TOTAL) {
          const fid = this.newRec({ kind: 'file', name: f.name, parent: id, size: f.size, files: 1, dirs: null, keptFiles: null, smallFiles: 0, smallBytes: 0, unreadable: false, ty: f.ty })
          ;(rec.keptFiles ??= []).push(fid)
          this.keptTotal++
          this.noteLargest(fid, f.size)
        } else {
          rec.smallFiles++
          rec.smallBytes += f.size
        }
      })
      opts.onProgress?.({ files: this.scannedFiles, dirs: this.scannedDirs, bytes, current: dirPath })
    }

    await new Promise<void>((resolve, reject) => {
      const pump = (): void => {
        if (failure) {
          if (active === 0) reject(failure)
          return
        }
        try {
          throwIfAborted(opts.signal)
        } catch (err) {
          failure = err
          if (active === 0) reject(err)
          return
        }
        while (active < concurrency && queue.length > 0) {
          const id = queue.pop() as number
          active++
          scanDir(id).then(
            () => {
              active--
              pump()
            },
            (err: unknown) => {
              active--
              failure = failure ?? err
              pump()
            }
          )
        }
        if (active === 0 && queue.length === 0) resolve()
      }
      pump()
    })
  }

  private noteLargest(id: number, size: number): void {
    const arr = this.largestFiles
    if (arr.length < LARGEST_KEPT) {
      arr.push({ id, size })
      return
    }
    let minIdx = 0
    for (let i = 1; i < arr.length; i++) if ((arr[i] as { size: number }).size < (arr[minIdx] as { size: number }).size) minIdx = i
    if (size > (arr[minIdx] as { size: number }).size) arr[minIdx] = { id, size }
  }

  /** Fold each folder's own files and its sub-folders into totals (children were created after their parent, so walking backwards sees them first). */
  private finish(): void {
    for (let id = this.recs.length - 1; id >= 0; id--) {
      const rec = this.recs[id] as Rec
      if (rec.kind !== 'dir' || rec.parent < 0) continue
      const parent = this.recs[rec.parent] as Rec
      parent.size += rec.size
      parent.files += rec.files
      const from = rec.ty * TYPE_COUNT
      const to = (parent.ty) * TYPE_COUNT
      for (let t = 0; t < TYPE_COUNT; t++) this.typePool[to + t] = (this.typePool[to + t] ?? 0) + (this.typePool[from + t] ?? 0)
    }
  }

  pathOf(id: number): string {
    const parts: string[] = []
    let cur = id
    for (;;) {
      const r = this.recs[cur]
      if (!r) throw new Error(`unknown node ${cur}`)
      if (r.parent < 0) {
        parts.push(r.name)
        break
      }
      parts.push(r.name)
      cur = r.parent
    }
    parts.reverse()
    const [root, ...rest] = parts
    return rest.length === 0 ? (root as string) : win.join(root as string, ...rest)
  }

  private dominantType(id: number): FileTypeId {
    const base = (this.recs[id] as Rec).ty * TYPE_COUNT
    let best = TYPE_COUNT - 1
    let bestBytes = -1
    for (let t = 0; t < TYPE_COUNT; t++) {
      const v = this.typePool[base + t] ?? 0
      if (v > bestBytes) {
        bestBytes = v
        best = t
      }
    }
    return FILE_TYPE_IDS[bestBytes > 0 ? best : TYPE_COUNT - 1] as FileTypeId
  }

  private node(id: number, parentSize: number): SpaceNode {
    const r = this.recs[id]
    if (!r) throw new Error(`unknown node ${id}`)
    const isDir = r.kind === 'dir'
    return {
      id,
      name: r.name,
      path: this.pathOf(id),
      kind: r.unreadable ? 'unreadable' : isDir ? 'dir' : 'file',
      size: r.size,
      files: r.files,
      percent: parentSize > 0 ? (r.size / parentSize) * 100 : 100,
      type: isDir ? this.dominantType(id) : (FILE_TYPE_IDS[r.ty] as FileTypeId),
      childCount: isDir ? (r.dirs?.length ?? 0) + (r.keptFiles?.length ?? 0) + (r.smallFiles > 0 ? 1 : 0) : 0
    }
  }

  get rootId(): number {
    return 0
  }

  has(id: number): boolean {
    return Number.isInteger(id) && id >= 0 && id < this.recs.length && !this.isDetached(id)
  }

  private detached = new Set<number>()
  private isDetached(id: number): boolean {
    let cur = id
    while (cur >= 0) {
      if (this.detached.has(cur)) return true
      cur = (this.recs[cur] as Rec).parent
    }
    return false
  }

  summary(): SpaceSummary {
    return {
      rootId: 0,
      root: this.node(0, (this.recs[0] as Rec).size),
      scannedFiles: this.scannedFiles,
      scannedDirs: this.scannedDirs,
      skippedLinks: this.skippedLinks,
      unreadableDirs: this.unreadableDirs,
      unreadableSample: this.unreadableSample,
      elapsedMs: this.elapsedMs,
      method: this.method,
      diskIndexNote: this.diskIndexNote
    }
  }

  view(id: number): SpaceView {
    if (!this.has(id)) throw new Error(`this folder is not in the scan (it may have been removed)`)
    const rec = this.recs[id] as Rec
    if (rec.kind !== 'dir') throw new Error('only folders can be opened')
    const trail: { id: number; name: string }[] = []
    for (let cur = id; cur >= 0; cur = (this.recs[cur] as Rec).parent) trail.push({ id: cur, name: (this.recs[cur] as Rec).name })
    trail.reverse()
    // The biggest MAX_VIEW_ROWS entries are listed one by one; everything else (and the small files)
    // is folded into one entry that keeps the count and the size.
    const ids = [...(rec.dirs ?? []), ...(rec.keptFiles ?? [])].filter((c) => !this.detached.has(c))
    ids.sort((x, y) => (this.recs[y] as Rec).size - (this.recs[x] as Rec).size)
    const shown = ids.slice(0, MAX_VIEW_ROWS)
    const children: SpaceNode[] = shown.map((c) => this.node(c, rec.size))
    let restItems = 0
    let restBytes = rec.smallBytes
    let restFiles = rec.smallFiles
    for (const c of ids.slice(MAX_VIEW_ROWS)) {
      const r = this.recs[c] as Rec
      restItems++
      restBytes += r.size
      restFiles += r.files
    }
    if (restItems > 0 || rec.smallFiles > 0) {
      const what = restItems > 0 ? `${(restItems + (rec.smallFiles > 0 ? 1 : 0)).toLocaleString('en-US')} smaller items` : `${rec.smallFiles.toLocaleString('en-US')} smaller files`
      children.push({
        id: -(id + 1),
        name: what,
        path: this.pathOf(id),
        kind: 'small-files',
        size: restBytes,
        files: restFiles,
        percent: rec.size > 0 ? (restBytes / rec.size) * 100 : 0,
        type: 'other',
        childCount: 0
      })
    }
    children.sort((a, b) => b.size - a.size)
    const typeBytes = {} as Record<FileTypeId, number>
    FILE_TYPE_IDS.forEach((t, i) => {
      typeBytes[t] = this.typePool[rec.ty * TYPE_COUNT + i] ?? 0
    })
    return { node: this.node(id, id === 0 ? rec.size : (this.recs[rec.parent] as Rec).size), trail, children, typeBytes }
  }

  largest(): LargestFile[] {
    return this.largestFiles
      .filter((f) => !this.isDetached(f.id))
      .sort((a, b) => b.size - a.size)
      .map((f) => {
        const r = this.recs[f.id] as Rec
        return { id: f.id, name: r.name, path: this.pathOf(f.id), size: r.size, type: FILE_TYPE_IDS[r.ty] as FileTypeId }
      })
  }

  // storagechat: begin (read-only lookup by path, for the storage chat's queries)
  /**
   * The folder with this path, or null when it is not in the scan. Case is folded for ASCII only
   * (as everywhere else here). Throws PathRefusedError for a path that is not a plain absolute path.
   * Files are not looked up: only folders have an id the viewer can open.
   */
  findByPath(p: string): number | null {
    const given = foldAscii(strictNormalize(p))
    const root = foldAscii(this.rootPath)
    if (given === root) return 0
    const prefix = root.endsWith('\\') ? root : root + '\\'
    if (!given.startsWith(prefix)) return null
    let cur = 0
    for (const seg of given.slice(prefix.length).split('\\')) {
      let next = -1
      for (const c of (this.recs[cur] as Rec).dirs ?? []) {
        if (!this.detached.has(c) && foldAscii((this.recs[c] as Rec).name) === seg) {
          next = c
          break
        }
      }
      if (next < 0) return null
      cur = next
    }
    return cur
  }
  // storagechat: end

  parentId(id: number): number {
    if (id <= 0 || !this.has(id)) throw new Error('that item is not in the scan')
    return (this.recs[id] as Rec).parent
  }

  /** A file or folder record's path, for the Explorer and Recycle Bin actions. Never the synthetic small-files entry. */
  actionPath(id: number): string {
    if (id <= 0 || !this.has(id)) throw new Error('that item is not in the scan (or it is the scanned folder itself)')
    return this.pathOf(id)
  }

  /** After a successful move to the Recycle Bin: take it (and its size) out of the totals of every folder above it. */
  removeNode(id: number): void {
    if (id <= 0 || !this.has(id)) throw new Error('that item is not in the scan')
    const rec = this.recs[id] as Rec
    const ty = rec.kind === 'file' ? rec.ty : -1
    const typeCopy = new Float64Array(TYPE_COUNT)
    if (rec.kind === 'dir') typeCopy.set(this.typePool.subarray(rec.ty * TYPE_COUNT, (rec.ty + 1) * TYPE_COUNT))
    else typeCopy[ty] = rec.size
    for (let cur = rec.parent; cur >= 0; cur = (this.recs[cur] as Rec).parent) {
      const p = this.recs[cur] as Rec
      p.size -= rec.size
      p.files -= rec.files
      const base = p.ty * TYPE_COUNT
      for (let t = 0; t < TYPE_COUNT; t++) this.typePool[base + t] = Math.max(0, (this.typePool[base + t] ?? 0) - (typeCopy[t] ?? 0))
    }
    this.detached.add(id)
  }
}

/** The path must be strictly inside the scanned folder and be exactly what Windows says it is. */
export function assertInsideScan(rootPath: string, candidate: string, realpath: RealPathFn): void {
  let given: string
  try {
    given = strictNormalize(candidate)
  } catch (err) {
    if (err instanceof PathRefusedError) throw new PathRefusedError(`${candidate}: ${err.message}`)
    throw err
  }
  const root = foldAscii(strictNormalize(rootPath))
  const rootPrefix = root.endsWith('\\') ? root : root + '\\'
  if (!foldAscii(given).startsWith(rootPrefix)) throw new PathRefusedError(`${candidate} is not inside the scanned folder`)
  const real = realpath(given)
  if (foldAscii(strictNormalize(real)) !== foldAscii(given)) {
    throw new PathRefusedError(`${candidate} really lives at ${real} (a short name, junction or link), so it is left alone`)
  }
}
