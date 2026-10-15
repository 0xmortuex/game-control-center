/**
 * Ties the Doctor pieces to the app: one object the IPC handlers call.
 *
 * Reads only. The one thing it changes on this PC is a file the person chose in a save
 * dialog (backup, diagnostics) and, for a restore the person confirmed, the staged folder
 * `restore-staged\` which is applied at the next start (see backup.ts).
 */
import fs from 'node:fs'
import path from 'node:path'
import type { BackupExportResult, DiagnosticsResult, DoctorReport, RestorePreview, BackupRestoreResult } from '../../shared/doctor'
import type { FpsDiagState, FpsTestResult } from '../../shared/fps-diag'
import type { HelperStatus, HotkeyStatus } from '../../shared/types'
import type { LegacyReport } from '../../shared/zapret'
import {
  BackupRefusedError,
  buildBackup,
  cancelStagedRestore,
  parseBackup,
  planRestore,
  stageRestore,
  stagedRestoreExists,
  type BackupEnvelope
} from './backup'
import { buildReport, probe, type DataFileProbe, type DoctorSnapshot, type FpsCaptureFacts, type MicEngineFacts, type ZapretFacts } from './checks'
import { DATA_FILES, inspectDataFile } from './data-files'
import { buildDiagnostics, LOG_TAIL_LINES, tailLines, type DiagnosticsEnv } from './diagnostics'
import { createRedactor, type Redactor } from './redact'
import { gameReadyChecks, type GameReadyFacts } from '../extras/game-ready' // extras
// acgate: begin
import type { DoctorCheck } from '../../shared/doctor'
import type { DriverScanResult, GateGameRow } from '../../shared/acgate'
import { driverScanChecks, gameAntiCheatCheck } from '../acgate/doctor-rows'
// acgate: end
import { blackBoxCheck } from '../blackbox/doctor' // blackbox
import type { BlackBoxFacts } from '../../shared/blackbox' // blackbox

/** Everything the checks read from this PC. Each is called at most once per run and may reject. */
export interface DoctorReaders {
  status(): { helper: HelperStatus; hotkeys: HotkeyStatus }
  cableDevices(): Promise<string[]>
  micEngine(): Promise<MicEngineFacts>
  zapret(): Promise<ZapretFacts>
  legacy(): Promise<LegacyReport>
  fpsCapture(): Promise<FpsCaptureFacts>
  /** What the live FPS capture is doing and the capture log (in memory, no disk or process access). */
  fpsDiag(): FpsDiagState
  /** A 5-second capture of the running game through the helper; raises with the reason when it cannot run. */
  fpsTest(): Promise<FpsTestResult>
  powerPlan(): Promise<{ guid: string; name: string }>
  gameMode(): Promise<number | null>
  freeSpace(): Promise<{ drive: string; freeBytes: number; totalBytes: number }>
  // extras: begin (game-readiness rows; optional so a test without them still builds)
  gameReady?(): Promise<GameReadyFacts>
  /** File names of the games on the Games page. */
  gameExes?(): string[]
  // extras: end
  // acgate: begin (risky-driver scan and the per-game anti-cheat summary; optional so a test without them still builds)
  acDrivers?(): Promise<DriverScanResult>
  acGames?(): GateGameRow[]
  // acgate: end
  // blackbox: begin (the PC Black Box row; optional so a test without it still builds)
  blackbox?(): BlackBoxFacts
  // blackbox: end
}

