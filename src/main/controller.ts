/**
 * Ties everything together: when a configured game starts or exits, the
 * per-game settings decide what happens (bypass, boost, gamma, overlay).
 * Also restores leftovers from a crash at startup and undoes everything on
 * quit. Electron-specific pieces (windows, tray, notifications) are behind
 * the small `ui` interface so this class is tested with fakes.
 */
import path from 'node:path'
import { BOOST_SESSION_FILE, DNS_SNAPSHOT_FILE } from '../shared/app'
import { plainErrorOrNull } from '../shared/friendly'
import { settingsForPreset } from '../shared/gamma-curve'
import type { AppData, CrosshairStatus, GameProfile, GammaPresetId } from '../shared/schemas'
import type { AdapterDns, AppStatus, BoostPlan, BoostStatus, DnsPresetId, Metric, PowerPlan, ProcessInfo, RestoreResult, RunningGame } from '../shared/types'
import type { BypassManager } from './bypass/manager'
import { boostSessionSchema, executeBoost, restoreBoost, type BoostOps, type BoostSession } from './boost/executor'
import { buildBoostPlan, isEmptyPlan } from './boost/plan'
import type { GammaController } from './gamma/controller'
import type { HelperConnection } from './helper/connection'
import { readJsonFile, removeFile, writeJsonFile } from './json-file'
import { dnsSnapshotSchema, presetAction, restoreActions, type DnsAction } from './network/dns'
import type { ChangeRecorder } from './restore/types' // restore
import type { PingMonitor } from './network/monitor'
import { ProcessWatcher, type Scheduler, type WatchEvent } from './processes/watcher'
import type { DataStore } from './store'
import {
  captureRefusedReason,
  captureStoppedReason,
  FPS_REASONS,
  FpsTracker,
  helperErrorReason,
  missing as fpsMissing,
  type FpsReason
} from './overlay/fps'
import { CaptureLog, noFramesVerdict, plainDiagnosis, shapeTestResult, todoForStage, type NoFramesVerdict } from './overlay/fps-diag'
import type { FpsCaptureStats, FpsDiagnosis, FpsDiagState, FpsTestResult } from '../shared/fps-diag'
import type { WeakReason } from '../shared/weak-names'
// sessions: begin
import { emptyApplied, type Applied, type SessionSummary } from '../shared/sessions'
// sessions: end
// extras: begin (frame summary, per-game display refresh rate, notification centre)
import type { NoticeKind } from '../shared/extras'
import type { FrameBatch } from './extras/frames'
// extras: end

export interface ControllerUi {
  notify(title: string, body: string, onClick?: () => void): void
  setOverlayVisible(visible: boolean): void
  statusChanged(): void
  navigate(page: string, gameId?: string): void
}

/**
 * Weak program names (shared by several games, or generic): see src/shared/weak-names.ts.
 * Optional so tests of everything else do not need it; the app always passes it.
 */
export interface WeakGuard {
  /** Why this profile's program name is weak, or null when the name is strong. */
  weakReason(game: GameProfile): WeakReason | null
  /** True when one of the processes runs a file inside the game's own install folder. Rejects when the paths cannot be read. */
  insideOwnFolder(game: GameProfile, pids: number[]): Promise<boolean>
}

/**
 * The crosshair overlay as the controller sees it: it is told when a game with a STRONG
 * program-name match starts or exits (weak matches never reach it), and when the app shuts down.
 * `gameStarted` raises when the crosshair cannot be shown.
 */
export interface CrosshairHooks {
  gameStarted(game: GameProfile): void
  gameExited(game: GameProfile): void
  status(): CrosshairStatus
  shutdown(): void
}

// sessions: begin
/**
 * The play-session history as the controller sees it. `applied` is a look at what is on at that
 * moment (the history keeps the union); `problems` are the restore steps that failed at exit.
 * Every call can raise (an unreadable sessions.json); the controller reports that, it never hides it.
 */
export interface SessionHooks {
  recoverOnStartup(notes: string[], problems: string[]): void
  gameStarted(game: GameProfile, applied: Applied): void
  gameApplied(game: GameProfile, applied: Applied): void
  gameExited(game: GameProfile, applied: Applied, problems: string[], summary?: SessionSummary | null): void
  /** The app is quitting; every game still running ends here, after the restore steps. */
  shutdown(problems: string[], summaryFor?: (exe: string) => SessionSummary | null): void
}
// sessions: end

// extras: begin
/** The frames of a running game, for the session summary and the Overlay page's graph. */
export interface FrameHooks {
  begin(exe: string): void
  onFrames(exe: string, streams: readonly FrameBatch[]): void
  /** The summary of the finished run, or null when there was no frame data. The run is forgotten. */
  take(exe: string): SessionSummary | null
}

/** The per-game display refresh rate. Each call can raise; the controller reports it. */
export interface DisplayHooks {
  recoverOnStartup(notes: string[], problems: string[]): void
  /** Returns a sentence when the rate was deliberately not changed, else null. */
  gameStarted(game: GameProfile): string | null
  /** Returns what could not be put back. */
  gameExited(game: GameProfile): string[]
  shutdown(): string[]
}

/** Records an event in the notification centre (the same events the app already shows elsewhere). */
export type NoticeSink = (kind: NoticeKind, title: string, body: string) => void
// extras: end

// restore: begin
/** Restore points: the change journal and the game session new changes belong to. */
export interface RestoreHooks {
  recorder: ChangeRecorder
  gameStarted(game: { id: string; name: string }): void
  gameExited(game: { id: string }): void
}
// restore: end

// boost2: begin
/**
 * The advanced boost as the controller sees it. Each call can raise; the controller reports that,
 * it never hides it. `gameExited` and `shutdown` return the steps that could not be put back.
 */
export interface AdvancedHooks {
  recoverOnStartup(notes: string[], problems: string[]): Promise<void>
  gameStarted(game: GameProfile): Promise<void>
  gameExited(game: GameProfile): Promise<string[]>
  shutdown(): Promise<string[]>
}
// boost2: end

