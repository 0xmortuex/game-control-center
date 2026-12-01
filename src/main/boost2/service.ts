/**
 * The advanced boost as the app sees it: per-game switches (boost2.json), the apply / restore
 * cycle with its crash-safe record (boost2-session.json), the read-only info rows, and the A/B
 * measurement (boost-compare.json). Every system call is behind AdvancedOps / AdvancedReader, so
 * the tests use fakes.
 */
import path from 'node:path'
import {
  BACKGROUND_ALLOW_LIST,
  BOOST2_CONFIG_FILE,
  BOOST2_CONFIG_VERSION,
  BOOST2_SESSION_FILE,
  BOOST_COMPARE_FILE,
  BOOST_COMPARE_VERSION,
  PRESETS,
  REGISTRY_TARGETS,
  TWEAKS,
  advancedSessionSchema,
  boost2ConfigFileSchema,
  compareFileSchema,
  defaultGameConfig,
  matchingPreset,
  tweakDef,
  type AdvancedPlan,
  type AdvancedSession,
  type AppliedItem,
  type Boost2ConfigFile,
  type Boost2Snapshot,
  type CompareFile,
  type CompareSnapshot,
  type ConfigPatch,
  type GameAdvancedConfig,
  type InfoRow,
  type PowerSettingKey,
  type PresetId,
  type RecordingState,
  type RegistryTargetId,
  type StepSpec,
  type TweakId,
  type TweakRowView
} from '../../shared/boost2'
import type { RestoreResult } from '../../shared/types'
import { readJsonFile, removeFile, writeJsonFile } from '../json-file'
import { VersionedStore, type VersionedFileSpec } from '../versioned-store'
import { CompareRecorder, compareRuns, type Reading } from './compare'
import { accessDeniedNote, applyAdvanced, isProcessStep, journalCurrent, restoreAdvanced, revertItem, type AdvancedOps } from './executor'
import type { ChangeRecorder } from '../restore/types' // restore
import { buildAdvancedPlan, exeBelongsToGame, playingExePath, powerValueText, type HybridInfo, type PlanEnv, type PowerRead, type ProcRow, type RegRead } from './logic'
import { fmt as numbers, t } from '../i18n'
import type { GameChild } from '../processes/game-tree'
import type { AdvancedReader } from './real-ops'

export const BOOST2_CONFIG_SPEC: VersionedFileSpec<Boost2ConfigFile> = {
  label: 'boost2.json',
  version: BOOST2_CONFIG_VERSION,
  schema: boost2ConfigFileSchema,
  migrations: {},
  createDefault: () => ({ version: BOOST2_CONFIG_VERSION, games: {} })
}

export const COMPARE_SPEC: VersionedFileSpec<CompareFile> = {
  label: 'boost-compare.json',
  version: BOOST_COMPARE_VERSION,
  schema: compareFileSchema,
  migrations: {},
  createDefault: () => ({ version: BOOST_COMPARE_VERSION, runs: [] })
}

