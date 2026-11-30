/**
 * Safe Run service: checks the file, builds the throwaway folder and the .wsb file, starts Windows
 * Sandbox through the injected launcher, watches the results folder, and keeps the run list in
 * saferun.json (its own file).
 *
 * The host never executes the chosen file: it is hashed, copied once into the run's read-only
 * input folder, and only the sandbox's recorder starts it. The only thing started on this PC is
 * WindowsSandbox.exe itself, through `deps.launch`, and the only process this service ever
 * closes is that very child, through the handle it was given.
 */
import fs from 'node:fs'
import path from 'node:path'
import {
  BOOT_GRACE_SEC,
  buildGuestConfig,
  buildWsb,
  createDefaultSafeRunFile,
  extensionOf,
  MAX_RUNS,
  MAX_SAMPLE_BYTES,
  RESULT_DONE,
  RESULT_ERRORS,
  RESULT_EVENTS,
  RUN_ID_RE,
  SAFERUN_FILE,
  SAFERUN_FILE_VERSION,
  SafeRunError,
  sampleNameProblem,
  sampleWarnings,
  saferunFileSchema,
  SHOT_NAME_RE,
  type ActivePhase,
  type ActiveRun,
  type FeatureStatus,
  type PickedFile,
  type RunRecord,
  type RunState,
  type SafeRunFile,
  type SafeRunSnapshot,
  type StartOptions
} from '../../shared/saferun'
import { RECORDER_SCRIPT } from '../../shared/saferun-guest'
import {
  buildReport,
  MAX_DONE_BYTES,
  MAX_ERRORS_BYTES,
  MAX_EVENTS_BYTES,
  parseResults,
  reportToText,
  type Report,
  type RunReportView
} from '../../shared/saferun-report'
import { VersionedStore, type VersionedFileSpec } from '../versioned-store'
import { fmt, t } from '../i18n'

// saferun: begin

export const SAFERUN_SPEC: VersionedFileSpec<SafeRunFile> = {
  label: SAFERUN_FILE,
  version: SAFERUN_FILE_VERSION,
  schema: saferunFileSchema,
  migrations: {},
  createDefault: createDefaultSafeRunFile
}

/** The one Windows Sandbox process this service started. */
export interface SandboxHandle {
  /** Why starting it failed after the call returned (for example the program was not found), or null. */
  readonly error: string | null
  readonly exited: boolean
  /** Close the process this handle was given. Never a lookup by name. */
  kill(): void
}

export interface SafeRunDeps {
  /** <data dir>\saferun */
  rootDir: string
  filePath: string
  safeMode: boolean
  now: () => Date
  newId: () => string
  sleep: (ms: number) => Promise<void>
  detect: () => Promise<FeatureStatus>
  choosePath: () => Promise<string | null>
  hashFile: (file: string) => Promise<string>
  readSignature: (file: string) => Promise<{ status: string; subject: string | null }>
  launch: (wsbPath: string) => SandboxHandle
  redact: (text: string) => string
  chooseSavePath: (defaultName: string) => Promise<string | null>
  /** Seconds past the limit before the host closes the sandbox window it opened. */
  bootGraceSec?: number
}

const MAX_SHOT_BYTES = 8 * 1024 * 1024
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

interface ActiveState {
  run: ActiveRun
  handle: SandboxHandle | null
  cancel: boolean
}

export class SafeRunService {
  private readonly store: VersionedStore<SafeRunFile>
  private feature: FeatureStatus | null = null
  private picked: { filePath: string; name: string; sizeBytes: number; sha256: string; signature: RunRecord['signature'] } | null = null
  private active: ActiveState | null = null
  private watcher: Promise<void> | null = null