// audio: begin
/**
 * The microphone preset per game, as the controller sees it. `gameExited` returns what could not
 * be put back. Each call can raise; the controller reports that, it never hides it.
 */
export interface AudioHooks {
  gameStarted(game: GameProfile): Promise<void>
  gameExited(game: GameProfile): Promise<string[]>
  /**
   * The app ended during a game: the microphone settings from before that game's preset go back.
   * It runs inside `init`, BEFORE the process watcher starts, so a game that is still running is not
   * seen first (its preset would then be taken as the "earlier" settings). Returns a sentence or null.
   */
  recoverOnStartup?(): Promise<string | null>
}
// audio: end

const IDLE_CROSSHAIR: CrosshairStatus ={ visible: false, source: null, presetName: null, gameName: null, displayLabel: null, displayHow: null, error: null }

export interface ControllerDeps {
  store: DataStore
  dataDir: string
  safeMode: boolean
  helper: HelperConnection
  bypass: BypassManager
  gamma: GammaController
  boostOps: BoostOps
  ping: PingMonitor
  listProcesses: () => Promise<ProcessInfo[]>
  weakGuard?: WeakGuard
  crosshair?: CrosshairHooks
  sessions?: SessionHooks // sessions: history
  advanced?: AdvancedHooks // boost2: advanced boost
  frames?: FrameHooks // extras: frame summary
  display?: DisplayHooks // extras: display refresh rate
  notices?: NoticeSink // extras: notification centre
  audio?: AudioHooks // audio: microphone preset per game
  restore?: RestoreHooks // restore: restore points
  listPowerPlans: () => Promise<PowerPlan[]>
  readDns: () => Promise<AdapterDns[]>
  scheduler: Scheduler
  ownPids: ReadonlySet<number>
  ui: ControllerUi
  watchIntervalMs?: number
  now?: () => Date
}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

// restore: begin (the journal's wording for DNS)
const DNS_AUTOMATIC = 'automatic (DHCP)'
const dnsTargetOf = (a: Pick<AdapterDns, 'alias' | 'interfaceIndex'>): string => `DNS of ${a.alias} (adapter ${a.interfaceIndex})`
const dnsWording = (a: AdapterDns): string => (a.isStatic && a.servers.length > 0 ? a.servers.join(', ') : DNS_AUTOMATIC)
// restore: end

export class AppController {
  readonly watcher: ProcessWatcher
  private boost: BoostStatus = { active: null, last: null, pendingGameId: null }
  private boostSession: BoostSession | null = null
  private gammaForExe: string | null = null
  private gammaRestoredOnStartup = false
  private gammaError: string | null = null
  private overlayVisible = false
  private overlayForExe: string | null = null
  private lastError: string | null = null
  /** Profiles whose program name is weak: lower-case exe -> was it seen inside the game's own folder. */
  private weakSeen = new Map<string, 'inside' | 'outside'>()
  private readonly fpsTracker = new FpsTracker()
  /** Why there are no FPS numbers while no capture is running. */
  private fpsReason: FpsReason = FPS_REASONS.hidden
  /** The program (lower-case exe name) the capture was asked for; null = no capture running or starting. */
  private fpsExe: string | null = null
  /** When PresentMon was started (the helper answered the request); null while it is still being prepared. */
  private fpsSpawnedAt: number | null = null
  /** The program name as the helper read it from the process list ("Game.exe"); null until it answered. */
  private fpsProgram: string | null = null
  /** The helper's latest counts of PresentMon's rows. */
  private fpsStats: FpsCaptureStats | null = null
  /** What the capture did, newest last: shown in the Doctor and in the diagnostics report. */
  private readonly fpsLog = new CaptureLog()
  private fpsTestRunning = false
  /** Bumped by every start and stop of a capture; an answer from an older one is ignored. */
  private fpsGeneration = 0
  /** The program a capture could not be started for; it is not retried until a game or overlay event. */
  private fpsFailedExe: string | null = null
  hotkeyProblems: AppStatus['hotkeys'] = { overlay: null, gamma: null, crosshair: null }
  // extras: begin
  private helperEverUp = false
  private helperDown = false
  // extras: end

  constructor(private readonly d: ControllerDeps) {
    this.watcher = new ProcessWatcher({
      list: d.listProcesses,
      intervalMs: d.watchIntervalMs ?? 2000,
      scheduler: d.scheduler,
      onEvent: (e) => void this.onWatchEvent(e),
      onSnapshot: (p) => d.bypass.onSnapshot(p),
      onError: (e) => this.reportError(`Process watcher: ${e.message}`)
    })
    d.bypass.on('status', () => d.ui.statusChanged())
    d.helper.on('status', () => {
      // extras: begin (the notification centre hears about a helper that went away and came back)
      if (d.helper.isConnected()) {
        if (this.helperEverUp && this.helperDown) d.notices?.('helper', 'Admin helper reconnected', 'The helper is connected again.')
        this.helperEverUp = true
        this.helperDown = false
      } else if (this.helperEverUp && !this.helperDown) {
        this.helperDown = true
        d.notices?.('helper', 'Admin helper disconnected', d.helper.status.message ?? 'The helper stopped answering. It starts again when something needs it.')
      }
      // extras: end
      if (!d.helper.isConnected()) {
        d.bypass.onHelperClosed()
        if (this.fpsExe !== null) {
          this.dropFpsCapture({
            short: 'helper stopped',
            long: 'FPS: the admin helper stopped, so the frame capture ended. It starts again with the next game start or when the overlay is shown again.',
            stage: 'helper-error'
          })
        }
      }
      const st = d.helper.status.state
      if (st === 'connected' || st === 'not-installed') this.syncFps(false)
      d.ui.statusChanged()
    })
    d.helper.on('event', (e) => {
      if (e.type === 'fps.frames') {
        if (this.fpsExe !== null) {
          this.fpsTracker.add(e.streams, this.nowMs())
          this.d.frames?.onFrames(this.fpsExe, e.streams) // extras
        }
      } else if (e.type === 'fps.stats') {
        if (this.fpsExe !== null) this.fpsStats = e.stats
      } else if (e.type === 'fps.log') {
        this.fpsLog.add(this.nowMs(), e.line)
      } else if (e.type === 'fps.exit') {
        if (this.fpsExe !== null) this.dropFpsCapture(captureStoppedReason(e.reason, e.code))
      } else {
        d.bypass.onHelperEvent(e)
      }
    })
    d.ping.on('error', (e) => this.reportError(`Ping: ${e.message}`))
  }