/** The part of the overlay metrics this feature reads (the shape of OverlayMetrics: each reading is { value, unavailable }). */
export interface MetricsLike {
  fps: { value: number | null }
  fpsLow1: { value: number | null }
  fpsLow01: { value: number | null }
  sensors: { cpuLoad: { value: number | null }; gpuLoad: { value: number | null } }
  /** tune: frame times (ms) since the previous push, when the frame pipeline has any (stall filter of Auto-tune). */
  frametimesMs?: readonly number[]
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

/** The one place that maps the metrics event to the readings this feature records. */
export function readingFromMetrics(m: MetricsLike): Reading {
  return {
    fpsAvg: num(m.fps.value),
    fps1Low: num(m.fpsLow1.value),
    fps01Low: num(m.fpsLow01.value),
    cpuLoad: num(m.sensors.cpuLoad.value),
    gpuLoad: num(m.sensors.gpuLoad.value)
  }
}

export interface GameRef {
  id: string
  name: string
  exe: string
}

export interface AdvancedDeps {
  dataDir: string
  ops: AdvancedOps
  reader: AdvancedReader
  games: () => GameRef[]
  ownPids: ReadonlySet<number>
  /** Games running right now (the controller's view). */
  runningPids: (gameId: string) => number[]
  /** The programs the game's listed program started that are the ones playing (absent: only the listed program is tweaked). */
  gameChildren?: (gameId: string) => readonly GameChild[]
  helperConnected: () => boolean
  changed: () => void
  /** The change journal (restore points); without one nothing is written down. */
  recorder?: ChangeRecorder // restore
  now?: () => Date
  newId?: () => string
}

const msg = (err: unknown): string => (err instanceof Error ? err.message : String(err))

// acgate: begin
/** Tweaks that change the priority, CPU cores or efficiency mode of a program (the ones an anti-cheat can protect against). */
export const PROCESS_TWEAKS: readonly TweakId[] = ['game.ecoQosOff', 'game.cpuSetPCores', 'bg.ecoQos']
export function gateSkipNote(): string {
  return t('tune.svc.gateSkip')
}
// acgate: end

export class AdvancedBoostService {
  private readonly configStore: VersionedStore<Boost2ConfigFile>
  private readonly compareStore: VersionedStore<CompareFile>
  private session: AdvancedSession | null = null
  private last: Boost2Snapshot['last'] = null
  private readonly recorder: CompareRecorder
  private recordingProblem: string | null = null
  private busy = false
  /** Programs (lower case) that refused a change this run: protected, skipped in later plans. */
  private readonly denied = new Set<string>()
  /** acgate: games (by id) whose process changes the anti-cheat gate leaves out of every plan this run. */
  private readonly gateSkip = new Set<string>()
  private idSeq = 0

  constructor(private readonly d: AdvancedDeps) {
    this.configStore = VersionedStore.open(path.join(d.dataDir, BOOST2_CONFIG_FILE), BOOST2_CONFIG_SPEC)
    this.compareStore = VersionedStore.open(path.join(d.dataDir, BOOST_COMPARE_FILE), COMPARE_SPEC)
    this.recorder = new CompareRecorder(() => (d.now ?? (() => new Date()))().getTime())
  }

  private get sessionFile(): string {
    return path.join(this.d.dataDir, BOOST2_SESSION_FILE)
  }
  private now(): Date {
    return (this.d.now ?? (() => new Date()))()
  }
  private newId(): string {
    return this.d.newId ? this.d.newId() : `c-${this.now().getTime().toString(36)}-${(this.idSeq++).toString(36)}`
  }

  // ---- config ---------------------------------------------------------------------------------------

  config(gameId: string): GameAdvancedConfig {
    return this.configStore.get().games[gameId] ?? defaultGameConfig()
  }

  setConfig(gameId: string, patch: ConfigPatch): GameAdvancedConfig {
    if (!this.d.games().some((g) => g.id === gameId)) throw new Error(`game "${gameId}" does not exist`)
    const allow = new Set(BACKGROUND_ALLOW_LIST)
    if (patch.backgroundApps) {
      const bad = patch.backgroundApps.filter((n) => !allow.has(n.toLowerCase()))
      if (bad.length > 0) throw new Error(t('tune.svc.notAllowed', { names: bad.join(', ') }))
    }
    const next = this.configStore.update((f) => {
      const cur = f.games[gameId] ?? defaultGameConfig()
      const preset = patch.preset ? PRESETS.find((p) => p.id === patch.preset) : undefined
      const merged: GameAdvancedConfig = {
        ...cur,
        tweaks: preset ? [...preset.tweaks] : (patch.tweaks ?? cur.tweaks),
        backgroundApps: patch.backgroundApps ? [...new Set(patch.backgroundApps.map((n) => n.toLowerCase()))] : cur.backgroundApps,
        auto: patch.auto ?? cur.auto
      }
      merged.tweaks = [...new Set(merged.tweaks)]
      return { ...f, games: { ...f.games, [gameId]: merged } }
    })
    this.d.changed()
    return next.games[gameId] as GameAdvancedConfig
  }

  resetConfigFile(): string {
    return this.configStore.resetBroken()
  }

  // acgate: begin
  /** True when this game's switched-on tweaks include one that changes another program's priority, cores or efficiency mode. */
  hasProcessTweaks(game: { id: string }): boolean {
    return this.config(game.id).tweaks.some((t) => PROCESS_TWEAKS.includes(t))
  }