  constructor(private readonly d: SafeRunDeps) {
    this.store = VersionedStore.open(d.filePath, SAFERUN_SPEC)
    // A run that was "running" when the app closed has no watcher any more.
    if (!this.store.loadError && this.store.get().runs.some((r) => r.state === 'running')) {
      this.store.update((f) => ({
        ...f,
        runs: f.runs.map((r) => (r.state === 'running' ? { ...r, state: 'interrupted' as const, endedAt: d.now().toISOString(), error: t('saferun.err.interrupted') } : r))
      }))
    }
  }

  get loadError(): string | null {
    return this.store.loadError
  }

  /** For tests and shutdown: resolves when no run is being watched. */
  whenIdle(): Promise<void> {
    return this.watcher ?? Promise.resolve()
  }

  async snapshot(recheck = false): Promise<SafeRunSnapshot> {
    if (recheck || this.feature === null) this.feature = await this.d.detect()
    return {
      feature: this.feature,
      runs: [...this.store.get().runs].sort((a, b) => b.startedAt.localeCompare(a.startedAt)),
      active: this.active ? { ...this.active.run } : null,
      loadError: this.store.loadError,
      safeMode: this.d.safeMode
    }
  }

  resetBroken(): Promise<SafeRunSnapshot> {
    this.store.resetBroken()
    return this.snapshot()
  }

  // ---- choosing the file ----

  async pick(): Promise<PickedFile | null> {
    const chosen = await this.d.choosePath()
    if (chosen === null) return null
    const st = fs.lstatSync(chosen)
    if (!st.isFile()) throw new SafeRunError(t('saferun.err.notPlainFile'))
    const name = path.basename(chosen)
    const problem = sampleNameProblem(name, t)
    if (problem) throw new SafeRunError(problem)
    if (st.size === 0) throw new SafeRunError(t('saferun.err.emptyFile'))
    if (st.size > MAX_SAMPLE_BYTES) {
      throw new SafeRunError(t('saferun.err.tooBig', { size: fmt().number(Math.round(st.size / 1024 / 1024), { useGrouping: false }), max: MAX_SAMPLE_BYTES / 1024 / 1024 }))
    }
    const warn = sampleWarnings(chosen)
    if (warn.antiCheat) {
      throw new SafeRunError(t('saferun.err.antiCheat', { name }))
    }
    const warnings: string[] = []
    if (warn.gamePath) warnings.push(t('saferun.warn.gamePath'))
    const sha256 = await this.d.hashFile(chosen)
    let signature: PickedFile['signature']
    try {
      signature = await this.d.readSignature(chosen)
    } catch (err) {
      signature = { error: (err as Error).message }
    }
    this.picked = { filePath: chosen, name, sizeBytes: st.size, sha256, signature: signature && 'status' in signature ? signature : null }
    return { name, sizeBytes: st.size, sha256, ext: extensionOf(name), signature, warnings }
  }

  // ---- starting a run ----

