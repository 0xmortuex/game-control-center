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
import { libraryHint, type GameChildView } from '../shared/game-tree'
import { findGameChildren, TREE_CACHE_MS, type GameChild } from './processes/game-tree'
import type { BypassManager } from './bypass/manager'
import { boostSessionSchema, executeBoost, restoreBoost, type BoostOps, type BoostSession } from './boost/executor'
import { buildBoostPlan, isEmptyPlan, PROTECTED_EXES } from './boost/plan'
import type { GammaController } from './gamma/controller'
import type { HelperConnection } from './helper/connection'
import { readJsonFile, removeFile, writeJsonFile } from './json-file'
import { dnsSnapshotSchema, presetAction, restoreActions, type DnsAction } from './network/dns'
import type { ChangeRecorder } from './restore/types' // restore
import type { PingMonitor } from './network/monitor'
import { ProcessWatcher, type Scheduler, type WatchEvent } from './processes/watcher'
import type { DataStore } from './store'
import { fmt, t } from './i18n'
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
import { describeWhy, FpsTargetChooser, gameOwningPid, runningGameAmong, type TargetProbe, type TargetWhy } from './overlay/fps-target'
import type { FpsCaptureStats, FpsDiagnosis, FpsDiagState, FpsTestResult } from '../shared/fps-diag'
import type { WeakReason } from '../shared/weak-names'
// sessions: begin
import { emptyApplied, type Applied, type SessionSummary } from '../shared/sessions'
// sessions: end
// extras: begin (frame summary, per-game display refresh rate, notification centre)
import type { NoticeKind } from '../shared/extras'
import type { FrameBatch } from './extras/frames'
// extras: end
// acgate: begin
import { FEATURE_LABELS, GATE_TEXTS, type DriverScanResult, type GateFeature } from '../shared/acgate'
import type { AcGateStart } from './acgate/service'
// acgate: end
// conductor: begin
import { buildRunSheet, movableOrder, type ConductorChoice, type ConductorFacts, type MovableStep, type RunRecord, type RunResult, type RunSheet, type StepId } from '../shared/conductor'
import { resolveGateMode } from '../shared/acgate'
import { captureWaitMs, isProtectedGame, PROTECTED_TEXTS } from '../shared/protected-games'
import { weakReasonDetail } from '../shared/weak-names'
// conductor: end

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
  gameExited(game: GameProfile, applied: Applied, problems: string[], summary?: SessionSummary | null, notes?: string[]): void // acgate: notes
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
  /** acgate: true when a refresh rate is chosen for this game (what the anti-cheat gate looks at). */
  hasChoice?(game: GameProfile): boolean
  /** conductor: the refresh rate chosen for this game, or null. */
  chosenHz?(game: GameProfile): number | null
  /** conductor: true while this game holds a refresh-rate change that has to be put back. */
  holds?(game: GameProfile): boolean
}

// scenes: begin
/** Scenes bound to games. Each call can raise; the controller reports it. */
export interface ScenesHooks {
  /**
   * A game started: apply its scene when the person ticked "apply automatically", or offer it.
   * Returns the one toast to show (what was done, or the offer), or null when the game has no scene.
   */
  gameStarted(game: GameProfile): Promise<{ title: string; body: string } | null>
  /** The game exited: leave the scene that was applied for it. Returns what could not be put back. */
  gameExited(game: GameProfile): Promise<string[]>
  /** The app is quitting: leave a scene that is on. Returns what could not be put back. */
  shutdown(): Promise<string[]>
}
// scenes: end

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
  // acgate: begin
  /** True when this game's advanced boost has tweaks that change another program's priority, cores or efficiency mode. */
  hasProcessTweaks?(game: GameProfile): boolean
  /** Leave those tweaks out of this game's plans (manual ones too) until it is turned off again. */
  setGateSkip?(gameId: string, on: boolean): void
  // acgate: end
  /** conductor: how this game's advanced boost is set up, and whether Auto-tune decides its start. */
  autoInfo?(game: GameProfile): { auto: boolean; tweaks: number; tuned: boolean }
  /** conductor: true while this game's advanced boost holds applied tweaks. */
  appliedFor?(game: GameProfile): boolean
}
// boost2: end

// acgate: begin
/**
 * The anti-cheat gate as the controller sees it. `decide` is pure. The controller skips what the
 * decision says through the paths the features already have, and never holds a game back.
 */
export interface AcGateHooks {
  decide(game: GameProfile, actions: readonly GateFeature[]): AcGateStart
  addSkips(gameId: string, features: readonly GateFeature[]): void
  skipped(gameId: string): ReadonlySet<GateFeature>
  gameExited(gameId: string): void
  /** The game's anti-cheat profile; `kernel` is what the protected-game policy reads. */
  profileForGame?(game: GameProfile): { kernel: boolean | null }
  /** The read-only risky-driver scan. Rejects when it cannot run; the controller reports that. */
  scan?(): Promise<DriverScanResult>
}
// acgate: end

// conductor: begin
/** The run sheet's per-game choice and the record of the last run. The controller reads the choice and writes the record. */
export interface ConductorHooks {
  choice(gameId: string): ConductorChoice
  last(gameId: string): RunRecord | null
  saveRun(run: RunRecord): void
}
// conductor: end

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
  /** acgate: true when a microphone preset is chosen for this game. */
  hasPreset?(game: GameProfile): boolean
}
// audio: end

const IDLE_CROSSHAIR: CrosshairStatus ={ visible: false, source: null, presetName: null, gameName: null, displayLabel: null, displayHow: null, error: null }