  // conductor: begin
  autoInfo(game: { id: string }): { auto: boolean; tweaks: number; tuned: boolean } {
    const c = this.config(game.id)
    return { auto: c.auto, tweaks: c.tweaks.length, tuned: false }
  }

  appliedFor(game: { id: string }): boolean {
    return this.session?.gameId === game.id
  }
  // conductor: end

  setGateSkip(gameId: string, on: boolean): void {
    if (on) this.gateSkip.add(gameId)
    else this.gateSkip.delete(gameId)
  }
  // acgate: end

  // ---- environment and plan ---------------------------------------------------------------------------

  private async readPower(scheme: string | null, key: PowerSettingKey): Promise<PowerRead> {
    if (scheme === null) return { unavailable: t('tune.svc.noActivePlan') }
    try {
      return { ac: await this.d.ops.getPowerAc(scheme, key) }
    } catch (err) {
      return { unavailable: msg(err) }
    }
  }

  private async readReg(target: RegistryTargetId, valueName: string | null): Promise<RegRead | { error: string }> {
    try {
      return await this.d.ops.readRegistry(target, valueName)
    } catch (err) {
      return { error: msg(err) }
    }
  }

  private async gatherEnv(game: GameRef, config: GameAdvancedConfig): Promise<{ env: PlanEnv; procs: ProcRow[] }> {
    const [procs, scheme, hybrid] = await Promise.all([this.d.reader.processes(), this.d.reader.activeScheme(), this.d.reader.topology()])
    const power: PlanEnv['power'] = {}
    const wanted = new Set(config.tweaks)
    if (wanted.has('power.minProcessor')) power.minProcessorState = await this.readPower(scheme, 'minProcessorState')
    if (wanted.has('power.usbSuspendOff')) power.usbSelectiveSuspend = await this.readPower(scheme, 'usbSelectiveSuspend')
    if (wanted.has('power.pcieLinkOff')) power.pcieLinkState = await this.readPower(scheme, 'pcieLinkState')
    const registry: PlanEnv['registry'] = {}
    if (wanted.has('capture.gameDvrOff')) {
      registry.gameDvrEnabled = await this.readReg('gameDvrEnabled', null)
      registry.appCaptureEnabled = await this.readReg('appCaptureEnabled', null)
    }
    if (wanted.has('capture.gameModeOn')) registry.autoGameMode = await this.readReg('autoGameMode', null)
    let layer: PlanEnv['layer'] = null
    if (wanted.has('game.fullscreenOptOff')) {
      const saved = config.exePath !== null && exeBelongsToGame(config.exePath, game.exe) ? config.exePath : null
      const p = playingExePath(procs, game.exe, this.d.ownPids, this.d.gameChildren?.(game.id) ?? []) ?? saved
      if (p) {
        const r = await this.readReg('compatLayer', p)
        layer = 'error' in r ? r : { value: r.present && typeof r.data === 'string' ? r.data : null }
      }
    }
    return { env: { procs, ownPids: this.d.ownPids, activeScheme: scheme, power, registry, layer, hybrid, children: this.d.gameChildren?.(game.id) ?? [] }, procs }
  }

  private game(gameId: string): GameRef {
    const g = this.d.games().find((x) => x.id === gameId)
    if (!g) throw new Error(`game "${gameId}" does not exist`)
    return g
  }

  /** `tweaks` (tune: Auto-tune) replaces the switched-on list for this one plan; the saved choices are not touched. */
  async preview(gameId: string, tweaks?: readonly TweakId[]): Promise<AdvancedPlan> {
    const game = this.game(gameId)
    const config: GameAdvancedConfig = tweaks ? { ...this.config(gameId), tweaks: [...new Set(tweaks)] } : this.config(gameId)
    const { env } = await this.gatherEnv(game, config)
    const plan = buildAdvancedPlan(game, config, env)
    // A program that already refused a change this run is protected: say so up front and skip it.
    plan.steps = plan.steps.filter((s) => {
      // acgate: begin (the anti-cheat gate left process changes out for this run: the same skipped list)
      if (isProcessStep(s.spec) && this.gateSkip.has(gameId)) {
        plan.skipped.push({ tweak: s.tweak, reason: gateSkipNote() })
        return false
      }
      // acgate: end
      if (!isProcessStep(s.spec) || !this.denied.has(s.spec.name.toLowerCase())) return true
      plan.skipped.push({ tweak: s.tweak, reason: accessDeniedNote(s.spec) })
      return false
    })
    if (config.tweaks.some((id) => tweakDef(id).needsHelper) && !this.d.helperConnected()) {
      plan.warnings.push(t('tune.svc.helperMissing'))
    }
    return plan
  }