  async start(opts: StartOptions): Promise<SafeRunSnapshot> {
    if (this.store.loadError) throw new SafeRunError(t('saferun.err.loadError', { error: this.store.loadError }))
    if (this.active) throw new SafeRunError(t('saferun.err.alreadyGoing'))
    const picked = this.picked
    if (!picked) throw new SafeRunError(t('saferun.err.chooseFirst'))
    const feature = await this.d.detect()
    this.feature = feature
    if (feature.state !== 'ready') throw new SafeRunError(feature.message)

    const id = this.d.newId()
    if (!RUN_ID_RE.test(id)) throw new SafeRunError(t('saferun.err.badId', { id }))
    const runDir = this.runDir(id)
    const inputDir = path.join(runDir, 'guest')
    const resultsDir = path.join(runDir, 'results')
    const config = buildGuestConfig({ runId: id, fileName: picked.name, limitSec: opts.limitSec, allowInternet: opts.allowInternet }, t)
    const wsb = buildWsb({ inputDir, resultsDir, allowInternet: opts.allowInternet }, t)

    fs.mkdirSync(path.join(inputDir, 'sample'), { recursive: true })
    fs.mkdirSync(resultsDir, { recursive: true })
    const copy = path.join(inputDir, 'sample', picked.name)
    fs.copyFileSync(picked.filePath, copy, fs.constants.COPYFILE_EXCL)
    const copyHash = await this.d.hashFile(copy)
    if (copyHash !== picked.sha256) {
      fs.rmSync(runDir, { recursive: true, force: true })
      throw new SafeRunError(t('saferun.err.changed'))
    }
    fs.writeFileSync(path.join(inputDir, 'config.json'), JSON.stringify(config, null, 2), 'utf8')
    fs.writeFileSync(path.join(inputDir, 'recorder.ps1'), RECORDER_SCRIPT, 'utf8')
    const wsbPath = path.join(runDir, 'safe-run.wsb')
    fs.writeFileSync(wsbPath, wsb, 'utf8')

    this.prune()
    const startedAt = this.d.now()
    const record: RunRecord = {
      id,
      startedAt: startedAt.toISOString(),
      endedAt: null,
      fileName: picked.name,
      sizeBytes: picked.sizeBytes,
      sha256: picked.sha256,
      allowInternet: opts.allowInternet,
      limitSec: opts.limitSec,
      state: 'running',
      error: null,
      headline: null,
      notableCount: null,
      signature: picked.signature
    }
    this.store.update((f) => ({ ...f, runs: [...f.runs, record] }))
    const act: ActiveState = {
      run: { id, fileName: picked.name, phase: 'starting', startedAt: record.startedAt, limitSec: opts.limitSec, allowInternet: opts.allowInternet, note: t('saferun.note.starting') },
      handle: null,
      cancel: false
    }
    this.active = act
    try {
      act.handle = this.d.launch(wsbPath)
    } catch (err) {
      this.active = null
      this.finish(id, 'failed', (err as Error).message, null)
      throw err
    }
    this.watcher = this.watch(id, act, resultsDir).finally(() => {
      this.active = null
    })
    return this.snapshot()
  }

  /** Stop watching: closes the sandbox this app opened (through its own handle) and keeps what was recorded so far. */
  async cancel(): Promise<SafeRunSnapshot> {
    if (this.active) {
      this.active.cancel = true
      this.active.run.note = t('saferun.note.stopping')
    }
    return this.snapshot()
  }

  private setPhase(act: ActiveState, phase: ActivePhase, note: string): void {
    act.run.phase = phase
    act.run.note = note
  }

  private async watch(id: string, act: ActiveState, resultsDir: string): Promise<void> {
    const grace = this.d.bootGraceSec ?? BOOT_GRACE_SEC
    const startMs = this.d.now().getTime()
    const deadline = startMs + (act.run.limitSec + grace) * 1000
    const eventsFile = path.join(resultsDir, RESULT_EVENTS)
    const doneFile = path.join(resultsDir, RESULT_DONE)
    let doneSeenAt: number | null = null
    let lastSize = -1
    let lastChangeAt = startMs
    let exitedAt: number | null = null
    let ended: 'self' | 'host-limit' | 'cancelled' | 'window-closed' = 'self'
    let failure: string | null = null
    const handle = act.handle as SandboxHandle

    for (;;) {
      await this.d.sleep(1000)
      const now = this.d.now().getTime()
      if (handle.error) {
        failure = handle.error
        break
      }
      if (act.cancel) {
        ended = 'cancelled'
        break
      }
      let size = -1
      try {
        size = fs.lstatSync(eventsFile).size
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      }
      if (size !== lastSize) {
        lastSize = size
        lastChangeAt = now
      }
      if (size >= 0 && act.run.phase === 'starting') this.setPhase(act, 'running', t('saferun.note.running', { limit: fmt().number(act.run.limitSec) }))
      if (fs.existsSync(doneFile)) {
        if (doneSeenAt === null) {
          doneSeenAt = now
          this.setPhase(act, 'collecting', t('saferun.note.collecting'))
        } else if (now - doneSeenAt >= 3000) {
          ended = 'self'
          break
        }
        continue
      }
      if (handle.exited && exitedAt === null) exitedAt = now
      if (now >= deadline) {
        ended = 'host-limit'
        break
      }
      // The window was closed by hand: the program exited and the log has stopped growing.
      if (exitedAt !== null && size >= 0 && now - lastChangeAt >= 30_000) {
        ended = 'window-closed'
        break
      }
    }

    // Give a sandbox that finished by itself a moment to shut down; then close only the process this app started.
    if (ended === 'self' && failure === null) {
      for (let i = 0; i < 20 && !handle.exited; i++) await this.d.sleep(1000)
    }
    if (!handle.exited) handle.kill()

    if (failure !== null) {
      this.finish(id, 'failed', failure, null)
      return
    }
    const state: RunState = ended === 'self' ? 'finished' : ended === 'host-limit' ? 'time-limit-closed' : ended === 'cancelled' ? 'cancelled' : 'closed-early'
    this.finish(id, state, null, resultsDir)
  }