export interface DoctorServiceDeps {
  safeMode: boolean
  dataDir: string
  appVersion: string
  now: () => Date
  readers: DoctorReaders
  env: DiagnosticsEnv
  /** Names to mask in the diagnostics. */
  identity: { userName: string; homeDir: string; computerName: string | null }
  /** The shared app/helper log: the file and the older rotated one. */
  logFiles: string[]
  /** The restore points as report lines (unmasked; the redactor runs over them). */
  restoreLines?: () => string[] // restore
  /** PC Black Box lines for the diagnostics (counts and the latest kinds; unmasked, the redactor runs over them). */
  blackboxLines?: () => string[] // blackbox
  /** The Save dialog; null = cancelled. Raises in safe mode (see app.ts). */
  pickSavePath: (opts: { title: string; defaultName: string; filterName: string; extensions: string[] }) => Promise<string | null>
  pickOpenPath: (opts: { title: string; filterName: string; extensions: string[] }) => Promise<string | null>
  /** Restart the app so a staged restore is applied. Not called in safe mode. */
  restart: () => void
  log: (line: string) => void
}

const MAX_BACKUP_BYTES = 25 * 1024 * 1024

function dayStamp(d: Date): string {
  return d.toISOString().slice(0, 10)
}

export class DoctorService {
  private pending: { id: string; envelope: BackupEnvelope; sourcePath: string } | null = null
  private counter = 0

  constructor(private readonly deps: DoctorServiceDeps) {}

  // ---- reading the data folder ---------------------------------------------------