  // ---- apply / restore ----------------------------------------------------------------------------------

  private persist = (s: AdvancedSession): void => {
    this.session = s
    writeJsonFile(this.sessionFile, s)
  }

  private activeNonPersistent(): boolean {
    return this.session?.items.some((i) => !i.persistent) ?? false
  }

  async apply(gameId: string, tweaks?: readonly TweakId[]): Promise<void> {
    if (this.busy) throw new Error(t('tune.svc.busy'))
    this.busy = true
    try {
      const game = this.game(gameId)
      const repaired = await this.repairForeignExeItems()
      if (repaired.notes.length + repaired.problems.length > 0) {
        this.last = { at: this.now().toISOString(), gameName: game.name, errors: repaired.problems, notes: repaired.notes }
      }
      if (this.activeNonPersistent()) {
        throw new Error(this.session?.gameName ? t('tune.svc.alreadyOn', { game: this.session.gameName }) : t('tune.svc.alreadyOnUnknown'))
      }
      const running = this.d.runningPids(gameId)
      if (running.length === 0) throw new Error(t('tune.svc.notRunning', { exe: game.exe }))
      const plan = await this.preview(gameId, tweaks)
      if (plan.steps.length === 0) {
        throw new Error(t('tune.svc.nothingToDo', { game: game.name, reasons: [...plan.skipped.map((s) => s.reason), ...plan.warnings].join(' ') || t('tune.svc.noTweakOn') }))
      }
      // Remember where the exe lives (needed for the fullscreen flag).
      const procs = await this.d.reader.processes()
      const exePath = procs.find((r) => r.name.toLowerCase() === game.exe.toLowerCase() && r.path !== null)?.path ?? null
      if (exePath && exeBelongsToGame(exePath, game.exe) && exePath !== this.config(gameId).exePath) {
        this.configStore.update((f) => ({ ...f, games: { ...f.games, [gameId]: { ...(f.games[gameId] ?? defaultGameConfig()), exePath } } }))
      }
      const session = await applyAdvanced(plan, this.d.ops, this.persist, () => this.now(), this.session, (name) => this.denied.add(name.toLowerCase()), this.d.recorder)
      this.persist(session)
      if (repaired.notes.length + repaired.problems.length === 0) this.last = null
      this.d.changed()
      if (session.errors.length > 0 && session.items.length === 0) {
        throw new Error(t('tune.svc.noneApplied', { errors: session.errors.join('; ') }))
      }
    } finally {
      this.busy = false
    }
  }

  // restore: begin (restore points: one step at a time, through the same restore function)
  private liveSession(): AdvancedSession | null {
    return this.session ?? readJsonFile(this.sessionFile, advancedSessionSchema)
  }

  private findItem(seq: number, spec: StepSpec): AppliedItem | undefined {
    return this.liveSession()?.items.find((i) => i.seq === seq && JSON.stringify(i.spec) === JSON.stringify(spec))
  }

  /** Is this step still on the restore record? */
  hasItem(seq: number, spec: StepSpec): boolean {
    return this.findItem(seq, spec) !== undefined
  }

  /** The value now for a step, worded like the journal's before / after. */
  currentFor(spec: StepSpec): Promise<string> {
    return journalCurrent(spec, this.d.ops)
  }