  private get data(): AppData {
    return this.d.store.get()
  }

  private path(file: string): string {
    return path.join(this.d.dataDir, file)
  }

  /** Something the status shows changed outside the controller (the crosshair window). */
  notifyChanged(): void {
    this.d.ui.statusChanged()
  }

  /** Record a background problem; it shows on the dashboard. */
  reportError(message: string): void {
    // Text written for programmers (error codes, Windows paths, exit codes) becomes "what happened / what to do",
    // with the original behind "Details:"; text already written for people is shown as it is.
    const split = message.indexOf(': ')
    const label = split > 0 && split < 60 ? message.slice(0, split) : ''
    const plain = plainErrorOrNull(label, label === '' ? message : message.slice(split + 2))
    const shown = plain ? `${plain.what} ${plain.todo} Details: ${plain.detail}` : message
    this.lastError = `${(this.d.now ?? (() => new Date()))().toLocaleTimeString()} ${shown}`
    this.d.notices?.('problem', 'Something went wrong in the background', shown) // extras
    this.d.ui.statusChanged()
  }

  /** Startup: undo leftovers from a crash, then start watching. */
  async init(): Promise<void> {
    const recoveryNotes: string[] = [] // sessions: what this start put back
    const recoveryProblems: string[] = [] // sessions: what it could not put back
    try {
      this.gammaRestoredOnStartup = this.d.gamma.recoverOnStartup()
      if (this.gammaRestoredOnStartup) recoveryNotes.push('The screen gamma was put back at the next start.') // sessions: note
    } catch (err) {
      this.gammaError = `Could not restore the screen gamma left from last time: ${msg(err)}`
      recoveryProblems.push(this.gammaError) // sessions: problem
    }
    const leftover = readJsonFile(this.path(BOOST_SESSION_FILE), boostSessionSchema)
    if (leftover) {
      const result = await restoreBoost(leftover, this.d.boostOps, this.d.restore?.recorder) // restore: recorder
      removeFile(this.path(BOOST_SESSION_FILE))
      this.boost.last = { at: new Date().toISOString(), gameName: `${leftover.gameName} (left over from last run)`, ...result }
      if (result.errors.length > 0) this.reportError(`Restoring the last boost: ${result.errors.join('; ')}`)
      recoveryNotes.push(`The boost for ${leftover.gameName} was restored at the next start.`)
      recoveryProblems.push(...result.errors)
    }
    // boost2: begin (what the advanced boost left behind after a crash is put back, once)
    try {
      const before = recoveryProblems.length
      await this.d.advanced?.recoverOnStartup(recoveryNotes, recoveryProblems)
      // A step that could not be put back shows on the Dashboard too, not only in the history.
      for (const p of recoveryProblems.slice(before)) this.reportError(`Restoring the last advanced boost: ${p}`)
    } catch (err) {
      this.reportError(`Restoring the last advanced boost: ${msg(err)}`)
      recoveryProblems.push(`advanced boost: ${msg(err)}`)
    }
    // boost2: end
    // extras: begin (a refresh rate a crash left changed is put back before the history is closed)
    try {
      const before = recoveryProblems.length
      this.d.display?.recoverOnStartup(recoveryNotes, recoveryProblems)
      for (const p of recoveryProblems.slice(before)) this.reportError(`Display refresh rate: ${p}`)
    } catch (err) {
      this.reportError(`Display refresh rate: ${msg(err)}`)
      recoveryProblems.push(`display: ${msg(err)}`)
    }
    // extras: end
    // audio: begin (microphone settings from before a game's preset, kept in mic.json while the game ran)
    try {
      const note = await this.d.audio?.recoverOnStartup?.()
      if (note) recoveryNotes.push(note)
    } catch (err) {
      this.reportError(msg(err))
      recoveryProblems.push(`microphone preset: ${msg(err)}`)
    }
    // audio: end
    // sessions: begin (a game session the last run left open is closed as "recovered at next start")
    try {
      this.d.sessions?.recoverOnStartup(recoveryNotes, recoveryProblems)
    } catch (err) {
      this.reportError(`Session history: ${msg(err)}`)
    }
    // sessions: end
    this.dataChanged()
    this.watcher.start()
    void this.d.helper.refresh().catch((e: unknown) => this.reportError(`Helper check: ${msg(e)}`))
  }

  /** Call after any data change so watchers and monitors follow it. */
  dataChanged(): void {
    // A boost that was waiting for review is dropped when its game was deleted or no longer has a boost.
    const pending = this.boost.pendingGameId
    if (pending !== null && !this.data.games.some((g) => g.id === pending && g.boost.enabled)) {
      this.boost = { ...this.boost, pendingGameId: null }
    }
    this.watcher.setWatched(this.data.games.map((g) => g.exe))
    this.d.ping.setTargets(this.data.settings.pingTargets)
    this.d.ui.statusChanged()
  }

  gameByExe(exe: string): GameProfile | undefined {
    return this.data.games.find((g) => g.exe.toLowerCase() === exe.toLowerCase())
  }

  runningGames(): RunningGame[] {
    const out: RunningGame[] = []
    for (const [exe, pids] of this.watcher.running()) {
      const g = this.gameByExe(exe)
      if (!g) continue
      if (this.d.weakGuard?.weakReason(g)) {
        // A weak name counts as "running" only once it was seen inside the game's own folder.
        if (this.weakSeen.get(g.exe.toLowerCase()) !== 'inside') continue
        out.push({ gameId: g.id, name: g.name, exe: g.exe, pids, weak: true })
      } else {
        out.push({ gameId: g.id, name: g.name, exe: g.exe, pids })
      }
    }
    return out
  }

