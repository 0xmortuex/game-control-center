/**
 * Ties the Tools pieces to the app: one object the IPC handlers call.
 * Every system-changing action here is reached only from an explicit click in
 * the Tools page; nothing runs on a timer or by itself.
 *
 * Safe mode (GCC_SAFE_MODE=1): reading still works, every change raises
 * "Safe mode: ..." - except that when GCC_TOOLS_FIXTURE names a throwaway
 * folder, the cleaner and the space viewer work ONLY inside it (and delete
 * there directly), so a probe can exercise them without touching this PC.
 */
import fs from 'node:fs'
import path from 'node:path'
import {
  CLEAN_ALREADY_RUNNING,
  type CleanCategoryId,
  type CleanMode,
  type CleanState,
  type CleanFileList,
  type CleanLogEntry,
  type CleanResult,
  type CleanScanResult,
  type LargestFile,
  type LauncherInfo,
  type MemorySnapshot,
  type SpaceDrive,
  type SpaceSummary,
  type SpaceView,
  type ToolsProgress,
  type TrimRequestItem,
  type TrimResult
} from '../../shared/tools'
import { PathRefusedError, foldAscii, strictNormalize } from './allowlist'
import { listFiles, runClean, scanCategories, selectionTotals, type CleanScan, type CleanerEnv } from './cleaner'
import { detectAll, launchTool, type DetectDeps, type SpawnFn } from './launchers'
import { memorySnapshot, trimProcesses, type MemoryDeps } from './memory'
import { assertInsideScan, SpaceTree } from './space'
import type { DiskIndexOptions, DiskIndexResult } from './mft/client'
import { ScanCancelledError } from './walk'
import { ToolsStore } from './store'
import { emptyRecycleBin, queryRecycleBin } from './win32-tools'

export interface ToolsServiceDeps {
  safeMode: boolean
  dataDir: string
  /** GCC_TOOLS_FIXTURE: honoured only in safe mode. */
  fixtureDir: string | null
  env: NodeJS.ProcessEnv
  tempDir: string
  ownFolders: string[]
  ownPids: () => number[]
  ownExePath: string
  gameExes: () => string[]
  gamePids: () => number[]
  send: (progress: ToolsProgress) => void
  trashItem: (p: string) => Promise<void>
  showInFolder: (p: string) => void
  pickFolder: () => Promise<string | null>
  spawn: SpawnFn
  readShortcut: (lnk: string) => string | null
  detect: Pick<DetectDeps, 'readUninstallEntries'>
  /** Reads one NTFS drive's file table through the admin helper (tools/mft). Absent: the space viewer always walks the folders. Rejects when the helper is not set up or the drive is not NTFS. */
  diskIndex?: (drive: string, opts: DiskIndexOptions) => Promise<DiskIndexResult>
  memory: Pick<MemoryDeps, 'readProcesses' | 'readMemoryInfo' | 'emptyWorkingSet'>
  log: (line: string) => void
}

const SAFE = 'Safe mode: nothing is changed on this PC.'

function realRealpathSync(p: string): string {
  return fs.realpathSync.native(p)
}

export class ToolsService {
  private readonly store: ToolsStore
  private scan: { id: string; data: CleanScan; result: CleanScanResult } | null = null
  private scanCounter = 0
  private cleanAbort: AbortController | null = null
  private cleaning = false
  /** What a page that opens mid-run needs; kept current on every file, not only on the throttled events. */
  private run: Omit<CleanState, 'running' | 'result'> | null = null
  private lastResult: CleanResult | null = null
  private spaceTree: SpaceTree | null = null
  private spaceAbort: AbortController | null = null
  private lastProgress = 0
  // storagechat: begin (read-only hooks for the storage chat: it is told when a scan finishes and may read the scan and the last cleaner scan)
  onSpaceScanned: ((tree: SpaceTree) => void) | null = null
  currentSpaceTree(): SpaceTree | null {
    return this.spaceTree
  }
  lastCleanScanResult(): CleanScanResult | null {
    return this.scan?.result ?? null
  }
  // storagechat: end

