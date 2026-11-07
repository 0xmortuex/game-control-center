// Keeps track of open sources (disks and images), runs two-stage scans and serves results.
// Electron-free so it can be tested with a helper running in-process.

import { EventEmitter } from 'node:events'
import type { HelperClient } from '../shared/client'
import type { DeviceLayout, FileEntry, FoundFile, PartitionInfo } from '../shared/types'
import { checkTarget, recoverFiles, type RecoverResult } from './recover'
import { filterSorted, queryResults, type ResultFilter, type ResultPage } from './results'
import type { WinDisk } from './windisks'

export interface SourceInfo {
  id: number
  kind: 'disk' | 'image'
  label: string
  size: number
  layout: DeviceLayout
  /** Drive letters on this source. Recovered files may not be saved to them. */
  letters: string[]
  /** Windows' view of the partitions (letters, labels), matched to `layout` by offset. */
  partitionLabels: Record<number, string>
}

interface Source extends SourceInfo {
  helper: HelperClient
  deviceId: number
}

export interface ScanRequest {
  sourceId: number
  offset: number
  size: number
  quick: boolean
  deep: boolean
  includeExisting?: boolean
}

export interface ScanProgress {
  scanId: number
  stage: string
  stageIndex: number
  stageCount: number
  done: number
  total: number
  found: number
}

export interface ScanDone {
  scanId: number
  cancelled: boolean
  /** Problems that stopped a stage. The other stages still ran. */
  errors: string[]
  /** Stages that were skipped and why. */
  notes: string[]
}

interface Scan {
  id: number
  source: Source
  files: FoundFile[]
  running: boolean
  cancelled: boolean
  helperScanId: number | null
  done?: ScanDone
}

export interface SessionDeps {
  launch(elevated: boolean): Promise<HelperClient>
  listDisks(): Promise<WinDisk[]>
  /** True when the app is already running as administrator, so no separate elevated helper is needed. */
  elevated: boolean
}

const PREVIEW_MAX = 16 * 1024 * 1024

export class Session extends EventEmitter {
  private deps: SessionDeps
  private helpers: { normal?: Promise<HelperClient>; admin?: Promise<HelperClient> } = {}
  private running = new Set<HelperClient>()
  private sources = new Map<number, Source>()
  private scans = new Map<number, Scan>()
  private nextSource = 1
  private nextScan = 1
  private nextFile = 1

  constructor(deps: SessionDeps) {
    super()
    this.deps = deps
  }

  private helper(admin: boolean): Promise<HelperClient> {
    const key = admin && !this.deps.elevated ? 'admin' : 'normal'
    let h = this.helpers[key]
    if (!h) {
      h = this.deps.launch(key === 'admin')
      this.helpers[key] = h
      // A failed launch is reported to the caller; forget it so the next attempt retries.
      h.then(
        (c) => {
          this.running.add(c)
          c.once('closed', () => {
            this.running.delete(c)
            delete this.helpers[key]
          })
        },
        () => delete this.helpers[key]
      )
    }
    return h
  }

  private async open(kind: 'disk' | 'image', path: string, label: string, params: object, letters: string[], labels: Record<number, string>): Promise<SourceInfo> {
    const helper = await this.helper(kind === 'disk')
    const { result } = await helper.request<{ deviceId: number; size: number; layout: DeviceLayout }>('open', { path, ...params })
    const src: Source = { id: this.nextSource++, kind, label, size: result.size, layout: result.layout, letters, partitionLabels: labels, helper, deviceId: result.deviceId }
    this.sources.set(src.id, src)
    return this.info(src)
  }

  private info(s: Source): SourceInfo {
    const { helper: _h, deviceId: _d, ...rest } = s
    return rest
  }

  openImage(path: string): Promise<SourceInfo> {
    const name = path.split(/[\\/]/).pop() ?? path
    return this.open('image', path, name, {}, [], {})
  }

