/**
 * Ties everything together: when a configured game starts or exits, the
 * per-game settings decide what happens (bypass, boost, gamma, overlay).
 * Also restores leftovers from a crash at startup and undoes everything on
 * quit. Electron-specific pieces (windows, tray, notifications) are behind
 * the small `ui` interface so this class is tested with fakes.
 */
import path from 'node:path'
import { BOOST_SESSION_FILE, DNS_SNAPSHOT_FILE } from '../shared/app'
import { settingsForPreset } from '../shared/gamma-curve'
import type { AppData, CrosshairStatus, GameProfile, GammaPresetId } from '../shared/schemas'
import type { AdapterDns, AppStatus, BoostPlan, BoostStatus, DnsPresetId, PowerPlan, ProcessInfo, RestoreResult, RunningGame } from '../shared/types'
import type { BypassManager } from './bypass/manager'
import { boostSessionSchema, executeBoost, restoreBoost, type BoostOps, type BoostSession } from './boost/executor'
import { buildBoostPlan, isEmptyPlan } from './boost/plan'
import type { GammaController } from './gamma/controller'
import type { HelperConnection } from './helper/connection'
import { readJsonFile, removeFile, writeJsonFile } from './json-file'
import { dnsSnapshotSchema, presetAction, restoreActions, type DnsAction } from './network/dns'
import type { PingMonitor } from './network/monitor'
import { ProcessWatcher, type Scheduler, type WatchEvent } from './processes/watcher'
import type { DataStore } from './store'
import { fpsFromFrametimes, trimToWindow } from './overlay/presentmon'
import type { WeakReason } from '../shared/weak-names'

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