  /** Put ONE recorded step back and take it off the record. Raises with the reason when it cannot. */
  async undoItem(seq: number, spec: StepSpec): Promise<void> {
    if (this.busy) throw new Error(t('tune.svc.busy'))
    this.busy = true
    try {
      const session = this.liveSession()
      const item = session?.items.find((i) => i.seq === seq && JSON.stringify(i.spec) === JSON.stringify(spec))
      if (!session || !item) throw new Error(t('tune.svc.stepGone'))
      const r = await revertItem(item, this.d.ops, this.d.recorder)
      if (!r.done) throw new Error(r.error ?? t('tune.svc.stepNotPutBack'))
      const remaining = session.items.filter((i) => i !== item)
      if (remaining.length === 0) {
        removeFile(this.sessionFile)
        this.session = null
      } else this.persist({ ...session, items: remaining })
      this.d.changed()
    } finally {
      this.busy = false
    }
  }
  // restore: end

  /** Restores everything this feature changed, "stays until undone" entries included. */
  async restoreNow(): Promise<RestoreResult> {
    return this.restore(true)
  }

  // quick: begin (the Quick test switches the boost off and on while the game keeps running)
  /**
   * Puts back what a game exit puts back (the "stays until undone" steps stay), while the game keeps
   * running, so the same game can be boosted again with `apply`. Nothing happens when the record
   * belongs to another game. Raises while another apply / undo step is running.
   */
  async restoreRunning(gameId: string): Promise<RestoreResult> {
    if (this.busy) throw new Error(t('tune.svc.busy'))
    if (this.session?.gameId !== gameId) return { errors: [], notes: [] }
    this.busy = true
    try {
      return await this.restore(false)
    } finally {
      this.busy = false
    }
  }

  /** True while this game's boost is applied (its steps that are undone at game exit). */
  boostOn(gameId: string): boolean {
    return this.boostOnFor(gameId)
  }

  /** True while an A/B compare run is being recorded (manual or a Quick test part). */
  compareActive(): boolean {
    return this.recorder.active
  }
  // quick: end

  private async restore(includePersistent: boolean): Promise<RestoreResult> {
    const session = this.session ?? readJsonFile(this.sessionFile, advancedSessionSchema)
    if (!session || session.items.length === 0) {
      if (session) removeFile(this.sessionFile)
      this.session = null
      return { errors: [], notes: [t('tune.svc.notOn')] }
    }
    const r = await restoreAdvanced(session, this.d.ops, { includePersistent }, this.d.recorder)
    const remaining: AppliedItem[] = [...r.kept, ...r.failed].sort((a, b) => a.seq - b.seq)
    if (remaining.length === 0) {
      removeFile(this.sessionFile)
      this.session = null
    } else {
      this.persist({ ...session, items: remaining, errors: r.errors })
    }
    this.last = { at: this.now().toISOString(), gameName: session.gameName, errors: r.errors, notes: r.notes }
    this.d.changed()
    return { errors: r.errors, notes: r.notes }
  }

  /**
   * A stored "disable fullscreen optimizations" flag must belong to the game of its record. One
   * that targets another program's exe (a stale or wrong path was used by an older version) is
   * put back to what it was (the old value, or absent) and reported once.
   */
  private async repairForeignExeItems(): Promise<{ notes: string[]; problems: string[] }> {
    const notes: string[] = []
    const problems: string[] = []
    const session = this.session
    if (!session) return { notes, problems }
    const game = this.d.games().find((g) => g.id === session.gameId)
    if (!game) return { notes, problems }
    for (const item of [...session.items]) {
      const spec = item.spec
      if (spec.kind !== 'registry' || spec.target !== 'compatLayer' || spec.valueName === null) continue
      if (exeBelongsToGame(spec.valueName, game.exe)) continue
      const r = await revertItem(item, this.d.ops, this.d.recorder)
      if (r.done) {
        session.items.splice(session.items.indexOf(item), 1)
        notes.push(t('tune.svc.fsoForeign', { path: spec.valueName, game: game.name, exe: game.exe }))
      } else if (r.error) problems.push(r.error)
    }
    if (notes.length > 0 || problems.length > 0) {
      if (session.items.length === 0) {
        removeFile(this.sessionFile)
        this.session = null
      } else this.persist(session)
    }
    return { notes, problems }
  }