  getStatus(): AppStatus {
    return {
      safeMode: this.d.safeMode,
      helper: this.d.helper.status,
      bypass: this.d.bypass.status,
      boost: this.boost,
      gamma: { active: this.d.gamma.getStatus().active, restoredOnStartup: this.gammaRestoredOnStartup, error: this.gammaError },
      overlay: this.overlayStatus(),
      crosshair: this.d.crosshair?.status() ?? IDLE_CROSSHAIR,
      hotkeys: this.hotkeyProblems,
      runningGames: this.runningGames(),
      dnsSnapshotAt: readJsonFile(this.path(DNS_SNAPSHOT_FILE), dnsSnapshotSchema)?.takenAt ?? null,
      lastError: this.lastError
    }
  }

  async onWatchEvent(e: WatchEvent): Promise<void> {
    const game = this.gameByExe(e.exe)
    if (!game) return
    const key = game.exe.toLowerCase()
    const weak = this.d.weakGuard?.weakReason(game) ?? null
    if (e.type === 'started') {
      if (weak) {
        await this.onWeakStarted(game, e.pids)
      } else {
        await this.onGameStarted(game)
      }
    } else {
      const seen = this.weakSeen.get(key)
      this.weakSeen.delete(key)
      // A weak name that never ran inside the game's folder was never recognised, so there is nothing to undo.
      if (!(weak && seen !== 'inside')) await this.onGameExited(game)
    }
    this.syncFps(false)
    this.d.ui.statusChanged()
  }

  /**
   * A watched program with a shared or generic name appeared. It counts as the game only when it
   * runs from the game's own folder, and even then nothing is applied by itself: no bypass, gamma,
   * overlay or boost. The owner is told and can still start things by hand.
   */
  private async onWeakStarted(game: GameProfile, pids: number[]): Promise<void> {
    const key = game.exe.toLowerCase()
    let inside = false
    try {
      inside = (await this.d.weakGuard?.insideOwnFolder(game, pids)) ?? false
    } catch (err) {
      this.reportError(`Could not check where ${game.exe} runs from, so ${game.name} was not recognised: ${msg(err)}`)
    }
    this.weakSeen.set(key, inside ? 'inside' : 'outside')
    if (inside) {
      this.d.frames?.begin(game.exe) // extras
      this.sessionHook('start', (s) => s.gameStarted(game, this.captureApplied(game))) // sessions: counted as played, nothing applied
      this.d.ui.notify(`${game.name} was recognised`, `${game.exe} is a shared or generic program name, so nothing was applied automatically. Open the game's page to start bypass or boost by hand.`, () => this.d.ui.navigate('games', game.id))
      this.d.ui.statusChanged()
    }
  }

  private async onGameStarted(game: GameProfile): Promise<void> {
    this.d.restore?.gameStarted(game) // restore: changes from here on belong to this game's session
    this.d.frames?.begin(game.exe) // extras: a fresh frame record for this run
    this.sessionHook('start', (s) => s.gameStarted(game, this.captureApplied(game))) // sessions: the clock starts now
    if (game.bypassProfileId) {
      const b = this.d.bypass.status
      if (b.state === 'stopped' || b.state === 'error') {
        await this.d.bypass.start(game.bypassProfileId, game.exe).catch((err: unknown) => {
          this.reportError(`Auto-start bypass for ${game.name}: ${msg(err)}`)
          this.d.ui.notify(`Bypass did not start for ${game.name}`, msg(err))
        })
      }
    }
    if (game.gammaPreset !== 'off' && this.d.gamma.getStatus().active === 'off') {
      try {
        this.applyGamma(game.gammaPreset)
        this.gammaForExe = game.exe
      } catch (err) {
        this.reportError(`Gamma for ${game.name}: ${msg(err)}`)
      }
    }
    // extras: begin (the refresh rate chosen for this game on the Games page)
    try {
      const kept = this.d.display?.gameStarted(game) ?? null
      if (kept) this.reportError(kept)
    } catch (err) {
      this.reportError(`Display refresh rate for ${game.name}: ${msg(err)}`)
      this.d.ui.notify(`The refresh rate was not changed for ${game.name}`, msg(err))
    }
    // extras: end
    if (game.overlay && !this.overlayVisible) {
      this.overlayForExe = game.exe
      this.setOverlay(true) // also starts FPS for the running game
    } else if (this.overlayVisible) {
      this.syncFps(true)
    }
    try {
      this.d.crosshair?.gameStarted(game)
    } catch (err) {
      this.reportError(`Crosshair for ${game.name}: ${msg(err)}`)
      this.d.ui.notify(`The crosshair did not show for ${game.name}`, msg(err))
    }
    if (game.boost.enabled && !this.boost.active) {
      if (game.boost.auto) {
        await this.applyBoost(game.id).catch((err: unknown) => this.reportError(`Boost for ${game.name}: ${msg(err)}`))
      } else {
        this.boost = { ...this.boost, pendingGameId: game.id }
        this.d.ui.notify(`${game.name} started`, 'Boost is ready. Click to review what it will change.', () => this.d.ui.navigate('boost', game.id))
      }
    }
    // boost2: begin (applies by itself only when the owner turned "apply when the game starts" on for this game)
    try {
      await this.d.advanced?.gameStarted(game)
    } catch (err) {
      this.reportError(`Advanced boost for ${game.name}: ${msg(err)}`)
    }
    // boost2: end
    // audio: begin (the game's microphone preset, when one is chosen on the Audio page)
    try {
      await this.d.audio?.gameStarted(game)
    } catch (err) {
      this.reportError(`Microphone preset for ${game.name}: ${msg(err)}`)
    }
    // audio: end
    this.sessionHook('applied', (s) => s.gameApplied(game, this.captureApplied(game))) // sessions: what the start switched on
  }