  constructor(private readonly deps: ToolsServiceDeps) {
    this.store = new ToolsStore(deps.dataDir)
  }

  private get fixture(): string | null {
    return this.deps.safeMode ? this.deps.fixtureDir : null
  }

  private progress(p: ToolsProgress, force = false): void {
    const now = Date.now()
    if (!force && now - this.lastProgress < 120) return
    this.lastProgress = now
    this.deps.send(p)
  }

  // ---- launcher cards ------------------------------------------------------
  private detectDeps(): DetectDeps {
    const e = this.deps.env
    const shortcutDirs = [e['ProgramData'] ? path.win32.join(e['ProgramData'], 'Microsoft', 'Windows', 'Start Menu', 'Programs') : null, e['APPDATA'] ? path.win32.join(e['APPDATA'], 'Microsoft', 'Windows', 'Start Menu', 'Programs') : null].filter(
      (x): x is string => x !== null
    )
    return {
      isFile: (p) => {
        try {
          return fs.statSync(p).isFile()
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false
          throw err
        }
      },
      readUninstallEntries: this.deps.detect.readUninstallEntries,
      listShortcuts: async () => {
        const out: string[] = []
        const walk = async (dir: string, depth: number): Promise<void> => {
          let entries
          try {
            entries = await fs.promises.readdir(dir, { withFileTypes: true })
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
            throw err
          }
          for (const en of entries) {
            const full = path.win32.join(dir, en.name)
            if (en.isDirectory() && depth < 3) await walk(full, depth + 1)
            else if (en.isFile() && en.name.toLowerCase().endsWith('.lnk')) out.push(full)
          }
        }
        for (const d of shortcutDirs) await walk(d, 0)
        return out
      },
      resolveShortcut: this.deps.readShortcut,
      env: { programFiles: e['ProgramFiles'] ?? null, programFilesX86: e['ProgramFiles(x86)'] ?? null }
    }
  }

  launchers(): Promise<LauncherInfo[]> {
    return detectAll(this.detectDeps())
  }

  async launch(id: string): Promise<void> {
    if (this.deps.safeMode) throw new Error(`Safe mode: ${id} is not launched.`)
    const exe = await launchTool(id, this.detectDeps(), this.deps.spawn)
    this.deps.log(`tools: started ${exe}`)
  }

  // ---- disk cleaner --------------------------------------------------------
  private cleanerEnv(): CleanerEnv {
    const fx = this.fixture
    if (fx) {
      return {
        tempDir: path.join(fx, 'Local', 'Temp'),
        localAppData: path.join(fx, 'Local'),
        appData: path.join(fx, 'Roaming'),
        programData: path.join(fx, 'ProgramData'),
        systemRoot: path.join(fx, 'Windows')
      }
    }
    const e = this.deps.env
    const need = (name: string): string => {
      const v = e[name]
      if (!v) throw new Error(`The environment variable ${name} is not set, so the junk locations cannot be found.`)
      return v
    }
    return { tempDir: this.deps.tempDir, localAppData: need('LOCALAPPDATA'), appData: need('APPDATA'), programData: need('ProgramData'), systemRoot: need('SystemRoot') }
  }

  async cleanScan(): Promise<CleanScanResult> {
    if (this.cleaning) throw new Error(CLEAN_ALREADY_RUNNING)
    this.cleanAbort?.abort()
    const ac = new AbortController()
    this.cleanAbort = ac
    const data = await scanCategories({
      env: this.cleanerEnv(),
      now: Date.now(),
      excluded: this.deps.ownFolders,
      signal: ac.signal,
      onProgress: (done, bytes, label) => this.progress({ job: 'clean-scan', done, bytes, label })
    })
    if (this.cleanAbort === ac) this.cleanAbort = null
    let recycleBin: CleanScanResult['recycleBin']
    if (this.fixture) {
      recycleBin = { ok: false, error: 'Not read in a safe-mode fixture run.' }
    } else {
      try {
        recycleBin = { ok: true, ...queryRecycleBin() }
      } catch (err) {
        recycleBin = { ok: false, error: (err as Error).message }
      }
    }
    const id = `scan-${++this.scanCounter}`
    const result: CleanScanResult = { scanId: id, at: Date.now(), categories: data.categories, recycleBin, excludedOwnFolder: this.deps.ownFolders[0] ?? null }
    this.scan = { id, data, result }
    this.progress({ job: 'clean-scan', done: 0, bytes: 0, label: '' }, true)
    return result
  }