  /** Startup: put back what a crash left, once; a step that still fails is reported and dropped. */
  async recoverOnStartup(notes: string[], problems: string[]): Promise<void> {
    const left = readJsonFile(this.sessionFile, advancedSessionSchema)
    if (!left) return
    this.session = left
    const repaired = await this.repairForeignExeItems()
    notes.push(...repaired.notes)
    problems.push(...repaired.problems)
    if (!this.session) return
    const r = await this.restore(false)
    const hadNonPersistent = left.items.some((i) => !i.persistent)
    if (hadNonPersistent) notes.push(t('tune.svc.recovered', { game: left.gameName }))
    problems.push(...r.errors)
    if (r.errors.length > 0 && this.session) {
      // One retry per start: what failed again is dropped from the record, with the error kept in the notes.
      const stay = (this.session as AdvancedSession).items.filter((i) => i.persistent)
      if (stay.length > 0) this.persist({ ...(this.session as AdvancedSession), items: stay, errors: [] })
      else {
        removeFile(this.sessionFile)
        this.session = null
      }
    }
  }

  async gameStarted(game: GameRef): Promise<void> {
    const c = this.config(game.id)
    if (!c.auto || c.tweaks.length === 0 || this.activeNonPersistent()) return
    // acgate: when the gate left every step out, there is nothing to apply and that is not an error
    if (this.gateSkip.has(game.id) && (await this.preview(game.id)).steps.length === 0) return
    await this.apply(game.id)
  }

  /** Returns the steps that could not be put back. */
  async gameExited(game: GameRef): Promise<string[]> {
    if (this.session?.gameId !== game.id) return []
    if (this.recorder.active && this.recorder.config?.gameId === game.id) this.finishRecording(this.recorder.stop())
    return (await this.restore(false)).errors
  }

  async shutdown(): Promise<string[]> {
    if (!this.session) return []
    return (await this.restore(false)).errors
  }

  // ---- what the page sees ---------------------------------------------------------------------------------

  /** A timer value in ms ("15.625" / "15,625"). */
  private static ms(hundredNs: number): string {
    return numbers().number(hundredNs / 10000, { maximumFractionDigits: 4, useGrouping: false })
  }

  private fmt(spec: StepSpec, v: AppliedItem['before'] | null): string {
    if (!v) return '?'
    switch (v.kind) {
      case 'throttle':
        return (v.controlMask & 1) === 0 ? t('tune.val.systemDecides') : (v.stateMask & 1) === 1 ? t('tune.val.ecoOn') : t('tune.val.ecoOff')
      case 'priority':
        return t(`tune.priority.${v.level}`)
      case 'cpuSet':
        return v.ids.length === 0 ? t('tune.val.anyCore') : t('tune.val.cores', { cores: String(v.ids.length) })
      case 'power':
        return spec.kind === 'power' ? powerValueText(spec.setting, v.ac) : String(v.ac)
      case 'registry':
        return v.present ? String(v.data) : t('tune.val.notSet')
      case 'timer':
        return t('tune.val.ms', { ms: AdvancedBoostService.ms(v.currentHundredNs) })
      case 'trim':
        return t('tune.val.na')
    }
  }

  private afterText(spec: StepSpec): string {
    switch (spec.kind) {
      case 'throttle':
        return spec.mode === 'on' ? t('tune.val.ecoOn') : t('tune.val.ecoOff')
      case 'priority':
        return t(`tune.priority.${spec.to}`)
      case 'cpuSet':
        return t('tune.val.pCores', { cores: String(spec.ids.length) })
      case 'power':
        return powerValueText(spec.setting, spec.value)
      case 'registry':
        return String(spec.data)
      case 'timer':
        return t('tune.val.msRequested', { ms: AdvancedBoostService.ms(spec.hundredNs) })
      case 'trim':
        return t('tune.val.trimmed')
    }
  }