  private async onGameExited(game: GameProfile): Promise<void> {
    const appliedAtExit = this.captureApplied(game) // sessions: what was on, before anything is put back
    const problems: string[] = [] // sessions: the restore steps that failed
    if (this.boost.pendingGameId === game.id) this.boost = { ...this.boost, pendingGameId: null }
    // boost2: begin
    try {
      problems.push(...((await this.d.advanced?.gameExited(game)) ?? []))
    } catch (err) {
      problems.push(`advanced boost: ${msg(err)}`)
      this.reportError(`Restore the advanced boost after ${game.name}: ${msg(err)}`)
    }
    // boost2: end
    // audio: begin
    try {
      problems.push(...((await this.d.audio?.gameExited(game)) ?? []))
    } catch (err) {
      problems.push(`microphone preset: ${msg(err)}`)
      this.reportError(`Put back the microphone settings after ${game.name}: ${msg(err)}`)
    }
    // audio: end
    if (this.boostSession?.gameId === game.id) {
      await this.restoreBoostNow().then(
        (r) => void problems.push(...r.errors),
        (err: unknown) => {
          problems.push(`boost: ${msg(err)}`)
          this.reportError(`Restore after ${game.name}: ${msg(err)}`)
        }
      )
    }
    if (this.d.bypass.status.autoStartedFor?.toLowerCase() === game.exe.toLowerCase()) {
      await this.d.bypass.stop().catch((err: unknown) => {
        problems.push(`bypass: ${msg(err)}`)
        this.reportError(`Stop bypass after ${game.name}: ${msg(err)}`)
      })
    }
    if (this.gammaForExe?.toLowerCase() === game.exe.toLowerCase()) {
      this.gammaForExe = null
      try {
        this.applyGamma('off')
      } catch (err) {
        problems.push(`gamma: ${msg(err)}`)
        this.reportError(`Restore gamma after ${game.name}: ${msg(err)}`)
      }
    }
    if (this.overlayForExe?.toLowerCase() === game.exe.toLowerCase()) {
      this.overlayForExe = null
      this.setOverlay(false)
    }
    try {
      this.d.crosshair?.gameExited(game)
    } catch (err) {
      problems.push(`crosshair: ${msg(err)}`)
      this.reportError(`Hide the crosshair after ${game.name}: ${msg(err)}`)
    }
    // extras: begin (the refresh rate goes back; the frame record becomes the session's summary)
    try {
      for (const p of this.d.display?.gameExited(game) ?? []) {
        problems.push(p)
        this.reportError(p)
      }
    } catch (err) {
      problems.push(`display: ${msg(err)}`)
      this.reportError(`Restore the refresh rate after ${game.name}: ${msg(err)}`)
    }
    const summary = this.d.frames?.take(game.exe) ?? null
    if (problems.length > 0) {
      this.d.notices?.('restore', `Not everything was put back after ${game.name}`, problems.join('; '))
    }
    // extras: end
    this.d.restore?.gameExited(game) // restore: the session of changes ends
    this.sessionHook('exit', (s) => s.gameExited(game, appliedAtExit, problems, summary)) // sessions: end of this game's session
  }

  // sessions: begin
  /** What is on right now, as the history records it (the history keeps the union over the session). */
  private captureApplied(game: GameProfile): Applied {
    const a = emptyApplied()
    const b = this.d.bypass.status
    if (b.state === 'running' || b.state === 'starting') {
      const name = this.data.bypassProfiles.find((p) => p.id === b.profileId)?.name ?? b.profileId ?? 'profile'
      a.bypass = { profileName: name.slice(0, 60), byGame: b.autoStartedFor?.toLowerCase() === game.exe.toLowerCase() }
    }
    a.boost = this.boostSession?.gameId === game.id
    const g = this.d.gamma.getStatus().active
    a.gamma = g === 'off' ? null : g
    a.overlay = this.overlayVisible
    a.crosshair = this.d.crosshair?.status().visible ?? false
    return a
  }

  /** Tell the history; a failure is reported on the dashboard, never swallowed. */
  private sessionHook(what: string, fn: (s: SessionHooks) => void): void {
    const s = this.d.sessions
    if (!s) return
    try {
      fn(s)
    } catch (err) {
      this.reportError(`Session history (${what}): ${msg(err)}`)
    }
  }
  // sessions: end

  // ---- boost ---------------------------------------------------------------

  async previewBoost(gameId: string): Promise<BoostPlan> {
    const game = this.data.games.find((g) => g.id === gameId)
    if (!game) throw new Error(`game "${gameId}" does not exist`)
    const [processes, plans] = await Promise.all([this.d.listProcesses(), this.d.listPowerPlans()])
    return buildBoostPlan(game, processes, plans, this.d.ownPids)
  }

  async applyBoost(gameId: string): Promise<void> {
    if (this.boostSession) throw new Error(`A boost for ${this.boostSession.gameName} is already active; restore it first.`)
    const plan = await this.previewBoost(gameId)
    if (isEmptyPlan(plan)) throw new Error(`Nothing to do for ${plan.gameName}: ${plan.warnings.join(' ') || 'no running apps match.'}`)
    const file = this.path(BOOST_SESSION_FILE)
    const session = await executeBoost(plan, this.d.boostOps, (s) => writeJsonFile(file, s), undefined, this.d.restore?.recorder) // restore: recorder
    this.boostSession = session
    this.boost = { ...this.boost, pendingGameId: null, active: { gameId, gameName: plan.gameName, startedAt: session.startedAt, errors: session.errors } }
    this.d.notices?.('boost', `Boost applied for ${plan.gameName}`, session.errors.length > 0 ? `Partly failed: ${session.errors.join('; ')}` : 'Everything it changed is put back when the game exits.') // extras
    if (session.errors.length > 0) this.reportError(`Boost for ${plan.gameName} partly failed: ${session.errors.join('; ')}`)
    this.d.ui.statusChanged()
  }