  cleanCancel(): void {
    if (this.cleaning && this.run) this.run.cancelling = true
    this.cleanAbort?.abort()
    this.spaceAbort?.abort()
  }

  private currentScan(scanId: string): { id: string; data: CleanScan; result: CleanScanResult } {
    if (!this.scan || this.scan.id !== scanId) throw new Error('This list is out of date. Scan again.')
    return this.scan
  }

  cleanFiles(scanId: string, id: CleanCategoryId): CleanFileList {
    return listFiles(this.currentScan(scanId).data, id, 500)
  }

  /** The running state, or the result of the last run, for a page that was away while it ran. */
  cleanState(): CleanState {
    const r = this.run
    return {
      running: this.cleaning,
      cancelling: r?.cancelling ?? false,
      startedAt: r?.startedAt ?? 0,
      done: r?.done ?? 0,
      bytes: r?.bytes ?? 0,
      total: r?.total ?? 0,
      totalBytes: r?.totalBytes ?? 0,
      label: r?.label ?? '',
      mode: r?.mode ?? null,
      result: this.lastResult
    }
  }

  async cleanRun(scanId: string, ids: CleanCategoryId[], expectedCount: number, expectedBytes: number, mode: CleanMode): Promise<CleanResult> {
    if (this.deps.safeMode && !this.fixture) throw new Error(`${SAFE} (Scanning works; deleting does not.)`)
    if (this.cleaning) throw new Error(CLEAN_ALREADY_RUNNING)
    const cur = this.currentScan(scanId)
    if (ids.length === 0) throw new Error('No category is ticked.')
    const totals = selectionTotals(cur.data, ids)
    if (totals.count !== expectedCount || totals.bytes !== expectedBytes) {
      throw new Error(`The list changed since you confirmed it (now ${totals.count} files, ${totals.bytes} bytes). Scan again.`)
    }
    this.cleaning = true
    const ac = new AbortController()
    this.cleanAbort = ac
    const startedAt = Date.now()
    const run = { cancelling: false, startedAt, done: 0, bytes: 0, total: totals.count, totalBytes: totals.bytes, label: '', mode }
    this.run = run
    this.lastResult = null
    const sendRun = (force: boolean): void =>
      this.progress({ job: 'clean-run', done: run.done, bytes: run.bytes, label: run.label, total: run.total, totalBytes: run.totalBytes, startedAt }, force)
    sendRun(true)
    try {
      const direct = this.fixture !== null
      const result = await runClean(cur.data, ids, {
        mode,
        trash: direct ? (p) => fs.promises.unlink(p) : this.deps.trashItem,
        unlink: (p) => fs.promises.unlink(p),
        lstat: async (p) => {
          const s = await fs.promises.lstat(p)
          return { size: s.size, isFile: s.isFile(), isLink: s.isSymbolicLink() }
        },
        realpath: realRealpathSync,
        signal: ac.signal,
        onStart: (total, totalBytes) => {
          run.total = total
          run.totalBytes = totalBytes
          sendRun(true)
        },
        onProgress: (done, bytes, label) => {
          run.done = done
          run.bytes = bytes
          run.label = path.win32.dirname(label)
          sendRun(false)
        }
      })
      result.directInSafeMode = direct
      const entry: CleanLogEntry = {
        at: result.at,
        categories: ids,
        removedCount: result.removedCount,
        removedBytes: result.removedBytes,
        trashedCount: result.trashedCount,
        permanentCount: result.permanentCount,
        skippedCount: result.skippedCount
      }
      this.store.appendLog(entry)
      this.deps.log(
        `tools: cleaned ${result.removedCount} files (${result.removedBytes} bytes, ${mode === 'delete' ? 'deleted for good' : 'Recycle Bin'}), ${result.skippedCount} skipped${result.cancelled ? `, stopped early with ${result.leftCount} left` : ''}, categories ${ids.join(',')}`
      )
      this.scan = null // the list is stale now; the page scans again
      this.lastResult = result
      return result
    } finally {
      this.cleaning = false
      this.run = null
      if (this.cleanAbort === ac) this.cleanAbort = null
      // The end of the run: clean-run with an empty label (the page re-reads cleanState, which holds the result).
      this.progress({ job: 'clean-run', done: 0, bytes: 0, label: '' }, true)
    }
  }