  private async currentValue(tweak: TweakId, scheme: string | null, hybrid: HybridInfo, config: GameAdvancedConfig, gameExe: string): Promise<{ current: string | null; unavailable: string | null }> {
    const power = async (key: PowerSettingKey): Promise<{ current: string | null; unavailable: string | null }> => {
      const r = await this.readPower(scheme, key)
      return 'ac' in r ? { current: powerValueText(key, r.ac), unavailable: null } : { current: null, unavailable: r.unavailable }
    }
    const reg = async (target: RegistryTargetId, whenAbsent: string): Promise<{ current: string | null; unavailable: string | null }> => {
      const r = await this.readReg(target, null)
      if ('error' in r) return { current: null, unavailable: r.error }
      return { current: r.present ? String(r.data) : whenAbsent, unavailable: null }
    }
    switch (tweak) {
      case 'power.minProcessor':
        return power('minProcessorState')
      case 'power.usbSuspendOff':
        return power('usbSelectiveSuspend')
      case 'power.pcieLinkOff':
        return power('pcieLinkState')
      case 'capture.gameDvrOff':
        return reg('gameDvrEnabled', t('tune.val.notSet'))
      case 'capture.gameModeOn':
        return reg('autoGameMode', t('tune.val.notSetDefaultOn'))
      case 'game.cpuSetPCores':
        return hybrid.reliable && hybrid.hybrid
          ? { current: hybrid.note, unavailable: null }
          : { current: null, unavailable: hybrid.reliable ? t('tune.val.oneCoreType') : hybrid.note }
      case 'game.fullscreenOptOff': {
        if (!config.exePath) return { current: null, unavailable: null }
        if (!exeBelongsToGame(config.exePath, gameExe)) return { current: null, unavailable: t('tune.val.fsoForeign', { exe: gameExe }) }
        const r = await this.readReg('compatLayer', config.exePath)
        if ('error' in r) return { current: null, unavailable: r.error }
        return { current: r.present ? String(r.data) : t('tune.val.noFlags'), unavailable: null }
      }
      case 'timer.resolution':
        try {
          return { current: t('tune.val.msNow', { ms: AdvancedBoostService.ms(this.d.ops.queryTimer()) }), unavailable: null }
        } catch (err) {
          return { current: null, unavailable: msg(err) }
        }
      default:
        return { current: null, unavailable: null }
    }
  }

  async snapshot(gameId: string): Promise<Boost2Snapshot> {
    const game = this.game(gameId)
    const config = this.config(gameId)
    const [scheme, hybrid, procs] = await Promise.all([
      this.d.reader.activeScheme().catch(() => null),
      this.d.reader.topology(),
      this.d.reader.processes().catch(() => [] as ProcRow[])
    ])
    const info: InfoRow[] = await this.d.reader.info(hybrid).catch((err: unknown) => [
      { id: 'windowsBuild' as const, title: t('tune.info.windowsInfo'), value: t('tune.info.couldNotRead', { error: msg(err) }), state: 'unknown' as const, advice: '' }
    ])
    const rows: TweakRowView[] = []
    for (const tw of TWEAKS) {
      const cur = await this.currentValue(tw.id, scheme, hybrid, config, game.exe)
      const items = (this.session?.items ?? []).filter((i) => i.tweak === tw.id)
      const first = items[0]
      rows.push({
        tweak: tw.id,
        enabled: config.tweaks.includes(tw.id),
        current: cur.current,
        applied: first
          ? {
              before: items.length > 1 ? t('tune.val.items', { items: String(items.length) }) : this.fmt(first.spec, first.before),
              after: items.length > 1 ? t('tune.val.itemsChanged', { items: String(items.length) }) : this.afterText(first.spec),
              persistent: first.persistent
            }
          : null,
        unavailable: cur.unavailable
      })
    }
    const allowed = new Set(BACKGROUND_ALLOW_LIST)
    const running = [...new Set(procs.map((p) => p.name.toLowerCase()).filter((n) => allowed.has(n)))].sort()
    const s = this.session
    return {
      gameId,
      config,
      matchedPreset: matchingPreset(config.tweaks),
      rows,
      session:
        s && s.items.length > 0
          ? {
              active: s.items.some((i) => !i.persistent),
              persistentOnly: s.items.every((i) => i.persistent),
              gameName: s.gameName,
              startedAt: s.startedAt,
              itemCount: s.items.length,
              errors: s.errors,
              notes: s.notes ?? []
            }
          : null,
      last: this.last,
      info,
      helperConnected: this.d.helperConnected(),
      gameRunning: this.d.runningPids(game.id).length > 0,
      backgroundRunning: running,
      loadError: this.configStore.loadError ?? this.compareStore.loadError
    }
  }