const IDLE_CROSSHAIR: CrosshairStatus = { visible: false, source: null, presetName: null, gameName: null, displayLabel: null, displayHow: null, error: null }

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
  private frametimes: number[] = []
  private fpsNote = 'FPS needs PresentMon and the admin helper (see README).'
  private fpsPid: number | null = null
  hotkeyProblems: AppStatus['hotkeys'] = { overlay: null, gamma: null, crosshair: null }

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
      if (!d.helper.isConnected()) {
        d.bypass.onHelperClosed()
        this.fpsPid = null
      }
      d.ui.statusChanged()
    })
    d.helper.on('event', (e) => {
      if (e.type === 'fps.frames') {
        this.frametimes = trimToWindow([...this.frametimes, ...e.frametimesMs], 1000)
      } else if (e.type === 'fps.exit') {
        this.fpsPid = null
        this.frametimes = []
        this.fpsNote = `PresentMon stopped${e.reason ? `: ${e.reason}` : ''}`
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
    this.lastError = `${(this.d.now ?? (() => new Date()))().toLocaleTimeString()} ${message}`
    this.d.ui.statusChanged()
  }

  /** Startup: undo leftovers from a crash, then start watching. */
  async init(): Promise<void> {
    try {
      this.gammaRestoredOnStartup = this.d.gamma.recoverOnStartup()
    } catch (err) {
      this.gammaError = `Could not restore the screen gamma left from last time: ${msg(err)}`
    }
    const leftover = readJsonFile(this.path(BOOST_SESSION_FILE), boostSessionSchema)
    if (leftover) {
      const result = await restoreBoost(leftover, this.d.boostOps)
      removeFile(this.path(BOOST_SESSION_FILE))
      this.boost.last = { at: new Date().toISOString(), gameName: `${leftover.gameName} (left over from last run)`, ...result }
      if (result.errors.length > 0) this.reportError(`Restoring the last boost: ${result.errors.join('; ')}`)
    }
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
      overlay: { visible: this.overlayVisible, fps: this.fpsPid !== null ? 'presentmon' : 'unavailable', fpsNote: this.fpsNote },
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
        await this.onGameStarted(game, e.pids)
      }
    } else {
      const seen = this.weakSeen.get(key)
      this.weakSeen.delete(key)
      // A weak name that never ran inside the game's folder was never recognised, so there is nothing to undo.
      if (!(weak && seen !== 'inside')) await this.onGameExited(game)
    }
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
      this.d.ui.notify(`${game.name} was recognised`, `${game.exe} is a shared or generic program name, so nothing was applied automatically. Open the game's page to start bypass or boost by hand.`, () => this.d.ui.navigate('games', game.id))
      this.d.ui.statusChanged()
    }
  }

  private async onGameStarted(game: GameProfile, pids: number[]): Promise<void> {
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
    if (game.overlay && !this.overlayVisible) {
      this.overlayForExe = game.exe
      this.setOverlay(true) // also starts FPS for the running game
    } else if (this.overlayVisible) {
      void this.startFps(pids[0])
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
  }

  private async onGameExited(game: GameProfile): Promise<void> {
    if (this.boost.pendingGameId === game.id) this.boost = { ...this.boost, pendingGameId: null }
    if (this.boostSession?.gameId === game.id) {
      await this.restoreBoostNow().catch((err: unknown) => this.reportError(`Restore after ${game.name}: ${msg(err)}`))
    }
    if (this.d.bypass.status.autoStartedFor?.toLowerCase() === game.exe.toLowerCase()) {
      await this.d.bypass.stop().catch((err: unknown) => this.reportError(`Stop bypass after ${game.name}: ${msg(err)}`))
    }
    if (this.gammaForExe?.toLowerCase() === game.exe.toLowerCase()) {
      this.gammaForExe = null
      try {
        this.applyGamma('off')
      } catch (err) {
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
      this.reportError(`Hide the crosshair after ${game.name}: ${msg(err)}`)
    }
  }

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
    const session = await executeBoost(plan, this.d.boostOps, (s) => writeJsonFile(file, s))
    this.boostSession = session
    this.boost = { ...this.boost, pendingGameId: null, active: { gameId, gameName: plan.gameName, startedAt: session.startedAt, errors: session.errors } }
    if (session.errors.length > 0) this.reportError(`Boost for ${plan.gameName} partly failed: ${session.errors.join('; ')}`)
    this.d.ui.statusChanged()
  }

  async restoreBoostNow(): Promise<RestoreResult> {
    const session = this.boostSession ?? readJsonFile(this.path(BOOST_SESSION_FILE), boostSessionSchema)
    if (!session) return { errors: [], notes: ['No boost is active.'] }
    const result = await restoreBoost(session, this.d.boostOps)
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
      const running = this.runningGames()[0]
      if (running) void this.startFps(running.pids[0])
    } else {
      this.d.ping.unsubscribe()
      this.stopFps()
    }
    this.d.ui.statusChanged()
  }

  toggleOverlay(): void {
    this.overlayForExe = null
    this.setOverlay(!this.overlayVisible)
  }

  isOverlayVisible(): boolean {
    return this.overlayVisible
  }

  private async startFps(pid: number | undefined): Promise<void> {
    if (pid === undefined || this.fpsPid === pid) return
    const st = this.d.helper.status.state
    if (st !== 'connected' && st !== 'installed') {
      this.fpsNote = 'FPS needs the admin helper (Settings) and PresentMon.'
      return
    }
    try {
      await this.d.helper.request({ type: 'fps.start', pid })
      this.fpsPid = pid
      this.fpsNote = 'PresentMon'
    } catch (err) {
      this.fpsNote = msg(err)
    }
    this.d.ui.statusChanged()
  }

  private stopFps(): void {
    if (this.fpsPid === null) return
    this.fpsPid = null
    this.frametimes = []
    const client = this.d.helper.connectedClient()
    if (client) void client.request({ type: 'fps.stop' }).catch((e: unknown) => this.reportError(`Stop FPS: ${msg(e)}`))
  }

  currentFps(): { fps: number | null; note: string } {
    if (this.fpsPid === null) return { fps: null, note: this.fpsNote }
    return { fps: fpsFromFrametimes(this.frametimes), note: 'PresentMon' }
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
    if (!readJsonFile(file, dnsSnapshotSchema)) {
      // Keep the very first state so "Restore" always goes back to before the app touched DNS.
      writeJsonFile(file, { takenAt: new Date().toISOString(), adapters })
    }
    await this.runDnsAction(presetAction(interfaceIndex, preset))
    this.d.ui.statusChanged()
  }

  async restoreDns(): Promise<void> {
    const file = this.path(DNS_SNAPSHOT_FILE)
    const snap = readJsonFile(file, dnsSnapshotSchema)
    if (!snap) throw new Error('There is no saved DNS state to restore; the app has not changed DNS.')
    const errors: string[] = []
    for (const a of restoreActions(snap)) {
      try {
        await this.runDnsAction(a)
      } catch (err) {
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
    if (this.d.bypass.status.state === 'running') {
      await this.d.bypass.stop().catch((err: unknown) => problems.push(`bypass: ${msg(err)}`))
    }
    this.stopFps()
    try {
      this.d.crosshair?.shutdown()
    } catch (err) {
      problems.push(`crosshair: ${msg(err)}`)
    }
    this.d.helper.disconnect()
    return problems
  }
}