  async restoreBoostNow(): Promise<RestoreResult> {
    const session = this.boostSession ?? readJsonFile(this.path(BOOST_SESSION_FILE), boostSessionSchema)
    if (!session) return { errors: [], notes: ['No boost is active.'] }
    const result = await restoreBoost(session, this.d.boostOps, this.d.restore?.recorder) // restore: recorder
    removeFile(this.path(BOOST_SESSION_FILE))
    this.boostSession = null
    this.boost = { ...this.boost, active: null, last: { at: new Date().toISOString(), gameName: session.gameName, ...result } }
    if (result.errors.length > 0) this.reportError(`Restore after boost: ${result.errors.join('; ')}`)
    this.d.ui.statusChanged()
    return result
  }

  dismissBoostPrompt(): void {
    this.boost = { ...this.boost, pendingGameId: null }
    this.d.ui.statusChanged()
  }

  // ---- gamma ---------------------------------------------------------------

  applyGamma(preset: GammaPresetId): void {
    const s = this.data.settings.gamma
    try {
      this.d.gamma.apply(preset, settingsForPreset(preset, s.custom))
      this.gammaError = null
    } catch (err) {
      this.gammaError = msg(err)
      this.d.ui.statusChanged()
      throw err
    }
    if (preset === 'off') this.gammaForExe = null
    this.d.ui.statusChanged()
  }

  toggleGamma(): void {
    const s = this.data.settings.gamma
    this.applyGamma(this.d.gamma.getStatus().active === 'off' ? s.hotkeyPreset : 'off')
  }

  // ---- overlay & FPS -------------------------------------------------------

  setOverlay(visible: boolean): void {
    this.overlayVisible = visible
    this.d.ui.setOverlayVisible(visible)
    if (visible) {
      this.d.ping.subscribe()
    } else {
      this.d.ping.unsubscribe()
    }
    this.syncFps(true)
    this.d.ui.statusChanged()
  }

  toggleOverlay(): void {
    this.overlayForExe = null
    this.setOverlay(!this.overlayVisible)
  }

  isOverlayVisible(): boolean {
    return this.overlayVisible
  }

  private nowMs(): number {
    return (this.d.now ?? (() => new Date()))().getTime()
  }

  /**
   * Make the frame capture match the situation: it runs while the overlay is shown and a game
   * from the list is running, for that game's program; it stops when the overlay is hidden or the
   * game is gone. A game that restarts under a new PID keeps the same capture (PresentMon watches
   * the program name). `retry` = a game or overlay event (clears an earlier failure to start).
   */
  private syncFps(retry: boolean): void {
    if (retry) this.fpsFailedExe = null
    if (!this.overlayVisible) {
      this.stopFps(FPS_REASONS.hidden)
      return
    }
    const game = this.runningGames().find((g) => g.pids.length > 0)
    if (!game) {
      this.fpsFailedExe = null
      this.stopFps(FPS_REASONS.noGame)
      return
    }
    const key = game.exe.toLowerCase()
    if (this.fpsExe === key) return
    if (this.fpsFailedExe === key) return
    if (this.fpsExe !== null) this.stopFps(FPS_REASONS.startingCapture)
    const st = this.d.helper.status.state
    if (st === 'safe-mode') {
      this.fpsReason = FPS_REASONS.safeMode
      return
    }
    if (st === 'not-installed') {
      this.fpsReason = FPS_REASONS.setupHelper
      return
    }
    void this.startFps(key, game.pids[0] as number)
  }

  private async startFps(key: string, pid: number): Promise<void> {
    const generation = ++this.fpsGeneration
    this.fpsExe = key
    this.fpsSpawnedAt = null
    this.fpsProgram = null
    this.fpsStats = null
    this.fpsTracker.reset()
    this.fpsReason = this.d.helper.isConnected() ? FPS_REASONS.startingCapture : FPS_REASONS.waitingHelper
    this.fpsLog.add(this.nowMs(), `app: capture requested for ${key} (PID ${pid}); helper ${this.d.helper.status.state}${this.d.helper.status.elevated === false ? ', NOT elevated' : ''}`)
    this.d.ui.statusChanged()
    try {
      // The helper verifies and copies PresentMon first (icacls, a signature check): allow it more than the default 20 s.
      const started = await this.d.helper.request({ type: 'fps.start', pid }, 45_000)
      if (generation !== this.fpsGeneration) return // stopped (and told to stop) while it was starting
      if (started.cancelled === true) return // the helper dropped this start for a newer one
      // Counted from here: the helper may have spent seconds verifying and copying PresentMon first.
      this.fpsSpawnedAt = this.nowMs()
      this.fpsProgram = started.exe
      this.fpsReason = FPS_REASONS.notPresenting
      this.fpsLog.add(this.nowMs(), `app: helper started PresentMon (PID ${started.pid}) for ${started.exe}`)
    } catch (err) {
      if (generation !== this.fpsGeneration) return
      this.fpsExe = null
      this.fpsFailedExe = key
      const message = msg(err)
      const st = this.d.helper.status.state
      this.fpsReason = st === 'not-installed' ? FPS_REASONS.setupHelper : this.d.helper.isConnected() ? captureRefusedReason(message) : helperErrorReason(message)
      this.fpsLog.add(this.nowMs(), `app: capture did not start: ${message}`)
    }
    this.d.ui.statusChanged()
  }

  /** The capture is already gone (helper stopped, PresentMon exited): forget it, keep the reason. */
  private dropFpsCapture(reason: FpsReason): void {
    this.fpsGeneration++
    this.fpsExe = null
    this.fpsFailedExe = null
    this.fpsTracker.reset()
    this.fpsReason = reason
    this.fpsLog.add(this.nowMs(), `app: capture ended: ${reason.long}`)
    this.d.ui.statusChanged()
  }

  /** Stop the capture (if one is running or starting) and say why there is no FPS now. */
  private stopFps(reason: FpsReason): void {
    this.fpsReason = reason
    if (this.fpsExe === null) return
    this.fpsGeneration++
    this.fpsLog.add(this.nowMs(), `app: capture stopped: ${reason.long}`)
    this.fpsExe = null
    this.fpsTracker.reset()
    const client = this.d.helper.connectedClient()
    if (client) void client.request({ type: 'fps.stop' }).catch((e: unknown) => this.reportError(`Stop FPS: ${msg(e)}`))
  }