  async openDisk(number: number): Promise<SourceInfo> {
    const disk = (await this.deps.listDisks()).find((d) => d.number === number)
    if (!disk) throw new Error(`Disk ${number} was not found`)
    const letters = disk.partitions.flatMap((p) => (p.letter ? [p.letter] : []))
    const labels: Record<number, string> = {}
    for (const p of disk.partitions) {
      const bits = [p.letter ? `${p.letter}:` : '', p.label ?? ''].filter(Boolean).join(' ')
      if (bits) labels[p.offset] = bits
    }
    return this.open('disk', `\\\\.\\PhysicalDrive${number}`, `Disk ${number}: ${disk.name}`, { size: disk.size, sectorSize: disk.sectorSize }, letters, labels)
  }

  partitionLabel(src: SourceInfo, p: PartitionInfo): string {
    const win = src.partitionLabels[p.offset]
    return `Partition ${p.index}${win ? ` (${win})` : ''}`
  }

  startScan(req: ScanRequest): number {
    const source = this.sources.get(req.sourceId)
    if (!source) throw new Error('Unknown source')
    if (!req.quick && !req.deep) throw new Error('Choose Quick Scan, Deep Scan or both')
    if (req.offset < 0 || req.size <= 0 || req.offset + req.size > source.size) throw new Error('Scan range is outside the source')
    const scan: Scan = { id: this.nextScan++, source, files: [], running: true, cancelled: false, helperScanId: null }
    this.scans.set(scan.id, scan)
    void this.run(scan, req)
    return scan.id
  }

  private async run(scan: Scan, req: ScanRequest): Promise<void> {
    const src = scan.source
    const errors: string[] = []
    const notes: string[] = []
    const stages: { name: string; mode: 'quick' | 'deep'; offset: number; size: number; volume?: string }[] = []
    const inRange = (p: PartitionInfo) => p.offset >= req.offset && p.offset + p.size <= req.offset + req.size
    const wholeDisk = !src.layout.partitions.some((p) => p.offset === req.offset && p.size === req.size)
    if (req.quick) {
      const parts = src.layout.partitions.filter(inRange)
      for (const p of parts) {
        const label = this.partitionLabel(src, p)
        if (p.fs === 'ntfs') notes.push(`${label}: Quick Scan does not support NTFS yet, so only Deep Scan covers it.`)
        else if (p.fs === null) notes.push(`${label}: no FAT or exFAT file system found, so only Deep Scan covers it.`)
        else stages.push({ name: `Quick Scan, ${label}`, mode: 'quick', offset: p.offset, size: p.size, volume: wholeDisk ? label : undefined })
      }
      if (!parts.length) notes.push('No partitions were found in this range, so Quick Scan had nothing to read.')
    }
    if (req.deep) stages.push({ name: 'Deep Scan', mode: 'deep', offset: req.offset, size: req.size })

    const quickStarts = new Set<number>()
    for (let i = 0; i < stages.length && !scan.cancelled; i++) {
      const st = stages[i]!
      try {
        await this.runStage(scan, st, i, stages.length, req.includeExisting === true, quickStarts)
      } catch (e) {
        errors.push(`${st.name}: ${(e as Error).message}`)
      }
    }
    scan.running = false
    scan.done = { scanId: scan.id, cancelled: scan.cancelled, errors, notes }
    this.emit('scan-done', scan.done)
  }