  private readData(name: string): string | null {
    try {
      return fs.readFileSync(path.join(this.deps.dataDir, name), 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw err
    }
  }

  private currentTexts(): Map<string, string | null> {
    return new Map(DATA_FILES.map((f) => [f.name, this.readData(f.name)] as const))
  }

  // ---- the checks ----------------------------------------------------------------

  private async snapshot(): Promise<DoctorSnapshot> {
    const r = this.deps.readers
    const { helper, hotkeys } = r.status()
    const [cable, micEngine, zapret, legacy, fpsCapture, powerPlan, gameMode, freeSpace] = await Promise.all([
      probe(() => r.cableDevices()),
      probe(() => r.micEngine()),
      probe(() => r.zapret()),
      probe(() => r.legacy()),
      probe(() => r.fpsCapture()),
      probe(() => r.powerPlan()),
      probe(() => r.gameMode()),
      probe(() => r.freeSpace())
    ])
    const dataFiles: DataFileProbe[] = await Promise.all(
      DATA_FILES.map(async (spec) => ({
        name: spec.name,
        label: spec.label,
        required: spec.required,
        result: await probe(() => {
          const text = this.readData(spec.name)
          return text === null ? null : inspectDataFile(spec, text)
        })
      }))
    )
    return { appVersion: this.deps.appVersion, safeMode: this.deps.safeMode, helper, hotkeys, cable, micEngine, zapret, legacy, fpsCapture, dataFiles, powerPlan, gameMode, freeSpace }
  }

  async run(): Promise<DoctorReport> {
    const now = this.deps.now()
    const report = buildReport(await this.snapshot(), now)
    // extras: begin (read-only game-readiness rows)
    const r = this.deps.readers
    if (r.gameReady) {
      const gameReady = r.gameReady.bind(r)
      const facts = await probe(() => gameReady())
      const rows = gameReadyChecks({ facts, gameExes: r.gameExes?.() ?? [], now })
      report.checks.push(...rows)
      for (const c of rows) report.counts[c.status] += 1
    }
    // extras: end
    // acgate: begin (anti-cheat rows in the same "Game readiness" group; read-only)
    if (r.acDrivers) {
      const scan = r.acDrivers.bind(r)
      const probed = await probe(() => scan())
      const rows: DoctorCheck[] = probed.ok
        ? driverScanChecks(probed.value)
        : [{ id: 'acgate-drivers', group: 'game-ready', title: 'Anti-cheat: risky-driver scan', status: 'warn', detail: `Could not be read: ${probed.error}`, todo: 'Open Doctor again; if it keeps failing, create the diagnostics report from this page.' }]
      if (r.acGames) rows.push(gameAntiCheatCheck(r.acGames()))
      report.checks.push(...rows)
      for (const c of rows) report.counts[c.status] += 1
    }
    // acgate: end
    // blackbox: begin (read-only)
    if (r.blackbox) {
      const b = blackBoxCheck(r.blackbox())
      report.checks.push(b)
      report.counts[b.status] += 1
    }
    // blackbox: end
    return { ...report, restoreStaged: stagedRestoreExists(this.deps.dataDir) }
  }

  // ---- FPS capture -----------------------------------------------------------------

  fpsDiag(): FpsDiagState {
    return this.deps.readers.fpsDiag()
  }

  /** The state now and the capture log, as lines for the diagnostics report (masked with the rest of it). */
  private captureSection(): string[] {
    const s = this.deps.readers.fpsDiag()
    const lines = [`Now: ${s.diagnosis.headline}`, ...s.diagnosis.details.map((d) => `  ${d}`)]
    if (s.diagnosis.todo) lines.push(`  To do: ${s.diagnosis.todo}`)
    if (s.overlayWindow) lines.push(`  ${s.overlayWindow.summary}`)
    if (s.overlayWindow?.exclusiveNotice) lines.push(`  ${s.overlayWindow.exclusiveNotice}`)
    return [...lines, ...(s.log.length === 0 ? ['(no capture ran since the app started)'] : s.log)]
  }

  async fpsTest(): Promise<FpsTestResult> {
    const result = await this.deps.readers.fpsTest()
    this.deps.log(`doctor: FPS test: ${result.verdict} (${result.rows} rows, ${result.frames} frames for ${result.exe})`)
    return result
  }

  // ---- backup ----------------------------------------------------------------------

  /** Write every existing data file into one backup file the person chooses. Null when the dialog is cancelled. */
  async exportBackup(): Promise<BackupExportResult | null> {
    const texts = this.currentTexts()
    const files = [...texts.entries()].filter((e): e is [string, string] => e[1] !== null).map(([name, content]) => ({ name, content }))
    const absent = [...texts.entries()].filter(([, t]) => t === null).map(([n]) => n)
    const now = this.deps.now()
    // Built before the dialog so a damaged current file is reported at once, not after choosing a place.
    const { text } = buildBackup({ files, appVersion: this.deps.appVersion, now })
    const target = await this.deps.pickSavePath({
      title: 'Save a backup of the settings',
      defaultName: `game-control-center-${dayStamp(now)}.gcc-backup.json`,
      filterName: 'Game Control Center backup',
      extensions: ['json']
    })
    if (target === null) return null
    fs.writeFileSync(target, text, 'utf8')
    this.deps.log(`doctor: backup written (${files.map((f) => f.name).join(', ')})`)
    return { path: target, files: files.map((f) => f.name), absent, bytes: Buffer.byteLength(text, 'utf8') }
  }

  /** Choose a backup, check it completely, and say what restoring would change. Changes nothing. */
  async previewRestore(): Promise<RestorePreview | null> {
    const source = await this.deps.pickOpenPath({ title: 'Choose a backup to restore', filterName: 'Game Control Center backup', extensions: ['json'] })
    if (source === null) return null
    const size = fs.statSync(source).size
    if (size > MAX_BACKUP_BYTES) throw new BackupRefusedError(`That file is ${(size / 1048576).toFixed(0)} MB, far too big for a backup of these settings.`)
    const envelope = parseBackup(fs.readFileSync(source, 'utf8'))
    const id = `restore-${++this.counter}`
    this.pending = { id, envelope, sourcePath: source }
    return planRestore(envelope, this.currentTexts(), source, id)
  }

  /**
   * Stage the previewed restore. Only the latest preview can be applied. The files are
   * replaced at the next start, with a .bak of each current file first.
   */
  applyRestore(id: string): BackupRestoreResult {
    const p = this.pending
    if (!p || p.id !== id) throw new Error('That preview is out of date. Choose the backup file again.')
    // Planned again against the files as they are now, so what is staged is what would change now.
    const plan = planRestore(p.envelope, this.currentTexts(), p.sourcePath, p.id)
    const staged = stageRestore(this.deps.dataDir, p.envelope, plan, this.deps.now())
    this.pending = null
    this.deps.log(`doctor: restore staged for the next start (${staged.join(', ')})`)
    if (this.deps.safeMode) {
      return { files: staged, restarting: false, message: 'Safe mode does not restart the app by itself. The files are replaced the next time it starts; each current file is kept as a .bak first.' }
    }
    // A short delay so the page can show the result before the window goes away.
    setTimeout(() => this.deps.restart(), 1500)
    return { files: staged, restarting: true, message: 'Game Control Center is restarting now. Each current file is kept as a .bak next to it, then the files from the backup are put in place.' }
  }

  /** Remove a staged restore that has not been applied yet. */
  cancelRestore(): void {
    cancelStagedRestore(this.deps.dataDir)
    this.pending = null
    this.deps.log('doctor: staged restore cancelled')
  }

  // ---- diagnostics -------------------------------------------------------------------

  private readLogTail(): { lines: string[]; source: string } {
    const lines: string[] = []
    const [current, older] = this.deps.logFiles
    for (const file of [older, current]) {
      if (!file) continue
      let text: string
      try {
        text = fs.readFileSync(file, 'utf8')
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw err
      }
      lines.push(...tailLines(text, LOG_TAIL_LINES))
    }
    return { lines: lines.slice(-LOG_TAIL_LINES), source: current ? path.basename(current) : 'log' }
  }

  /** Write a masked text report to a file the person chooses. Null when the dialog is cancelled. Never uploads. */
  async writeDiagnostics(): Promise<DiagnosticsResult | null> {
    const now = this.deps.now()
    const report = await this.run()
    const log = this.readLogTail()
    const redact: Redactor = createRedactor(this.deps.identity)
    const text = buildDiagnostics({
      report,
      env: this.deps.env,
      log: { lines: log.lines, lineLimit: LOG_TAIL_LINES, source: log.source },
      captureLog: this.captureSection(),
      ...(this.deps.restoreLines ? { restoreLog: this.deps.restoreLines() } : {}), // restore
      ...(this.deps.blackboxLines ? { blackboxLog: this.deps.blackboxLines() } : {}), // blackbox
      now,
      redact
    })
    const target = await this.deps.pickSavePath({
      title: 'Save the diagnostics report',
      defaultName: `game-control-center-diagnostics-${dayStamp(now)}.txt`,
      filterName: 'Text file',
      extensions: ['txt']
    })
    if (target === null) return null
    fs.writeFileSync(target, text, 'utf8')
    this.deps.log('doctor: diagnostics report written')
    return { path: target, lines: text.split(/\r?\n/).length, masked: [...redact.used] }
  }

  // restore: begin
  /** Write just the restore points as a masked text report to a file the person chooses. Null when cancelled. */
  async writeRestoreReport(): Promise<DiagnosticsResult | null> {
    if (!this.deps.restoreLines) throw new Error('The change history is not available in this run.')
    const now = this.deps.now()
    const redact: Redactor = createRedactor(this.deps.identity)
    const head = [
      `${this.deps.env.appName} change history`,
      `Made: ${now.toISOString()}`,
      'Nothing was uploaded: this text was only written to the file you chose. User names, paths under your user profile and the computer name were masked.',
      ''
    ]
    const body = redact(this.deps.restoreLines().join('\r\n'))
    const text = `${head.join('\r\n')}\r\n${body}\r\n`
    const target = await this.deps.pickSavePath({
      title: 'Save the change history',
      defaultName: `game-control-center-history-${dayStamp(now)}.txt`,
      filterName: 'Text file',
      extensions: ['txt']
    })
    if (target === null) return null
    fs.writeFileSync(target, text, 'utf8')
    this.deps.log('doctor: change history written')
    return { path: target, lines: text.split(/\r?\n/).length, masked: [...redact.used] }
  }
  // restore: end
}