  /** What the running capture can say about having no frames (counts since PresentMon started). */
  private noFramesNow(): NoFramesVerdict {
    const exe = this.fpsProgram ?? this.fpsExe ?? 'the game'
    if (this.fpsSpawnedAt === null) return { reason: this.fpsReason, details: [`Watching: ${exe}`], todo: null }
    return noFramesVerdict({ exe, sinceStartMs: this.nowMs() - this.fpsSpawnedAt, stats: this.fpsStats })
  }

  /** FPS, 1% low and 0.1% low with the reason for each one that is missing. */
  currentFps(): { fps: Metric; low1: Metric; low01: Metric; source: string | null } {
    if (this.fpsExe === null) {
      const none = fpsMissing(this.fpsReason)
      return { fps: none, low1: none, low01: none, source: null }
    }
    const snap = this.fpsTracker.snapshot(this.nowMs(), this.noFramesNow().reason)
    return { fps: snap.fps, low1: snap.low1, low01: snap.low01, source: snap.pid === null ? null : `${this.fpsExe}, PID ${snap.pid}` }
  }

  /** The specific state of the FPS capture, with the facts behind it. */
  fpsDiagnosis(): FpsDiagnosis {
    if (this.fpsExe === null) {
      return plainDiagnosis(this.fpsReason, [], todoForStage(this.fpsReason.stage))
    }
    const verdict = this.noFramesNow()
    const snap = this.fpsTracker.snapshot(this.nowMs(), verdict.reason)
    const s = this.fpsStats
    if (snap.fps.value !== null) {
      const details = [`Watching: ${this.fpsProgram ?? this.fpsExe}`, `Frames from PID ${snap.pid ?? '?'}`]
      if (s) details.push(`Rows received from all programs: ${s.rows}, for the game: ${s.matchedRows}`)
      return { stage: 'ok', headline: `FPS: ${snap.fps.value} from ${this.fpsProgram ?? this.fpsExe}.`, details, todo: null }
    }
    // Frames had arrived and stopped: the tracker's own wording, with the counts behind it.
    if (snap.fps.short === FPS_REASONS.stalled.short) {
      return plainDiagnosis(FPS_REASONS.stalled, verdict.details, todoForStage('stalled'))
    }
    return { stage: verdict.reason.stage, headline: verdict.reason.long, details: verdict.details, todo: verdict.todo ?? todoForStage(verdict.reason.stage) }
  }

  /** The panel's data: diagnosis, the capture log and whether the test can run now. */
  fpsDiagState(): FpsDiagState {
    const blocked = this.fpsTestBlocked()
    return { diagnosis: this.fpsDiagnosis(), log: this.fpsLog.all(), test: { allowed: blocked === null, reason: blocked } }
  }

  /** Why a test capture cannot run now, or null when it can. */
  private fpsTestBlocked(): string | null {
    const st = this.d.helper.status.state
    if (this.d.safeMode || st === 'safe-mode') return 'Safe mode keeps the admin helper off, so there is no FPS capture to test.'
    if (st === 'not-installed') return 'The admin helper is not set up. Set it up in Settings first.'
    if (!this.d.helper.isConnected()) return `The admin helper is not connected (${st}).`
    if (this.fpsTestRunning) return 'A test is already running.'
    if (!this.runningGames().some((g) => g.pids.length > 0)) return 'No game from your list is running. Start the game, then test.'
    return null
  }

  /**
   * Run a 5-second capture of the running game through the admin helper and say what happened.
   * Raises (with the reason) when it cannot run; the result is data, never a guess.
   */
  async testFpsCapture(): Promise<FpsTestResult> {
    const blocked = this.fpsTestBlocked()
    if (blocked !== null) throw new Error(blocked)
    const game = this.runningGames().find((g) => g.pids.length > 0)
    const client = this.d.helper.connectedClient()
    if (!game || !client) throw new Error('No game is running or the helper is not connected.')
    const pid = game.pids[0] as number
    this.fpsTestRunning = true
    this.fpsLog.add(this.nowMs(), `app: test capture requested for ${game.exe} (PID ${pid})`)
    this.d.ui.statusChanged()
    try {
      // The helper verifies and copies PresentMon first (seconds), then captures for 5 s.
      const raw = await client.request({ type: 'fps.test', pid }, 60_000)
      const stillRunning = this.runningGames().some((g) => g.exe.toLowerCase() === game.exe.toLowerCase() && g.pids.length > 0)
      const result = shapeTestResult(raw, stillRunning)
      this.fpsLog.add(this.nowMs(), `app: test result: ${result.verdict}: ${result.summary}`)
      return result
    } catch (err) {
      this.fpsLog.add(this.nowMs(), `app: test could not run: ${msg(err)}`)
      throw err
    } finally {
      this.fpsTestRunning = false
      this.d.ui.statusChanged()
    }
  }

  private overlayStatus(): AppStatus['overlay'] {
    const f = this.currentFps()
    return f.fps.value !== null
      ? { visible: this.overlayVisible, fps: 'presentmon', fpsNote: `PresentMon${f.source ? ` (${f.source})` : ''}` }
      : { visible: this.overlayVisible, fps: 'unavailable', fpsNote: f.fps.unavailable ?? FPS_REASONS.noGame.long }
  }

  // ---- DNS -----------------------------------------------------------------

  private async runDnsAction(a: DnsAction): Promise<void> {
    if (a.kind === 'set') await this.d.helper.request({ type: 'dns.set', interfaceIndex: a.interfaceIndex, servers: a.servers })
    else await this.d.helper.request({ type: 'dns.reset', interfaceIndex: a.interfaceIndex })
  }