  private finish(id: string, state: RunState, error: string | null, resultsDir: string | null): void {
    let headline: string | null = null
    let notableCount: number | null = null
    if (resultsDir !== null) {
      try {
        const run = this.store.get().runs.find((r) => r.id === id)
        if (run) {
          const rep = this.buildFor(run, state, resultsDir).report
          headline = rep.headline
          notableCount = rep.notableCount
        }
      } catch (err) {
        error = t('saferun.err.resultsUnreadable', { error: (err as Error).message })
      }
    }
    this.store.update((f) => ({
      ...f,
      runs: f.runs.map((r) => (r.id === id ? { ...r, state, endedAt: this.d.now().toISOString(), error, headline, notableCount } : r))
    }))
  }

  // ---- reading results ----

  private readCapped(file: string, max: number): { text: string; tooBig: boolean } | null {
    let st: fs.Stats
    try {
      st = fs.lstatSync(file)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw err
    }
    // A link or folder with this name is something the tested program made; it is not followed.
    if (!st.isFile()) throw new SafeRunError(t('saferun.err.notPlainResult', { name: path.basename(file) }))
    const fd = fs.openSync(file, 'r')
    try {
      const len = Math.min(st.size, max)
      const buf = Buffer.alloc(len)
      fs.readSync(fd, buf, 0, len, 0)
      return { text: buf.toString('utf8'), tooBig: st.size > max }
    } finally {
      fs.closeSync(fd)
    }
  }

  private listShots(resultsDir: string): string[] {
    let names: string[]
    try {
      names = fs.readdirSync(resultsDir)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw err
    }
    const out: string[] = []
    for (const n of names) {
      if (!SHOT_NAME_RE.test(n)) continue
      const full = path.join(resultsDir, n)
      const st = fs.lstatSync(full)
      if (!st.isFile() || st.size > MAX_SHOT_BYTES || st.size < PNG_SIGNATURE.length) continue
      const fd = fs.openSync(full, 'r')
      try {
        const head = Buffer.alloc(PNG_SIGNATURE.length)
        fs.readSync(fd, head, 0, head.length, 0)
        if (head.equals(PNG_SIGNATURE)) out.push(n)
      } finally {
        fs.closeSync(fd)
      }
      if (out.length >= 6) break
    }
    return out
  }