/** How often the choice between several running games is looked at while the overlay is shown. */
const FPS_TARGET_POLL_MS = 2000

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
  acgate?: AcGateHooks // acgate: anti-cheat gate
  scenes?: ScenesHooks // scenes: bundles of settings
  conductor?: ConductorHooks // conductor: run sheet choice and last run
  /** What the FPS target choice reads from Windows (the window in front, parent PIDs, visible windows); absent = list order. */
  fpsTarget?: TargetProbe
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
  // conductor: begin (the run in progress or just finished, per game; the steps the sheet planned for it)
  private readonly runs = new Map<string, RunRecord>()
  private readonly planned = new WeakMap<RunRecord, Set<StepId>>()
  // conductor: end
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
  /** Which running game the capture belongs to when several run (see src/main/overlay/fps-target.ts). */
  private readonly fpsChooser = new FpsTargetChooser()
  private fpsChosenWhy: TargetWhy | null = null
  private fpsTargetTimer: unknown = null
  /** Frames from another running game were seen and the capture moved to it: done once per overlay session. */
  private fpsRowsRetargeted = false
  /** The programs a running game started that are the ones playing, per game, read at most every TREE_CACHE_MS. */
  private readonly gameChildCache = new Map<string, { at: number; children: GameChild[] }>()
  hotkeyProblems: AppStatus['hotkeys'] = { overlay: null, gamma: null, crosshair: null }
  // extras: begin
  private helperEverUp = false
  private helperDown = false
  // extras: end
  // acgate: begin
  /** Per running game: what the gate documented as risky for it this start, and the lines for its session record. */
  private readonly gateRisky = new Map<string, GateFeature[]>()
  private readonly gateNotes = new Map<string, string[]>()
  // acgate: end
  /** protected games: when each running game (lower-case exe) was first seen, for the delayed ETW capture. */
  private readonly gameUpSince = new Map<string, number>()

  constructor(private readonly d: ControllerDeps) {
    this.watcher = new ProcessWatcher({
      list: d.listProcesses,
      intervalMs: d.watchIntervalMs ?? 2000,
      scheduler: d.scheduler,
      onEvent: (e) => void this.onWatchEvent(e),
      onSnapshot: (p) => d.bypass.onSnapshot(p),
      onError: (e) => this.reportError(t('main.ctrl.processWatcher', { error: e.message }))
    })
    d.bypass.on('status', () => d.ui.statusChanged())
    d.helper.on('status', () => {
      // extras: begin (the notification centre hears about a helper that went away and came back)
      if (d.helper.isConnected()) {
        if (this.helperEverUp && this.helperDown) d.notices?.('helper', t('main.ctrl.helperBack.title'), t('main.ctrl.helperBack.body'))
        this.helperEverUp = true
        this.helperDown = false
      } else if (this.helperEverUp && !this.helperDown) {
        this.helperDown = true
        d.notices?.('helper', t('main.ctrl.helperGone.title'), d.helper.status.message ?? t('main.ctrl.helperGone.body'))
      }
      // extras: end
      if (!d.helper.isConnected()) {
        d.bypass.onHelperClosed()
        if (this.fpsExe !== null) {
          this.dropFpsCapture({
            short: t('main.ctrl.fpsHelperStopped.short'),
            long: t('main.ctrl.fpsHelperStopped.long'),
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
        if (this.fpsExe !== null) {
          this.fpsStats = e.stats
          this.retargetFromRows(e.stats)
        }
      } else if (e.type === 'fps.log') {
        this.fpsLog.add(this.nowMs(), e.line)
      } else if (e.type === 'fps.exit') {
        if (this.fpsExe !== null) this.dropFpsCapture(captureStoppedReason(e.reason, e.code))
      } else {
        d.bypass.onHelperEvent(e)
      }
    })
    d.ping.on('error', (e) => this.reportError(t('main.ctrl.ping', { error: e.message })))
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
    const shown = plain ? t('main.ctrl.withDetails', { what: plain.what, todo: plain.todo, detail: plain.detail }) : message
    this.lastError = `${fmt().time((this.d.now ?? (() => new Date()))(), { hour: '2-digit', minute: '2-digit', second: '2-digit' })} ${shown}`
    this.d.notices?.('problem', t('main.ctrl.backgroundProblem'), shown) // extras
    this.d.ui.statusChanged()
  }

  /** Startup: undo leftovers from a crash, then start watching. */
  async init(): Promise<void> {
    const recoveryNotes: string[] = [] // sessions: what this start put back
    const recoveryProblems: string[] = [] // sessions: what it could not put back
    try {
      this.gammaRestoredOnStartup = this.d.gamma.recoverOnStartup()
      if (this.gammaRestoredOnStartup) recoveryNotes.push(t('main.ctrl.recover.gammaDone')) // sessions: note
    } catch (err) {
      this.gammaError = t('main.ctrl.recover.gammaFailed', { error: msg(err) })
      recoveryProblems.push(this.gammaError) // sessions: problem
    }
    const leftover = readJsonFile(this.path(BOOST_SESSION_FILE), boostSessionSchema)
    if (leftover) {
      const result = await restoreBoost(leftover, this.d.boostOps, this.d.restore?.recorder) // restore: recorder
      removeFile(this.path(BOOST_SESSION_FILE))
      this.boost.last = { at: new Date().toISOString(), gameName: t('main.ctrl.recover.leftOver', { game: leftover.gameName }), ...result }
      if (result.errors.length > 0) this.reportError(t('main.ctrl.recover.boost', { errors: result.errors.join('; ') }))
      recoveryNotes.push(t('main.ctrl.recover.boostDone', { game: leftover.gameName }))
      recoveryProblems.push(...result.errors)
    }
    // boost2: begin (what the advanced boost left behind after a crash is put back, once)
    try {
      const before = recoveryProblems.length
      await this.d.advanced?.recoverOnStartup(recoveryNotes, recoveryProblems)
      // A step that could not be put back shows on the Dashboard too, not only in the history.
      for (const p of recoveryProblems.slice(before)) this.reportError(t('main.ctrl.recover.advanced', { error: p }))
    } catch (err) {
      this.reportError(t('main.ctrl.recover.advanced', { error: msg(err) }))
      recoveryProblems.push(t('main.ctrl.problem.advanced', { error: msg(err) }))
    }
    // boost2: end
    // extras: begin (a refresh rate a crash left changed is put back before the history is closed)
    try {
      const before = recoveryProblems.length
      this.d.display?.recoverOnStartup(recoveryNotes, recoveryProblems)
      for (const p of recoveryProblems.slice(before)) this.reportError(t('main.ctrl.recover.display', { error: p }))
    } catch (err) {
      this.reportError(t('main.ctrl.recover.display', { error: msg(err) }))
      recoveryProblems.push(t('main.ctrl.problem.display', { error: msg(err) }))
    }
    // extras: end
    // audio: begin (microphone settings from before a game's preset, kept in mic.json while the game ran)
    try {
      const note = await this.d.audio?.recoverOnStartup?.()
      if (note) recoveryNotes.push(note)
    } catch (err) {
      this.reportError(msg(err))
      recoveryProblems.push(t('main.ctrl.problem.mic', { error: msg(err) }))
    }
    // audio: end
    // sessions: begin (a game session the last run left open is closed as "recovered at next start")
    try {
      this.d.sessions?.recoverOnStartup(recoveryNotes, recoveryProblems)
    } catch (err) {
      this.reportError(t('main.err.sessionHistory', { error: msg(err) }))
    }
    // sessions: end
    this.dataChanged()
    this.watcher.start()
    void this.d.helper.refresh().catch((e: unknown) => this.reportError(t('main.ctrl.helperCheck', { error: msg(e) })))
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

  /**
   * The programs a running library game started that are the ones actually playing: they present
   * frames (per the capture) or own a visible window of at least 200x120, and they are not a
   * protected Windows or app program. Empty when the game is not running or the process list
   * cannot be read (that is reported by the probe, once).
   */
  gameChildren(gameId: string): GameChild[] {
    const now = this.nowMs()
    const cached = this.gameChildCache.get(gameId)
    if (cached && now - cached.at < TREE_CACHE_MS) return cached.children
    const game = this.runningGames().find((g) => g.gameId === gameId)
    const probe = this.d.fpsTarget
    let children: GameChild[] = []
    if (game && game.pids.length > 0 && probe?.processes && probe.createdAt) {
      const procs = probe.processes()
      if (procs) {
        children = findGameChildren({
          procs,
          rootPids: game.pids,
          presenting: this.fpsTracker.presentingPids(now),
          windowPids: probe.visibleWindowPids?.() ?? new Set<number>(),
          createdAt: probe.createdAt,
          protectedNames: PROTECTED_EXES
        })
      }
    }
    this.gameChildCache.set(gameId, { at: now, children })
    return children
  }

  /** Lower-case program names (without .exe) of the child programs of every running game: the lag detective never blames them. */
  gameChildNames(): Set<string> {
    const names = new Set<string>()
    for (const g of this.runningGames()) {
      for (const c of this.gameChildren(g.gameId)) names.add(c.name.toLowerCase().replace(/\.exe$/, ''))
    }
    return names
  }

  private childViews(gameId: string): GameChildView[] {
    const exes = new Set(this.data.games.map((g) => g.exe.toLowerCase()))
    return this.gameChildren(gameId).map((c) => ({ pid: c.pid, name: c.name, via: c.via, inLibrary: exes.has(c.name.toLowerCase()) }))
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
      runningGames: this.runningGames().map((g) => {
        const children = this.childViews(g.gameId)
        return children.length > 0 ? { ...g, children } : g
      }),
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
      this.gameUpSince.set(key, this.nowMs())
      if (weak) {
        await this.onWeakStarted(game, e.pids)
      } else {
        await this.onGameStarted(game)
      }
    } else {
      this.gameUpSince.delete(key)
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
      this.reportError(t('main.ctrl.weak.unchecked', { exe: game.exe, game: game.name, error: msg(err) }))
    }
    this.weakSeen.set(key, inside ? 'inside' : 'outside')
    if (inside) {
      this.d.frames?.begin(game.exe) // extras
      this.sessionHook('start', (s) => s.gameStarted(game, this.captureApplied(game))) // sessions: counted as played, nothing applied
      this.d.ui.notify(t('main.ctrl.weak.title', { game: game.name }), t('main.ctrl.weak.body', { exe: game.exe }), () => this.d.ui.navigate('games', game.id))
      this.d.ui.statusChanged()
    }
  }

  private async onGameStarted(game: GameProfile): Promise<void> {
    this.d.restore?.gameStarted(game) // restore: changes from here on belong to this game's session
    this.d.frames?.begin(game.exe) // extras: a fresh frame record for this run
    this.sessionHook('start', (s) => s.gameStarted(game, this.captureApplied(game))) // sessions: the clock starts now
    // acgate: begin (what the game's anti-cheat documents as risky is looked at first; nothing holds the game back)
    const skip = new Set<GateFeature>(this.runGate(game))
    if (this.isProtected(game)) this.applyProtectedPolicy(game, skip) // protected games: nothing on the process is touched by itself
    // conductor: begin (what the person switched off or moved in the run sheet; the sheet's plan is taken before anything changes)
    const choice = this.d.conductor?.choice(game.id) ?? { off: [], order: [] }
    const off = new Set<string>(choice.off)
    const run = this.beginRun(game)
    // conductor: end
    const stopBypass = game.stopBypassBeforeGame === true && !off.has('stop-bypass') // conductor: off
    if (stopBypass) await this.stopBypassForGame(game)
    // acgate: end
    if (game.bypassProfileId && !skip.has('bypass') && !stopBypass && !off.has('bypass')) {
      const b = this.d.bypass.status
      if (b.state === 'stopped' || b.state === 'error') {
        await this.d.bypass.start(game.bypassProfileId, game.exe).catch((err: unknown) => {
          this.failStep(run, 'bypass', t('main.ctrl.start.bypass', { game: game.name, error: msg(err) })) // conductor
          this.d.ui.notify(t('main.ctrl.start.bypassTitle', { game: game.name }), msg(err))
        })
      }
    }
    // conductor: begin (the steps that do not depend on each other run in the order chosen for this game)
    const movable: Record<MovableStep, () => Promise<void>> = {
      gamma: async () => {
        if (game.gammaPreset !== 'off' && !skip.has('gamma') && !off.has('gamma') && this.d.gamma.getStatus().active === 'off') {
          try {
            this.applyGamma(game.gammaPreset)
            this.gammaForExe = game.exe
          } catch (err) {
            this.failStep(run, 'gamma', t('main.ctrl.start.gamma', { game: game.name, error: msg(err) }))
          }
        }
      },
      // extras: begin (the refresh rate chosen for this game on the Games page)
      'refresh-rate': async () => {
        try {
          const kept = skip.has('refresh-rate') || off.has('refresh-rate') ? null : (this.d.display?.gameStarted(game) ?? null) // acgate: skip
          if (kept) {
            this.reportError(kept)
            this.noteStep(run, 'refresh-rate', false, kept)
          }
        } catch (err) {
          this.failStep(run, 'refresh-rate', t('main.ctrl.start.refresh', { game: game.name, error: msg(err) }))
          this.d.ui.notify(t('main.ctrl.start.refreshTitle', { game: game.name }), msg(err))
        }
      },
      // extras: end
      overlay: async () => {
        if (game.overlay && !skip.has('overlay') && !off.has('overlay') && !this.overlayVisible) {
          this.overlayForExe = game.exe
          this.setOverlay(true) // also starts FPS for the running game
        } else if (this.overlayVisible) {
          this.syncFps(true)
        }
      },
      crosshair: async () => {
        try {
          if (!skip.has('crosshair') && !off.has('crosshair')) this.d.crosshair?.gameStarted(game) // acgate: skip
        } catch (err) {
          this.failStep(run, 'crosshair', t('main.ctrl.start.crosshair', { game: game.name, error: msg(err) }))
          this.d.ui.notify(t('main.ctrl.start.crosshairTitle', { game: game.name }), msg(err))
        }
      },
      boost: async () => {
        if (game.boost.enabled && !this.boost.active && !off.has('boost')) {
          if (game.boost.auto) {
            // acgate: begin (when the gate left nothing to do, that is not an error)
            let nothingLeft = false
            if (skip.has('boost-priority') || skip.has('boost-suspend')) {
              try {
                nothingLeft = isEmptyPlan(await this.previewBoost(game.id))
              } catch (err) {
                this.reportError(t('main.ctrl.start.boost', { game: game.name, error: msg(err) }))
              }
            }
            // acgate: end
            if (!nothingLeft) await this.applyBoost(game.id).catch((err: unknown) => this.failStep(run, 'boost', t('main.ctrl.start.boost', { game: game.name, error: msg(err) })))
          } else {
            this.boost = { ...this.boost, pendingGameId: game.id }
            this.d.ui.notify(t('main.ctrl.start.boostReadyTitle', { game: game.name }), t('main.ctrl.start.boostReadyBody'), () => this.d.ui.navigate('boost', game.id))
          }
        }
      },
      // boost2: begin (applies by itself only when the owner turned "apply when the game starts" on for this game)
      advanced: async () => {
        if (off.has('advanced')) return
        try {
          this.d.advanced?.setGateSkip?.(game.id, skip.has('boost-priority')) // acgate: its plans leave the process tweaks out
          await this.d.advanced?.gameStarted(game)
        } catch (err) {
          this.failStep(run, 'advanced', t('main.ctrl.start.advanced', { game: game.name, error: msg(err) }))
        }
      },
      // boost2: end
      // audio: begin (the game's microphone preset, when one is chosen on the Audio page)
      mic: async () => {
        try {
          if (!skip.has('mic-engine') && !off.has('mic')) await this.d.audio?.gameStarted(game) // acgate: skip
        } catch (err) {
          this.failStep(run, 'mic', t('main.ctrl.start.mic', { game: game.name, error: msg(err) }))
        }
      }
      // audio: end
    }
    for (const id of movableOrder(choice.order)) await movable[id]()
    // scenes: begin (after everything the game itself switched on, so the anti-cheat gate has already spoken)
    try {
      const toast = await this.d.scenes?.gameStarted(game)
      if (toast) this.d.ui.notify(toast.title, toast.body, () => this.d.ui.navigate('games', game.id))
    } catch (err) {
      this.reportError(t('main.ctrl.start.scene', { game: game.name, error: msg(err) }))
    }
    // scenes: end
    this.settleRun(run, game)
    // conductor: end
    this.sessionHook('applied', (s) => s.gameApplied(game, this.captureApplied(game))) // sessions: what the start switched on
  }

  private async onGameExited(game: GameProfile): Promise<void> {
    const appliedAtExit = this.captureApplied(game) // sessions: what was on, before anything is put back
    const problems: string[] = [] // sessions: the restore steps that failed
    // conductor: begin (each put-back step says whether it worked, for the run's summary)
    const run = this.runs.get(game.id) ?? null
    if (run && run.endedAt === null && this.boostSession?.gameId === game.id) this.settleStep(run, 'boost', true) // applied by hand during the game
    const undone = (id: StepId, from: number): void => {
      const s = run?.steps.find((x) => x.id === id)
      if (!s || !s.applied) return
      s.undo = problems.length > from ? 'failed' : 'restored'
    }
    // conductor: end
    if (this.boost.pendingGameId === game.id) this.boost = { ...this.boost, pendingGameId: null }
    // scenes: begin (left first: it was applied after everything else)
    try {
      problems.push(...((await this.d.scenes?.gameExited(game)) ?? []))
    } catch (err) {
      problems.push(t('main.ctrl.problem.scene', { error: msg(err) }))
      this.reportError(t('main.ctrl.exit.scene', { game: game.name, error: msg(err) }))
    }
    // scenes: end
    // boost2: begin
    let n = problems.length
    try {
      problems.push(...((await this.d.advanced?.gameExited(game)) ?? []))
    } catch (err) {
      problems.push(t('main.ctrl.problem.advanced', { error: msg(err) }))
      this.reportError(t('main.ctrl.exit.advanced', { game: game.name, error: msg(err) }))
    }
    undone('advanced', n) // conductor
    // boost2: end
    // audio: begin
    n = problems.length
    try {
      problems.push(...((await this.d.audio?.gameExited(game)) ?? []))
    } catch (err) {
      problems.push(t('main.ctrl.problem.mic', { error: msg(err) }))
      this.reportError(t('main.ctrl.exit.mic', { game: game.name, error: msg(err) }))
    }
    undone('mic', n) // conductor
    // audio: end
    n = problems.length
    if (this.boostSession?.gameId === game.id) {
      await this.restoreBoostNow().then(
        (r) => void problems.push(...r.errors),
        (err: unknown) => {
          problems.push(t('main.ctrl.problem.boost', { error: msg(err) }))
          this.reportError(t('main.ctrl.exit.boost', { game: game.name, error: msg(err) }))
        }
      )
    }
    undone('boost', n) // conductor
    n = problems.length
    if (this.d.bypass.status.autoStartedFor?.toLowerCase() === game.exe.toLowerCase()) {
      await this.d.bypass.stop().catch((err: unknown) => {
        problems.push(t('main.ctrl.problem.bypass', { error: msg(err) }))
        this.reportError(t('main.ctrl.exit.bypass', { game: game.name, error: msg(err) }))
      })
    }
    undone('bypass', n) // conductor
    n = problems.length
    if (this.gammaForExe?.toLowerCase() === game.exe.toLowerCase()) {
      this.gammaForExe = null
      try {
        this.applyGamma('off')
      } catch (err) {
        problems.push(t('main.ctrl.problem.gamma', { error: msg(err) }))
        this.reportError(t('main.ctrl.exit.gamma', { game: game.name, error: msg(err) }))
      }
    }
    undone('gamma', n) // conductor
    if (this.overlayForExe?.toLowerCase() === game.exe.toLowerCase()) {
      this.overlayForExe = null
      this.setOverlay(false)
    }
    undone('overlay', problems.length) // conductor: hiding a window has no failure to report
    n = problems.length
    try {
      this.d.crosshair?.gameExited(game)
    } catch (err) {
      problems.push(t('main.ctrl.problem.crosshair', { error: msg(err) }))
      this.reportError(t('main.ctrl.exit.crosshair', { game: game.name, error: msg(err) }))
    }
    undone('crosshair', n) // conductor
    // extras: begin (the refresh rate goes back; the frame record becomes the session's summary)
    n = problems.length
    try {
      for (const p of this.d.display?.gameExited(game) ?? []) {
        problems.push(p)
        this.reportError(p)
      }
    } catch (err) {
      problems.push(t('main.ctrl.problem.display', { error: msg(err) }))
      this.reportError(t('main.ctrl.exit.refresh', { game: game.name, error: msg(err) }))
    }
    undone('refresh-rate', n) // conductor
    const summary = this.d.frames?.take(game.exe) ?? null
    if (problems.length > 0) {
      this.d.notices?.('restore', t('main.ctrl.exit.notAllTitle', { game: game.name }), problems.join('; '))
    }
    // extras: end
    this.d.restore?.gameExited(game) // restore: the session of changes ends
    // acgate: begin (the choices made for this run end with it; the lines go to the session record)
    const gateNotes = this.gateNotes.get(game.id) ?? []
    this.gateNotes.delete(game.id)
    this.gateRisky.delete(game.id)
    this.d.acgate?.gameExited(game.id)
    this.d.advanced?.setGateSkip?.(game.id, false)
    // acgate: end
    this.finishRun(game, run, problems) // conductor: the summary of what was put back
    this.sessionHook('exit', (s) => s.gameExited(game, appliedAtExit, problems, summary, gateNotes)) // sessions: end of this game's session
  }

  // conductor: begin
  /** What the run sheet is built from: the game's own settings and what is true right now. */
  private conductorFacts(game: GameProfile): ConductorFacts {
    const weak = this.d.weakGuard?.weakReason(game) ?? null
    const skipNow = this.d.acgate?.skipped(game.id) ?? new Set<GateFeature>()
    let gate: ConductorFacts['gate'] = { active: false, mode: resolveGateMode(game), product: null, risky: [], skip: [...skipNow] }
    if (this.d.acgate) {
      const start = this.d.acgate.decide(game, this.configuredFeatures(game))
      gate = {
        active: start.decision.active,
        mode: start.decision.mode,
        product: start.profile.name,
        risky: start.decision.risky,
        skip: [...new Set([...start.decision.skip, ...skipNow])]
      }
    }
    const profile = this.data.bypassProfiles.find((p) => p.id === game.bypassProfileId)
    const adv = this.d.advanced?.autoInfo?.(game) ?? { auto: false, tweaks: 0, tuned: false }
    return {
      game: { id: game.id, name: game.name, exe: game.exe },
      weakReason: weak ? weakReasonDetail(weak) : null,
      bypass: { profileName: game.bypassProfileId ? (profile?.name ?? game.bypassProfileId) : null, stopFirst: game.stopBypassBeforeGame === true, state: this.d.bypass.status.state },
      gamma: { preset: game.gammaPreset, activeNow: this.d.gamma.getStatus().active },
      refreshHz: this.d.display?.chosenHz?.(game) ?? null,
      overlay: { wanted: game.overlay, visibleNow: this.overlayVisible },
      crosshair: game.crosshair?.show === true,
      boost: {
        enabled: game.boost.enabled,
        auto: game.boost.auto,
        closeApps: game.boost.closeApps.length,
        suspendApps: game.boost.suspendApps.length,
        raisePriority: game.boost.raisePriority,
        powerPlan: game.boost.powerPlan,
        activeNow: this.boost.active !== null
      },
      advanced: adv,
      mic: this.d.audio?.hasPreset?.(game) ?? false,
      gate,
      choice: this.d.conductor?.choice(game.id) ?? { off: [], order: [] }
    }
  }

  /** The run sheet of one game: a dry run (nothing is read from the game, nothing is changed). While the game runs it shows what this run did. */
  runSheet(gameId: string): RunSheet {
    const game = this.data.games.find((g) => g.id === gameId)
    if (!game) throw new Error(t('main.ctrl.boost.gameMissing', { id: gameId }))
    const record = this.runs.get(gameId) ?? null
    const live = record && record.endedAt === null ? record : null
    const last = record ?? this.d.conductor?.last(gameId) ?? null
    return buildRunSheet(this.conductorFacts(game), last, live)
  }

  /** Take the plan of this start (before anything changes) and open the record of the run. */
  private beginRun(game: GameProfile): RunRecord {
    const planned = new Set<StepId>()
    const steps: RunResult[] = []
    try {
      const sheet = buildRunSheet(this.conductorFacts(game))
      for (const s of sheet.before) {
        if (s.id === null || s.id === 'gate') continue
        if (s.outcome === 'runs') planned.add(s.id)
        steps.push({ id: s.id, applied: false, note: s.reason.slice(0, 400), startFailed: false, undo: 'none' })
      }
    } catch (err) {
      this.reportError(t('main.ctrl.run.sheet', { game: game.name, error: msg(err) }))
    }
    const run: RunRecord = { gameId: game.id, gameName: game.name, startedAt: (this.d.now ?? (() => new Date()))().toISOString(), endedAt: null, steps, problems: [] }
    this.runs.set(game.id, run)
    this.planned.set(run, planned)
    return run
  }

  private runStep(run: RunRecord, id: StepId): RunResult | undefined {
    return run.steps.find((s) => s.id === id)
  }

  private noteStep(run: RunRecord, id: StepId, applied: boolean, note: string): void {
    const s = this.runStep(run, id)
    if (!s) return
    s.applied = applied
    s.note = note.slice(0, 400)
  }

  /** A start step raised: the problem goes to the dashboard (as it always did) and the run's summary counts it. */
  private failStep(run: RunRecord, id: StepId, text: string): void {
    this.reportError(text)
    const s = this.runStep(run, id)
    if (!s) return
    s.startFailed = true
    s.applied = false
    s.note = text.slice(0, 400)
  }

  private settleStep(run: RunRecord, id: StepId, applied: boolean): void {
    const s = this.runStep(run, id)
    if (!s) return
    s.applied = applied && !s.startFailed
    s.undo = s.applied ? 'pending' : 'none'
    if (s.applied) s.note = t('main.ctrl.run.done')
  }

  /** After the start: what each step really changed, from the state the features themselves keep. */
  private settleRun(run: RunRecord, game: GameProfile): void {
    const key = game.exe.toLowerCase()
    const cross = this.d.crosshair?.status()
    this.settleStep(run, 'bypass', this.d.bypass.status.autoStartedFor?.toLowerCase() === key)
    this.settleStep(run, 'gamma', this.gammaForExe?.toLowerCase() === key)
    this.settleStep(run, 'overlay', this.overlayForExe?.toLowerCase() === key)
    this.settleStep(run, 'crosshair', cross?.visible === true && cross.gameName === game.name)
    this.settleStep(run, 'boost', this.boostSession?.gameId === game.id)
    this.settleStep(run, 'advanced', this.d.advanced?.appliedFor?.(game) ?? false)
    this.settleStep(run, 'refresh-rate', this.d.display?.holds?.(game) ?? false)
    this.settleStep(run, 'mic', (this.planned.get(run)?.has('mic') ?? false) && !(this.runStep(run, 'mic')?.startFailed ?? false))
    this.settleStep(run, 'stop-bypass', false)
  }

  /** The exit is done: whatever worked is "restored", the record is kept, and the summary is one line away. */
  private finishRun(game: GameProfile, run: RunRecord | null, problems: readonly string[]): void {
    if (!run) return
    for (const s of run.steps) if (s.applied && s.undo === 'pending') s.undo = 'restored'
    run.endedAt = (this.d.now ?? (() => new Date()))().toISOString()
    run.problems = problems.slice(0, 20).map((p) => p.slice(0, 400))
    try {
      this.d.conductor?.saveRun(run)
    } catch (err) {
      this.reportError(t('main.ctrl.run.notSaved', { game: game.name, error: msg(err) }))
    }
  }
  // conductor: end

  // acgate: begin
  /** Features the game has switched on, for the gate to look at. */
  configuredFeatures(game: GameProfile): GateFeature[] {
    const f: GateFeature[] = []
    if (game.bypassProfileId) f.push('bypass')
    if (game.gammaPreset !== 'off') f.push('gamma')
    if (game.overlay) f.push('overlay')
    if (game.crosshair?.show) f.push('crosshair')
    if (game.boost.enabled && game.boost.raisePriority) f.push('boost-priority')
    if (game.boost.enabled && game.boost.suspendApps.length > 0) f.push('boost-suspend')
    if (this.d.advanced?.hasProcessTweaks?.(game)) f.push('boost-priority')
    if (this.d.display?.hasChoice?.(game)) f.push('refresh-rate')
    if (this.d.audio?.hasPreset?.(game)) f.push('mic-engine')
    return [...new Set(f)]
  }

  /**
   * Ask the gate about this start. "block" mode registers the skips (the start paths and the boost
   * previews read them); "warn" mode shows the notice whose click is "skip these this session".
   * A gate that fails is reported and the start goes on as it would have.
   */
  private runGate(game: GameProfile): ReadonlySet<GateFeature> {
    const gate = this.d.acgate
    if (!gate) return new Set<GateFeature>()
    let start: AcGateStart
    try {
      start = gate.decide(game, this.configuredFeatures(game))
    } catch (err) {
      this.reportError(t('main.ctrl.gate.failed', { game: game.name, error: msg(err) }))
      return new Set<GateFeature>()
    }
    const { decision, notice } = start
    if (!decision.active) return new Set<GateFeature>()
    void this.scanBeforeStart(game, start.profile.name ?? t('main.ctrl.gate.itsAnticheat')) // the scan does not hold the start back
    if (decision.risky.length > 0) this.gateRisky.set(game.id, decision.risky)
    if (decision.skip.length > 0) gate.addSkips(game.id, decision.skip)
    if (notice) {
      this.gateNotes.set(game.id, [notice.record])
      const onClick =
        decision.mode === 'warn'
          ? (): void => {
              void this.skipRiskyThisSession(game.id).catch((err: unknown) => this.reportError(t('main.ctrl.gate.skipFailed', { game: game.name, error: msg(err) })))
            }
          : (): void => this.d.ui.navigate('games', game.id)
      this.d.ui.notify(notice.title, notice.body, onClick)
    }
    return gate.skipped(game.id)
  }

  /**
   * A game guarded by an anti-cheat (Marvel Rivals' ACE, Arc Raiders, CS2, Roblox, any kernel
   * anti-cheat in the gate's table). The static list is checked first; the gate's profile adds the
   * kernel-level ones. A table that cannot be read is reported by the gate itself; here it only
   * means "not known to be kernel-level".
   */
  isProtected(game: GameProfile): boolean {
    let kernel: boolean | null = null
    try {
      kernel = this.d.acgate?.profileForGame?.(game).kernel ?? null
    } catch (err) {
      this.reportError(t('main.ctrl.gate.profileUnreadable', { game: game.name, error: msg(err) }))
    }
    return isProtectedGame({ exe: game.exe, presetId: game.presetId, kernelAntiCheat: kernel })
  }

  /**
   * The protected-game policy: the app does not change the game's priority, CPU sets or efficiency
   * mode (the process tweaks of the classic and the advanced boost). It registers these as skipped
   * for this run, so manual applies leave them out too, and puts one line in the session record.
   * The bypass is not started for a game that did not ask for one (see protectedBypassBlock).
   */
  private applyProtectedPolicy(game: GameProfile, skip: Set<GateFeature>): void {
    const left: GateFeature[] = ['boost-priority']
    if (!game.bypassProfileId) left.push('bypass')
    for (const f of left) skip.add(f)
    this.d.acgate?.addSkips(game.id, left)
    this.gateNotes.set(game.id, [...(this.gateNotes.get(game.id) ?? []), PROTECTED_TEXTS.record(game.name)])
  }

  /**
   * Why the bypass (WinDivert) may not be started or stopped right now: a protected game is running
   * that did not ask for the bypass (no profile chosen, no "stop it before the game"). Null = allowed.
   * An error is raised to the caller; nothing is started or stopped silently.
   */
  protectedBypassBlock(action: 'start' | 'stop'): string | null {
    for (const r of this.runningGames()) {
      const game = this.data.games.find((g) => g.id === r.gameId)
      if (!game || game.bypassProfileId || game.stopBypassBeforeGame === true) continue
      if (this.isProtected(game)) return PROTECTED_TEXTS.bypassBlocked(game.name, action)
    }
    return null
  }

  /** The read-only driver scan for a game with a kernel anti-cheat; says so once when something listed is found. */
  private async scanBeforeStart(game: GameProfile, anticheat: string): Promise<void> {
    const gate = this.d.acgate
    if (!gate?.scan) return
    try {
      const found = (await gate.scan()).rows.filter((r) => r.attention).map((r) => r.label)
      if (found.length === 0 || !this.runningGames().some((r) => r.gameId === game.id)) return
      this.gateNotes.set(game.id, [...(this.gateNotes.get(game.id) ?? []), GATE_TEXTS.recordDrivers(found)])
      this.d.ui.notify(GATE_TEXTS.driversTitle(game.name), GATE_TEXTS.driversFound(anticheat, found), () => this.d.ui.navigate('doctor'))
    } catch (err) {
      this.reportError(t('main.ctrl.gate.scanFailed', { game: game.name, error: msg(err) }))
    }
  }

  /** "Stop the bypass before this game": through the bypass's own stop path. A failure is reported. */
  private async stopBypassForGame(game: GameProfile): Promise<void> {
    const s = this.d.bypass.status
    if (s.state !== 'running' && s.state !== 'starting') return
    try {
      await this.d.bypass.stop()
      const note = GATE_TEXTS.bypassStopped(game.name)
      this.gateNotes.set(game.id, [...(this.gateNotes.get(game.id) ?? []), note])
      this.d.ui.notify(t('main.ctrl.gate.bypassStopped', { game: game.name }), note)
    } catch (err) {
      const why = GATE_TEXTS.bypassStopFailed(game.name, msg(err))
      this.gateNotes.set(game.id, [...(this.gateNotes.get(game.id) ?? []), why])
      this.reportError(why)
    }
  }

  /**
   * The one click of the warning: skip what the anti-cheat documents as risky for the rest of this
   * run. What those actions already did is put back through the same paths the game's exit uses.
   * Returns what was skipped (empty when nothing was documented or the game is not running).
   */
  async skipRiskyThisSession(gameId: string): Promise<GateFeature[]> {
    const game = this.data.games.find((g) => g.id === gameId)
    const gate = this.d.acgate
    const risky = this.gateRisky.get(gameId) ?? []
    if (!game || !gate || risky.length === 0 || !this.runningGames().some((r) => r.gameId === gameId)) return []
    gate.addSkips(gameId, risky)
    const wants = new Set(risky)
    const run = async (label: 'gamma' | 'overlay' | 'crosshair' | 'refresh' | 'mic' | 'boost' | 'advanced' | 'bypass', fn: () => Promise<unknown> | unknown): Promise<void> => {
      try {
        await fn()
      } catch (err) {
        this.reportError(t(`main.ctrl.skip.${label}`, { game: game.name, error: msg(err) }))
      }
    }
    const key = game.exe.toLowerCase()
    if (wants.has('gamma') && this.gammaForExe?.toLowerCase() === key) {
      await run('gamma', () => {
        this.gammaForExe = null
        this.applyGamma('off')
      })
    }
    if (wants.has('overlay') && this.overlayForExe?.toLowerCase() === key) {
      this.overlayForExe = null
      await run('overlay', () => this.setOverlay(false))
    }
    if (wants.has('crosshair')) await run('crosshair', () => this.d.crosshair?.gameExited(game))
    if (wants.has('refresh-rate')) {
      await run('refresh', () => {
        for (const p of this.d.display?.gameExited(game) ?? []) this.reportError(p)
      })
    }
    if (wants.has('mic-engine')) await run('mic', async () => void (await this.d.audio?.gameExited(game)))
    if (wants.has('boost-priority') || wants.has('boost-suspend')) {
      if (this.boostSession?.gameId === game.id) {
        await run('boost', async () => {
          await this.restoreBoostNow()
          if (game.boost.enabled && game.boost.auto && !isEmptyPlan(await this.previewBoost(game.id))) await this.applyBoost(game.id)
        })
      }
      if (wants.has('boost-priority')) {
        this.d.advanced?.setGateSkip?.(game.id, true)
        await run('advanced', async () => {
          const problems = (await this.d.advanced?.gameExited(game)) ?? []
          for (const p of problems) this.reportError(p)
          await this.d.advanced?.gameStarted(game)
        })
      }
    }
    if (wants.has('bypass') && this.d.bypass.status.autoStartedFor?.toLowerCase() === key) {
      await run('bypass', () => this.d.bypass.stop())
    }
    const line = GATE_TEXTS.skippedByYou(risky)
    this.gateNotes.set(gameId, [...(this.gateNotes.get(gameId) ?? []), line])
    this.d.ui.notify(t('main.ctrl.gate.skipped', { game: game.name }), line)
    this.d.ui.statusChanged()
    return [...risky]
  }
  // acgate: end

  // sessions: begin
  /** What is on right now, as the history records it (the history keeps the union over the session). */
  private captureApplied(game: GameProfile): Applied {
    const a = emptyApplied()
    const b = this.d.bypass.status
    if (b.state === 'running' || b.state === 'starting') {
      const name = this.data.bypassProfiles.find((p) => p.id === b.profileId)?.name ?? b.profileId ?? t('main.ctrl.session.profile')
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
      this.reportError(t('main.ctrl.session.failed', { what, error: msg(err) }))
    }
  }
  // sessions: end

  // ---- boost ---------------------------------------------------------------

  async previewBoost(gameId: string): Promise<BoostPlan> {
    const game = this.data.games.find((g) => g.id === gameId)
    if (!game) throw new Error(t('main.ctrl.boost.gameMissing', { id: gameId }))
    const [processes, plans] = await Promise.all([this.d.listProcesses(), this.d.listPowerPlans()])
    this.gameChildCache.delete(game.id) // a preview is read fresh: the game may have started its real program since the last look
    const children = this.gameChildren(game.id)
    // acgate: begin (what this run's anti-cheat gate skips is left out of the plan, for manual applies too)
    const skip = this.d.acgate?.skipped(game.id)
    if (skip && (skip.has('boost-priority') || skip.has('boost-suspend'))) {
      const gated: GameProfile = {
        ...game,
        boost: {
          ...game.boost,
          raisePriority: skip.has('boost-priority') ? false : game.boost.raisePriority,
          suspendApps: skip.has('boost-suspend') ? [] : game.boost.suspendApps
        }
      }
      const plan = buildBoostPlan(gated, processes, plans, this.d.ownPids, children)
      const left = [...skip].filter((f) => f === 'boost-priority' || f === 'boost-suspend')
      const why = this.isProtected(game) ? t('main.ctrl.boost.leftOutProtected', { game: game.name }) : t('main.ctrl.boost.leftOutRisky')
      plan.warnings.push(t('main.ctrl.boost.leftOut', { why, features: left.map((f) => FEATURE_LABELS[f]).join(', ') }))
      return plan
    }
    // acgate: end
    return buildBoostPlan(game, processes, plans, this.d.ownPids, children)
  }

  async applyBoost(gameId: string): Promise<void> {
    if (this.boostSession) throw new Error(t('main.ctrl.boost.alreadyActive', { game: this.boostSession.gameName }))
    const plan = await this.previewBoost(gameId)
    if (isEmptyPlan(plan)) throw new Error(t('main.ctrl.boost.nothingToDo', { game: plan.gameName, why: plan.warnings.join(' ') || t('main.ctrl.boost.noAppsMatch') }))
    const file = this.path(BOOST_SESSION_FILE)
    const session = await executeBoost(plan, this.d.boostOps, (s) => writeJsonFile(file, s), undefined, this.d.restore?.recorder) // restore: recorder
    this.boostSession = session
    this.boost = { ...this.boost, pendingGameId: null, active: { gameId, gameName: plan.gameName, startedAt: session.startedAt, errors: session.errors } }
    this.d.notices?.('boost', t('main.ctrl.boost.appliedTitle', { game: plan.gameName }), session.errors.length > 0 ? t('main.ctrl.boost.partlyFailedBody', { errors: session.errors.join('; ') }) : t('main.ctrl.boost.appliedBody')) // extras
    if (session.errors.length > 0) this.reportError(t('main.ctrl.boost.partlyFailed', { game: plan.gameName, errors: session.errors.join('; ') }))
    this.d.ui.statusChanged()
  }

  async restoreBoostNow(): Promise<RestoreResult> {
    const session = this.boostSession ?? readJsonFile(this.path(BOOST_SESSION_FILE), boostSessionSchema)
    if (!session) return { errors: [], notes: [t('main.ctrl.boost.noneActive')] }
    const result = await restoreBoost(session, this.d.boostOps, this.d.restore?.recorder) // restore: recorder
    removeFile(this.path(BOOST_SESSION_FILE))
    this.boostSession = null
    this.boost = { ...this.boost, active: null, last: { at: new Date().toISOString(), gameName: session.gameName, ...result } }
    if (result.errors.length > 0) this.reportError(t('main.ctrl.boost.restoreFailed', { errors: result.errors.join('; ') }))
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
    this.fpsRowsRetargeted = false
    this.d.ui.setOverlayVisible(visible)
    // While the overlay is shown the choice between several running games is looked at again every few seconds.
    if (visible && this.fpsTargetTimer === null) {
      this.fpsTargetTimer = this.d.scheduler.setInterval(() => this.syncFps(false), FPS_TARGET_POLL_MS)
    } else if (!visible && this.fpsTargetTimer !== null) {
      this.d.scheduler.clearInterval(this.fpsTargetTimer)
      this.fpsTargetTimer = null
    }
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
    const game = this.chosenGame()
    if (!game) {
      this.fpsFailedExe = null
      this.stopFps(FPS_REASONS.noGame)
      return
    }
    const key = game.exe.toLowerCase()
    if (this.fpsExe === key) return
    if (this.fpsFailedExe === key) return
    // protected games: no ETW trace until the game has been up a while (the poll while the overlay shows retries)
    const profile = this.data.games.find((g) => g.id === game.gameId)
    if (profile && this.isProtected(profile)) {
      const wait = captureWaitMs(true, this.nowMs() - (this.gameUpSince.get(key) ?? this.nowMs()))
      if (wait > 0) {
        if (this.fpsExe !== null) this.stopFps(FPS_REASONS.protectedWait)
        if (this.fpsReason !== FPS_REASONS.protectedWait) {
          this.fpsLog.add(this.nowMs(), `app: ${game.name} is a protected game; the frame capture waits ${Math.ceil(wait / 1000)} s after its start`)
        }
        this.fpsReason = FPS_REASONS.protectedWait
        return
      }
    }
    if (this.fpsExe !== null) {
      this.fpsLog.add(this.nowMs(), `app: the capture moves from ${this.fpsExe} to ${key}: ${describeWhy(this.fpsChosenWhy ?? 'first-listed')}`)
      this.stopFps(FPS_REASONS.startingCapture)
    } else if (this.runningGames().filter((g) => g.pids.length > 0).length > 1) {
      this.fpsLog.add(this.nowMs(), `app: several games are running; ${key} is captured because ${describeWhy(this.fpsChosenWhy ?? 'first-listed')}`)
    }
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

  /** A line from the overlay window's keeper, for the capture log in the Doctor. */
  noteOverlay(line: string): void {
    this.fpsLog.add(this.nowMs(), `app: ${line}`)
  }

  /** Whether a process is a running game of the library or a child of one (the overlay follows such a window). */
  isGameProcess(pid: number): boolean {
    return gameOwningPid(this.runningGames(), pid, () => this.d.fpsTarget?.parentMap?.()) !== undefined
  }

  /** The running game the FPS capture and the overlay's numbers belong to (null when none runs). */
  private chosenGame(): RunningGame | null {
    const choice = this.fpsChooser.choose(this.runningGames(), this.d.fpsTarget ?? {}, this.nowMs())
    this.fpsChosenWhy = choice?.why ?? null
    return choice?.game ?? null
  }

  /**
   * PresentMon sees frames, none from the watched program, and one of the programs it sees is
   * another game of the library that is running: that game is the one on screen. Moves the
   * capture to it, once per overlay session (so two games can never make it swing back and forth).
   */
  private retargetFromRows(s: FpsCaptureStats): void {
    if (this.fpsRowsRetargeted || this.fpsExe === null || !this.overlayVisible || s.rows === 0 || s.matchedRows > 0) return
    const other = runningGameAmong(this.runningGames(), s.apps.map((a) => a.name), this.fpsExe)
    if (!other) return
    this.fpsRowsRetargeted = true
    this.fpsLog.add(this.nowMs(), `app: PresentMon sees frames from ${other.exe}, another running game of yours, and none from ${this.fpsExe}; the capture moves to ${other.exe}`)
    this.fpsChooser.force(other.exe)
    this.syncFps(true)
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
    if (client) void client.request({ type: 'fps.stop' }).catch((e: unknown) => this.reportError(t('main.ctrl.stopFps', { error: msg(e) })))
  }

  /** What the running capture can say about having no frames (counts since PresentMon started). */
  private noFramesNow(): NoFramesVerdict {
    const exe = this.fpsProgram ?? this.fpsExe ?? t('main.ctrl.fps.theGame')
    if (this.fpsSpawnedAt === null) return { reason: this.fpsReason, details: [t('main.ctrl.fps.watching', { exe })], todo: null }
    return noFramesVerdict({ exe, sinceStartMs: this.nowMs() - this.fpsSpawnedAt, stats: this.fpsStats })
  }

  /** FPS, 1% low and 0.1% low with the reason for each one that is missing. */
  currentFps(): { fps: Metric; low1: Metric; low01: Metric; source: string | null } {
    if (this.fpsExe === null) {
      const none = fpsMissing(this.fpsReason)
      return { fps: none, low1: none, low01: none, source: null }
    }
    const snap = this.fpsTracker.snapshot(this.nowMs(), this.noFramesNow().reason)
    return { fps: snap.fps, low1: snap.low1, low01: snap.low01, source: snap.pid === null ? null : `${this.followedName(snap.pid) ?? this.fpsExe}, PID ${snap.pid}` }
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
      const watched = this.fpsProgram ?? this.fpsExe
      const child = snap.pid === null ? null : this.followedName(snap.pid)
      const pid = snap.pid ?? '?'
      const details = [t('main.ctrl.fps.watching', { exe: watched }), child ? t('main.ctrl.fps.framesFromChild', { pid, child, watched }) : t('main.ctrl.fps.framesFrom', { pid })]
      if (s) details.push(t('main.ctrl.fps.rows', { rows: fmt().number(s.rows), matched: fmt().number(s.matchedRows) }))
      const fps = fmt().number(snap.fps.value)
      return { stage: 'ok', headline: child ? t('main.ctrl.fps.headlineChild', { fps, child, watched }) : t('main.ctrl.fps.headline', { fps, exe: watched }), details, todo: null }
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
    const state: FpsDiagState = { diagnosis: this.fpsDiagnosis(), log: this.fpsLog.all(), test: { allowed: blocked === null, reason: blocked } }
    const hints = this.runningGames().flatMap((g) => this.childViews(g.gameId).filter((c) => !c.inLibrary).map((c) => libraryHint(g.exe, c.name)))
    return hints.length > 0 ? { ...state, libraryHints: hints } : state
  }

  /** The program name of a followed child PID of the current capture, from the helper's counts; null for the listed program itself. */
  private followedName(pid: number): string | null {
    return this.fpsStats?.followed?.find((f) => f.pid === pid)?.name ?? null
  }

  /** Why a test capture cannot run now, or null when it can. */
  private fpsTestBlocked(): string | null {
    const st = this.d.helper.status.state
    if (this.d.safeMode || st === 'safe-mode') return t('main.ctrl.fps.testSafeMode')
    if (st === 'not-installed') return t('main.ctrl.fps.testNoHelper')
    if (!this.d.helper.isConnected()) return t('main.ctrl.fps.testNotConnected', { state: st })
    if (this.fpsTestRunning) return t('main.ctrl.fps.testRunning')
    if (!this.runningGames().some((g) => g.pids.length > 0)) return t('main.ctrl.fps.testNoGame')
    return null
  }

  /**
   * Run a 5-second capture of the running game through the admin helper and say what happened.
   * Raises (with the reason) when it cannot run; the result is data, never a guess.
   */
  async testFpsCapture(): Promise<FpsTestResult> {
    const blocked = this.fpsTestBlocked()
    if (blocked !== null) throw new Error(blocked)
    const game = this.chosenGame()
    const client = this.d.helper.connectedClient()
    if (!game || !client) throw new Error(t('main.ctrl.fps.testCannotRun'))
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
    if (!adapters.some((a) => a.interfaceIndex === interfaceIndex)) throw new Error(t('main.ctrl.dns.noAdapter', { index: interfaceIndex }))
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
        what: action.kind === 'set' ? t('main.ctrl.dns.journalSet', { servers: action.servers.join(', '), adapter: adapter.alias }) : t('main.ctrl.dns.journalAuto', { adapter: adapter.alias }),
        target: dnsTarget,
        before: dnsWording(adapter),
        after: action.kind === 'set' ? action.servers.join(', ') : DNS_AUTOMATIC,
        reversible: firstChange ? 'yes' : 'partly',
        persistent: true,
        ...(firstChange ? {} : { note: t('main.ctrl.dns.journalNote') }),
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
    if (!snap) throw new Error(t('main.ctrl.dns.noSnapshot'))
    const errors: string[] = []
    for (const a of restoreActions(snap)) {
      const snapAdapter = snap.adapters.find((x) => x.interfaceIndex === a.interfaceIndex) // restore
      try {
        await this.runDnsAction(a)
        if (snapAdapter) this.d.restore?.recorder.reverted('dns', dnsTargetOf(snapAdapter), { ok: true }) // restore
      } catch (err) {
        if (snapAdapter) this.d.restore?.recorder.reverted('dns', dnsTargetOf(snapAdapter), { ok: false, error: msg(err) }) // restore
        errors.push(t('main.ctrl.dns.adapterFailed', { index: a.interfaceIndex, error: msg(err) }))
      }
    }
    if (errors.length > 0) throw new Error(t('main.ctrl.dns.restoreFailed', { errors: errors.join('; ') }))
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
      problems.push(t('main.ctrl.problem.shutdown', { error: msg(err) }))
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
      this.reportError(t('main.ctrl.session.failedLower', { error: msg(err) }))
    }
  }

  private async undoEverything(problems: string[]): Promise<void> {
    this.watcher.stop()
    try {
      this.d.gamma.restore()
    } catch (err) {
      problems.push(t('main.ctrl.problem.gamma', { error: msg(err) }))
    }
    if (this.boostSession) {
      const r = await this.restoreBoostNow()
      problems.push(...r.errors)
    }
    // scenes: begin
    try {
      problems.push(...((await this.d.scenes?.shutdown()) ?? []))
    } catch (err) {
      problems.push(t('main.ctrl.problem.scene', { error: msg(err) }))
    }
    // scenes: end
    // boost2: begin
    try {
      problems.push(...((await this.d.advanced?.shutdown()) ?? []))
    } catch (err) {
      problems.push(t('main.ctrl.problem.advanced', { error: msg(err) }))
    }
    // boost2: end
    // extras: begin
    try {
      problems.push(...(this.d.display?.shutdown() ?? []))
    } catch (err) {
      problems.push(t('main.ctrl.problem.display', { error: msg(err) }))
    }
    // extras: end
    if (this.d.bypass.status.state === 'running') {
      await this.d.bypass.stop().catch((err: unknown) => problems.push(t('main.ctrl.problem.bypass', { error: msg(err) })))
    }
    this.stopFps(FPS_REASONS.hidden)
    try {
      this.d.crosshair?.shutdown()
    } catch (err) {
      problems.push(t('main.ctrl.problem.crosshair', { error: msg(err) }))
    }
  }
}