  cleanLog(): CleanLogEntry[] {
    return this.store.read().cleanLog
  }

  async emptyRecycleBin(): Promise<{ bytes: number; items: number }> {
    if (this.deps.safeMode) throw new Error(`${SAFE} The Recycle Bin is not emptied.`)
    const before = queryRecycleBin()
    if (before.items === 0) return { bytes: 0, items: 0 }
    emptyRecycleBin()
    this.deps.log(`tools: emptied the Recycle Bin (${before.items} items, ${before.bytes} bytes)`)
    return before
  }

  // ---- space viewer --------------------------------------------------------
  async spaceDrives(): Promise<SpaceDrive[]> {
    if (this.fixture) {
      const dir = path.join(this.fixture, 'Space')
      const s = await fs.promises.statfs(dir)
      return [{ path: dir, totalBytes: s.blocks * s.bsize, freeBytes: s.bavail * s.bsize }]
    }
    const out: SpaceDrive[] = []
    for (let c = 67; c <= 90; c++) {
      const root = `${String.fromCharCode(c)}:\\`
      try {
        const s = await fs.promises.statfs(root)
        out.push({ path: root, totalBytes: s.blocks * s.bsize, freeBytes: s.bavail * s.bsize })
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        // A letter with no drive, or a drive with no disc/card in it, is simply not listed.
        if (code === 'ENOENT' || code === 'ENXIO' || code === 'EIO' || code === 'EPERM' || code === 'EACCES' || code === 'UNKNOWN') continue
        throw err
      }
    }
    return out
  }

  async spacePick(): Promise<string | null> {
    if (this.fixture) throw new Error('Safe mode fixture run: pick from the list instead.')
    return this.deps.pickFolder()
  }

  private assertScannable(p: string): string {
    const norm = strictNormalize(p)
    const fx = this.fixture
    if (fx) {
      const inside = foldAscii(norm) === foldAscii(strictNormalize(fx)) || foldAscii(norm).startsWith(foldAscii(strictNormalize(fx)) + '\\')
      if (!inside) throw new PathRefusedError('Safe mode fixture run: only the fixture folder can be scanned.')
    }
    return norm
  }

  async spaceScan(p: string): Promise<SpaceSummary> {
    const root = this.assertScannable(p)
    this.spaceAbort?.abort()
    const ac = new AbortController()
    this.spaceAbort = ac
    this.spaceTree = null
    try {
      const tree = await this.buildSpaceTree(root, ac)
      this.spaceTree = tree
      this.onSpaceScanned?.(tree) // storagechat
      this.progress({ job: 'space-scan', done: 0, bytes: 0, label: '' }, true)
      return tree.summary()
    } catch (err) {
      this.progress({ job: 'space-scan', done: 0, bytes: 0, label: '' }, true)
      throw err
    } finally {
      if (this.spaceAbort === ac) this.spaceAbort = null
    }
  }