  async setDns(interfaceIndex: number, preset: DnsPresetId): Promise<void> {
    const file = this.path(DNS_SNAPSHOT_FILE)
    const adapters = await this.d.readDns()
    if (!adapters.some((a) => a.interfaceIndex === interfaceIndex)) throw new Error(`No active network adapter with index ${interfaceIndex}.`)
    const firstChange = !readJsonFile(file, dnsSnapshotSchema) // restore
    if (firstChange) {
      // Keep the very first state so "Restore" always goes back to before the app touched DNS.
      writeJsonFile(file, { takenAt: new Date().toISOString(), adapters })
    }
    const action = presetAction(interfaceIndex, preset)
    // restore: begin (written before the helper is asked to change DNS)
    const adapter = adapters.find((a) => a.interfaceIndex === interfaceIndex) as AdapterDns
    const dnsTarget = dnsTargetOf(adapter)
    const jid =
      this.d.restore?.recorder.begin({
        source: 'dns',
        what: `Set DNS to ${action.kind === 'set' ? action.servers.join(', ') : 'automatic (DHCP)'} on ${adapter.alias}`,
        target: dnsTarget,
        before: dnsWording(adapter),
        after: action.kind === 'set' ? action.servers.join(', ') : DNS_AUTOMATIC,
        reversible: firstChange ? 'yes' : 'partly',
        persistent: true,
        ...(firstChange ? {} : { note: 'Putting it back returns to how DNS was before the app first changed it.' }),
        ref: { interfaceIndex }
      }) ?? ''
    // restore: end
    try {
      await this.runDnsAction(action)
    } catch (err) {
      if (jid) this.d.restore?.recorder.failed(jid, msg(err)) // restore
      throw err
    }
    if (jid) this.d.restore?.recorder.applied(jid) // restore
    this.d.ui.statusChanged()
  }

  // restore: begin (restore points: what the owner needs to read and undo a DNS change)
  /** The servers of one adapter now, in the journal's wording; null when the adapter is gone. */
  async dnsNow(interfaceIndex: number): Promise<string | null> {
    const a = (await this.d.readDns()).find((x) => x.interfaceIndex === interfaceIndex)
    return a ? dnsWording(a) : null
  }

  /** Does the app still hold a saved DNS state to go back to? */
  hasDnsSnapshot(): boolean {
    return readJsonFile(this.path(DNS_SNAPSHOT_FILE), dnsSnapshotSchema) !== null
  }

  /** The game a live legacy boost belongs to, or null. */
  boostGameId(): string | null {
    return this.boostSession?.gameId ?? readJsonFile(this.path(BOOST_SESSION_FILE), boostSessionSchema)?.gameId ?? null
  }
  // restore: end

  async restoreDns(): Promise<void> {
    const file = this.path(DNS_SNAPSHOT_FILE)
    const snap = readJsonFile(file, dnsSnapshotSchema)
    if (!snap) throw new Error('There is no saved DNS state to restore; the app has not changed DNS.')
    const errors: string[] = []
    for (const a of restoreActions(snap)) {
      const snapAdapter = snap.adapters.find((x) => x.interfaceIndex === a.interfaceIndex) // restore
      try {
        await this.runDnsAction(a)
        if (snapAdapter) this.d.restore?.recorder.reverted('dns', dnsTargetOf(snapAdapter), { ok: true }) // restore
      } catch (err) {
        if (snapAdapter) this.d.restore?.recorder.reverted('dns', dnsTargetOf(snapAdapter), { ok: false, error: msg(err) }) // restore
        errors.push(`adapter ${a.interfaceIndex}: ${msg(err)}`)
      }
    }
    if (errors.length > 0) throw new Error(`DNS restore failed for ${errors.join('; ')}`)
    removeFile(file)
    this.d.ui.statusChanged()
  }

  // ---- shutdown ------------------------------------------------------------

  /** Undo everything the app changed. Returns the problems (shown/logged by the caller). */
  async shutdown(): Promise<string[]> {
    const problems: string[] = []
    try {
      await this.undoEverything(problems)
    } catch (err) {
      // A step that raised must not leave a quit looking like a crash: the sessions are still closed below.
      problems.push(`shutdown: ${msg(err)}`)
    }
    // sessions: begin (games still running end here, after everything was put back)
    this.finishSessionsForExit([...problems])
    // sessions: end
    this.d.helper.disconnect()
    return problems
  }

  /**
   * Windows is logging off or shutting down: there may be no time for the restore steps below, and
   * the next start does them from the records. The running games' sessions are closed NOW as an
   * ordinary app quit, so the next start does not call them "recovered after a crash".
   */
  endSessionsForWindowsExit(): void {
    this.finishSessionsForExit([])
  }

  private finishSessionsForExit(problems: string[]): void {
    try {
      this.d.sessions?.shutdown(problems, (exe) => this.d.frames?.take(exe) ?? null) // extras: summaries
    } catch (err) {
      this.reportError(`session history: ${msg(err)}`)
    }
  }

  private async undoEverything(problems: string[]): Promise<void> {
    this.watcher.stop()
    try {
      this.d.gamma.restore()
    } catch (err) {
      problems.push(`gamma: ${msg(err)}`)
    }
    if (this.boostSession) {
      const r = await this.restoreBoostNow()
      problems.push(...r.errors)
    }
    // boost2: begin
    try {
      problems.push(...((await this.d.advanced?.shutdown()) ?? []))
    } catch (err) {
      problems.push(`advanced boost: ${msg(err)}`)
    }
    // boost2: end
    // extras: begin
    try {
      problems.push(...(this.d.display?.shutdown() ?? []))
    } catch (err) {
      problems.push(`display: ${msg(err)}`)
    }
    // extras: end
    if (this.d.bypass.status.state === 'running') {
      await this.d.bypass.stop().catch((err: unknown) => problems.push(`bypass: ${msg(err)}`))
    }
    this.stopFps(FPS_REASONS.hidden)
    try {
      this.d.crosshair?.shutdown()
    } catch (err) {
      problems.push(`crosshair: ${msg(err)}`)
    }
  }
}