  private buildFor(run: RunRecord, state: RunState, resultsDir: string): { report: Report; shots: string[] } {
    const events = this.readCapped(path.join(resultsDir, RESULT_EVENTS), MAX_EVENTS_BYTES)
    const done = this.readCapped(path.join(resultsDir, RESULT_DONE), MAX_DONE_BYTES)
    const errors = this.readCapped(path.join(resultsDir, RESULT_ERRORS), MAX_ERRORS_BYTES)
    const parsed = parseResults({ eventsText: events?.text ?? null, doneText: done?.text ?? null, errorsText: errors?.text ?? null, eventsTooBig: events?.tooBig === true })
    const shots = this.listShots(resultsDir)
    const ended = state === 'time-limit-closed' ? 'host-limit' : state === 'cancelled' ? 'cancelled' : state === 'closed-early' || state === 'interrupted' ? 'window-closed' : 'self'
    const report = buildReport({ parsed, fileName: run.fileName, allowInternet: run.allowInternet, limitSec: run.limitSec, ended, screenshotFiles: shots }, { t, fmt: fmt() })
    return { report, shots }
  }

  private runDir(id: string): string {
    if (!RUN_ID_RE.test(id)) throw new SafeRunError(t('saferun.err.notRunId'))
    const dir = path.join(this.d.rootDir, id)
    if (path.dirname(dir) !== path.resolve(this.d.rootDir) && path.dirname(dir) !== this.d.rootDir) throw new SafeRunError(t('saferun.err.outsideFolder'))
    return dir
  }

  private find(id: string): RunRecord {
    const run = this.store.get().runs.find((r) => r.id === id)
    if (!run) throw new SafeRunError(t('saferun.err.notInList'))
    return run
  }

  report(id: string): RunReportView {
    const run = this.find(id)
    if (run.state === 'running') throw new SafeRunError(t('saferun.err.stillGoing'))
    if (run.state === 'failed') {
      throw new SafeRunError(run.error ?? t('saferun.err.didNotStart'))
    }
    const resultsDir = path.join(this.runDir(id), 'results')
    const { report, shots } = this.buildFor(run, run.state, resultsDir)
    const screenshots = shots.map((name) => ({ name, dataUrl: `data:image/png;base64,${fs.readFileSync(path.join(resultsDir, name)).toString('base64')}` }))
    return { run, report, screenshots }
  }

  // ---- list upkeep ----

  /** Make room for one more run: the oldest finished runs and their folders go. */
  private prune(): void {
    const runs = [...this.store.get().runs].sort((a, b) => a.startedAt.localeCompare(b.startedAt))
    const drop: RunRecord[] = []
    let count = runs.length
    for (const r of runs) {
      if (count < MAX_RUNS) break
      if (r.state === 'running') continue
      drop.push(r)
      count--
    }
    for (const r of drop) fs.rmSync(this.runDir(r.id), { recursive: true, force: true })
    if (drop.length > 0) {
      const ids = new Set(drop.map((r) => r.id))
      this.store.update((f) => ({ ...f, runs: f.runs.filter((r) => !ids.has(r.id)) }))
    }
  }

  remove(id: string): Promise<SafeRunSnapshot> {
    const run = this.find(id)
    if (run.state === 'running' || this.active?.run.id === id) throw new SafeRunError(t('saferun.err.stopFirst'))
    // rmSync removes a link inside the folder without following it.
    fs.rmSync(this.runDir(id), { recursive: true, force: true })
    this.store.update((f) => ({ ...f, runs: f.runs.filter((r) => r.id !== id) }))
    return this.snapshot()
  }

  async exportText(id: string): Promise<string | null> {
    const view = this.report(id)
    const sig = view.run.signature ? `${view.run.signature.status}${view.run.signature.subject ? `, ${view.run.signature.subject}` : ''}` : null
    const text = this.d.redact(
      reportToText(view.report, {
        fileName: view.run.fileName,
        sha256: view.run.sha256,
        startedAt: view.run.startedAt,
        allowInternet: view.run.allowInternet,
        limitSec: view.run.limitSec,
        signature: sig
      }, { t, fmt: fmt() })
    )

    const target = await this.d.chooseSavePath(`safe-run-${view.run.id}.txt`)
    if (target === null) return null
    fs.writeFileSync(target, text, 'utf8')
    return target
  }
}

// saferun: end