  /**
   * The disk index (the file table, read by the admin helper) when it can be used, else a walk of the folders. The index covers whole drives
   * in seconds; a folder inside a drive is cut out of it. Any reason the index could not be used is kept for the page to show.
   */
  private async buildSpaceTree(root: string, ac: AbortController): Promise<SpaceTree> {
    let note: string | null = null
    if (this.deps.diskIndex && !this.deps.safeMode && /^[A-Za-z]:\\/.test(root)) {
      const started = Date.now()
      try {
        const read = await this.deps.diskIndex(root.slice(0, 1), {
          signal: ac.signal,
          log: this.deps.log,
          onProgress: (p) => this.progress({ job: 'space-scan', done: p.files, bytes: 0, label: `Reading the disk index (${p.total > 0 ? Math.min(100, Math.round((p.records / p.total) * 100)) : 0} %)` })
        })
        const tree = SpaceTree.fromMft(root, read.data, Date.now() - started)
        this.deps.log(`tools: ${root} read from the disk index in ${tree.elapsedMs} ms (${read.records} records, ${tree.scannedFiles} files)`)
        return tree
      } catch (err) {
        if (err instanceof ScanCancelledError || ac.signal.aborted) throw err
        note = (err as Error).message
        this.deps.log(`tools: the disk index was not used for ${root} (${note}); walking the folders instead`)
      }
    }
    const tree = await SpaceTree.scan(root, {
      signal: ac.signal,
      onProgress: (pr) => this.progress({ job: 'space-scan', done: pr.files, bytes: pr.bytes, label: pr.current })
    })
    tree.diskIndexNote = note
    return tree
  }

  private tree(): SpaceTree {
    if (!this.spaceTree) throw new Error('Nothing is scanned yet. Choose a drive or folder and scan it.')
    return this.spaceTree
  }

  spaceView(id: number): SpaceView {
    return this.tree().view(id)
  }

  spaceLargest(): LargestFile[] {
    return this.tree().largest()
  }

  async spaceTrash(id: number): Promise<SpaceView> {
    if (this.deps.safeMode && !this.fixture) throw new Error(`${SAFE} Nothing is moved to the Recycle Bin.`)
    const tree = this.tree()
    const target = tree.actionPath(id)
    assertInsideScan(tree.rootPath, target, realRealpathSync)
    const parent = tree.parentId(id)
    if (this.fixture) await fs.promises.rm(target, { recursive: true })
    else await this.deps.trashItem(target)
    tree.removeNode(id)
    this.deps.log(`tools: moved ${target} out of the space viewer scan${this.fixture ? ' (fixture: deleted directly)' : ' to the Recycle Bin'}`)
    return tree.view(parent)
  }

  spaceReveal(id: number): void {
    if (this.deps.safeMode) throw new Error(`${SAFE} Explorer is not opened.`)
    const tree = this.tree()
    const target = tree.actionPath(id)
    assertInsideScan(tree.rootPath, target, realRealpathSync)
    this.deps.showInFolder(target)
  }

  // ---- memory ----------------------------------------------------------------
  private memoryDeps(): MemoryDeps {
    return {
      ...this.deps.memory,
      context: () => ({
        systemRoot: this.deps.env['SystemRoot'] ?? 'C:\\Windows',
        ownPids: new Set(this.deps.ownPids()),
        ownExePath: this.deps.ownExePath,
        gameExes: new Set(this.deps.gameExes().map((e) => foldAscii(e))),
        gamePids: new Set(this.deps.gamePids())
      }),
      now: () => Date.now()
    }
  }

  memory(): MemorySnapshot {
    return memorySnapshot(this.memoryDeps())
  }

  trim(items: TrimRequestItem[]): TrimResult {
    if (this.deps.safeMode) throw new Error(`${SAFE} No process is trimmed.`)
    const r = trimProcesses(items, this.memoryDeps())
    this.deps.log(`tools: trimmed ${r.items.filter((i) => i.ok).length} processes, ${r.freedBytes} bytes out of working sets`)
    return r
  }
}