  private runStage(
    scan: Scan,
    st: { name: string; mode: 'quick' | 'deep'; offset: number; size: number; volume?: string },
    index: number,
    count: number,
    includeExisting: boolean,
    quickStarts: Set<number>
  ): Promise<void> {
    const h = scan.source.helper
    return new Promise((resolve, reject) => {
      let helperScanId: number | null = null
      // Events can arrive in the same chunk as the reply that tells us the helper's scan id.
      const early: [string, { scanId: number }][] = []
      const onFound = (m: { scanId: number; files: FileEntry[] }) => {
        if (helperScanId === null) return void early.push(['found', m])
        if (m.scanId !== helperScanId) return
        for (const f of m.files) {
          const first = f.extents[0]?.offset
          if (st.mode === 'quick' && first !== undefined && first >= 0) quickStarts.add(first)
          // Deep Scan finds many files Quick Scan already named; keep the named copy.
          if (st.mode === 'deep' && first !== undefined && quickStarts.has(first)) continue
          scan.files.push({ ...f, id: this.nextFile++, volume: st.volume })
        }
      }
      const onProgress = (m: { scanId: number; done: number; total: number }) => {
        if (helperScanId === null) return void early.push(['progress', m])
        if (m.scanId !== helperScanId) return
        this.emit('scan-progress', { scanId: scan.id, stage: st.name, stageIndex: index, stageCount: count, done: m.done, total: m.total, found: scan.files.length } satisfies ScanProgress)
      }
      const cleanup = () => {
        h.off('scan-found', onFound)
        h.off('scan-progress', onProgress)
        h.off('scan-done', onDone)
        h.off('closed', onClosed)
      }
      const onDone = (m: { scanId: number; cancelled: boolean; error?: string }) => {
        if (helperScanId === null) return void early.push(['done', m])
        if (m.scanId !== helperScanId) return
        cleanup()
        scan.helperScanId = null
        if (m.error) reject(new Error(m.error))
        else resolve()
      }
      const onClosed = (why: string) => {
        cleanup()
        reject(new Error(why))
      }
      h.on('scan-found', onFound)
      h.on('scan-progress', onProgress)
      h.on('scan-done', onDone)
      h.on('closed', onClosed)
      h.request<{ scanId: number }>('scan', { deviceId: scan.source.deviceId, mode: st.mode, offset: st.offset, size: st.size, includeExisting }).then(
        ({ result }) => {
          helperScanId = result.scanId
          scan.helperScanId = result.scanId
          for (const [kind, m] of early.splice(0)) {
            if (kind === 'found') onFound(m as never)
            else if (kind === 'progress') onProgress(m as never)
            else onDone(m as never)
          }
          if (scan.cancelled) void h.request('cancel', { scanId: result.scanId })
        },
        (e: Error) => {
          cleanup()
          reject(e)
        }
      )
    })
  }

  async cancelScan(scanId: number): Promise<void> {
    const scan = this.scan(scanId)
    scan.cancelled = true
    if (scan.helperScanId !== null) await scan.source.helper.request('cancel', { scanId: scan.helperScanId })
  }

  private scan(id: number): Scan {
    const s = this.scans.get(id)
    if (!s) throw new Error('Unknown scan')
    return s
  }

  query(scanId: number, filter: ResultFilter, offset: number, limit: number): ResultPage & { running: boolean } {
    const s = this.scan(scanId)
    return { ...queryResults(s.files, filter, offset, Math.min(limit, 1000)), running: s.running }
  }

  private async readFile(scan: Scan, f: FoundFile, offset: number, length: number): Promise<Buffer> {
    if (f.inline !== undefined) return Buffer.from(f.inline, 'base64').subarray(offset, offset + length)
    const { bin } = await scan.source.helper.request('read', { deviceId: scan.source.deviceId, extents: f.extents, offset, length })
    return bin ?? Buffer.alloc(0)
  }

  async preview(scanId: number, fileId: number): Promise<{ file: FoundFile; data: Buffer; truncated: boolean }> {
    const s = this.scan(scanId)
    const f = s.files.find((x) => x.id === fileId)
    if (!f) throw new Error('Unknown file')
    const len = Math.min(f.size, PREVIEW_MAX)
    return { file: f, data: await this.readFile(s, f, 0, len), truncated: len < f.size }
  }

  async recover(
    scanId: number,
    pick: { ids?: number[]; filter?: ResultFilter },
    targetDir: string,
    onProgress?: (done: number, total: number, bytes: number) => void
  ): Promise<RecoverResult> {
    const s = this.scan(scanId)
    await checkTarget(targetDir, s.source.letters)
    const ids = pick.ids ? new Set(pick.ids) : null
    const files = ids ? s.files.filter((f) => ids.has(f.id)) : filterSorted(s.files, pick.filter ?? {})
    if (!files.length) throw new Error('No files selected')
    return recoverFiles(files, targetDir, (f, off, len) => this.readFile(s, f, off, len), onProgress)
  }

  shutdown(): void {
    for (const c of this.running) c.close()
  }
}