  // ---- compare ------------------------------------------------------------------------------------------------

  private boostOnFor(gameId: string): boolean {
    return this.session?.gameId === gameId && this.activeNonPersistent()
  }

  startCompare(gameId: string, seconds: number): void {
    const game = this.game(gameId)
    if (this.compareStore.loadError) throw new Error(this.compareStore.loadError)
    if (this.d.runningPids(gameId).length === 0) throw new Error(t('tune.svc.compareNotRunning', { exe: game.exe }))
    const on = this.boostOnFor(gameId)
    this.recordingProblem = null
    this.recorder.start({
      runId: this.newId(),
      gameId,
      gameName: game.name,
      seconds,
      boostOn: on,
      applied: on ? [...new Set((this.session as AdvancedSession).items.filter((i) => !i.persistent).map((i) => i.tweak))] : []
    })
    this.d.changed()
  }

  stopCompare(): void {
    this.finishRecording(this.recorder.stop())
    if (!this.recordingProblem && this.recorder.active === false) this.recordingProblem = null
    this.d.changed()
  }

  /** Called once per metrics tick (about every second while the stats overlay is on). */
  onMetrics(m: MetricsLike): void {
    const cfg = this.recorder.config
    if (!cfg) return
    const running = this.d.runningPids(cfg.gameId).length > 0
    const empty: Reading = { fpsAvg: null, fps1Low: null, fps01Low: null, cpuLoad: null, gpuLoad: null }
    const r = this.recorder.push(running ? readingFromMetrics(m) : empty, this.boostOnFor(cfg.gameId))
    if (r.state === 'finished') this.finishRecording(r.run)
    else if (r.state === 'discarded') {
      this.recordingProblem = r.reason
      this.d.changed()
    }
  }

  private finishRecording(run: ReturnType<CompareRecorder['stop']>): void {
    if (!run) return
    this.compareStore.update((f) => ({ ...f, runs: [...f.runs, run].slice(-200) }))
    this.d.changed()
  }

  compareSnapshot(gameId: string): CompareSnapshot {
    const cfg = this.recorder.config
    // Nothing pushes readings when the overlay is off; end the run by the clock then.
    if (cfg && this.recorder.elapsedSeconds >= cfg.seconds + 3) this.finishRecording(this.recorder.stop())
    const active = this.recorder.config
    const elapsed = this.recorder.elapsedSeconds
    let problem = this.recordingProblem
    if (active && !problem) {
      if (this.d.runningPids(active.gameId).length === 0) problem = t('tune.svc.gameNotRunning', { game: active.gameName })
      else if (elapsed >= 5 && this.recorder.count === 0) problem = t('tune.svc.noReadings')
      else if (elapsed >= 10 && this.recorder.fpsCount === 0) problem = t('tune.svc.noFps')
    }
    const recording: RecordingState = {
      recording: active !== null,
      gameId: active?.gameId ?? null,
      gameName: active?.gameName ?? null,
      targetSeconds: active?.seconds ?? 0,
      elapsedSeconds: active ? elapsed : 0,
      readings: active ? this.recorder.count : 0,
      fpsReadings: active ? this.recorder.fpsCount : 0,
      boostOn: active?.boostOn ?? false,
      problem
    }
    const runs = this.compareStore.get().runs.filter((r) => r.gameId === gameId)
    return { gameId, runs, result: compareRuns(gameId, runs), recording, loadError: this.compareStore.loadError }
  }

  deleteRun(runId: string): void {
    this.compareStore.update((f) => ({ ...f, runs: f.runs.filter((r) => r.id !== runId) }))
    this.d.changed()
  }

  clearRuns(gameId: string): void {
    this.compareStore.update((f) => ({ ...f, runs: f.runs.filter((r) => r.gameId !== gameId) }))
    this.d.changed()
  }

  /** For the Doctor and the dashboard (pure summary of the restore record). */
  currentSession(): AdvancedSession | null {
    return this.session
  }
}

export { REGISTRY_TARGETS }
export type { PresetId }
