/**
 * Auto-tune as the app sees it: the per-game switch, the trial of one tweak per play session, the
 * measurement, the keep / drop decision and the plain-English log, all in `autotune.json`.
 *
 * Everything that changes the PC goes through the advanced boost service (snapshot first, put back
 * when the game exits, put back at the next start after a crash): this class never calls a system
 * operation itself. It also never applies anything while the game is not running.
 */
import path from 'node:path'
import { TWEAKS, tweakDef, type AdvancedPlan, type AdvancedSession, type ConfigPatch, type GameAdvancedConfig, type TweakId } from '../../shared/boost2'
import {
  AUTOTUNE_FILE,
  AUTOTUNE_VERSION,
  FAST_TWEAKS,
  FAST_UNIT_ID,
  MAX_GAMES,
  MAX_LOG_ENTRIES,
  MIN_SESSION_BLOCKS,
  autotuneFileSchema,
  defaultTuneGame,
  effectLabel,
  emptyUnit,
  hashString,
  trialUnits,
  unitTitle,
  type AutotuneFile,
  type TrialUnit,
  type TuneCurrentTrial,
  type TuneGame,
  type TuneGamePatch,
  type TuneOverride,
  type TuneRow,
  type TuneSnapshot,
  type UnitId,
  type UnitState
} from '../../shared/autotune'
import type { AdvancedHooks } from '../controller'
import { VersionedStore, type VersionedFileSpec } from '../versioned-store'
import { readingFromMetrics, type GameRef, type MetricsLike } from './service'
import { SteadyBlocks, decide, isOnSession, sessionStat } from './tune-logic'
import { fmt, t } from '../i18n'

/** What a thrown-away part of a session was, in words. */
function rejectText(kind: string, n: number): string {
  const count = String(n)
  if (kind === 'warmup') return t('tune.reject.warmup', { n: count })
  if (kind === 'idle') return t('tune.reject.idle', { n: count })
  if (kind === 'stall') return t('tune.reject.stall', { n: count })
  if (kind === 'capped') return t('tune.reject.capped', { n: count })
  return t('tune.reject.gap', { n: count })
}

export const AUTOTUNE_SPEC: VersionedFileSpec<AutotuneFile> = {
  label: AUTOTUNE_FILE,
  version: AUTOTUNE_VERSION,
  schema: autotuneFileSchema,
  /** `migrations[n]` turns a version n file into version n + 1. There is only version 1 so far. */
  migrations: {},
  createDefault: () => ({ version: AUTOTUNE_VERSION, paused: false, games: {} })
}

/** The part of the advanced boost service that Auto-tune uses. */
export interface TuneAdvanced {
  preview(gameId: string, tweaks?: readonly TweakId[]): Promise<AdvancedPlan>
  apply(gameId: string, tweaks?: readonly TweakId[]): Promise<void>
  config(gameId: string): GameAdvancedConfig
  setConfig(gameId: string, patch: ConfigPatch): GameAdvancedConfig
  currentSession(): AdvancedSession | null
}

export interface TuneDeps {
  dataDir: string
  advanced: TuneAdvanced
  games: () => GameRef[]
  runningPids: (gameId: string) => number[]
  helperConnected: () => boolean
  /** The overlay is on, which is where the FPS readings come from. */
  overlayOn: () => boolean
  changed: () => void
  /** Where a failure of the bookkeeping at game exit is reported (the boost is restored regardless). */
  reportError?: (message: string) => void
  now?: () => Date
}

interface ActiveTune {
  gameId: string
  gameName: string
  unit: UnitId | null
  arm: 'on' | 'off' | null
  applied: TweakId[]
  startedAtMs: number
  builder: SteadyBlocks
  signature: string
  tainted: string | null
  note: string | null
}

const msg = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export class AutoTuneService {
  private readonly store: VersionedStore<AutotuneFile>
  private active: ActiveTune | null = null

  constructor(private readonly d: TuneDeps) {
    this.store = VersionedStore.open(path.join(d.dataDir, AUTOTUNE_FILE), AUTOTUNE_SPEC)
  }

  private now(): Date {
    return (this.d.now ?? (() => new Date()))()
  }
  private iso(): string {
    return this.now().toISOString()
  }
  get loadError(): string | null {
    return this.store.loadError
  }
  resetConfigFile(): string {
    return this.store.resetBroken()
  }

  // ---- state helpers ------------------------------------------------------------------------------

  private game(gameId: string): GameRef {
    const g = this.d.games().find((x) => x.id === gameId)
    if (!g) throw new Error(`game "${gameId}" does not exist`)
    return g
  }

  private tuneGame(gameId: string): TuneGame {
    return this.store.get().games[gameId] ?? defaultTuneGame(gameId)
  }

  private edit(gameId: string, change: (g: TuneGame) => void): TuneGame {
    const next = this.store.update((f) => {
      const g = structuredClone(f.games[gameId] ?? defaultTuneGame(gameId))
      change(g)
      g.log = g.log.slice(-MAX_LOG_ENTRIES)
      let games: AutotuneFile['games'] = { ...f.games, [gameId]: g }
      if (Object.keys(games).length > MAX_GAMES) {
        // Over the bound: forget entries of games that were removed from the library and are not being tuned.
        const known = new Set(this.d.games().map((x) => x.id))
        games = Object.fromEntries(Object.entries(games).filter(([id, t]) => id === gameId || known.has(id) || t.enabled))
      }
      return { ...f, games }
    })
    return next.games[gameId] as TuneGame
  }

  private logLine(g: TuneGame, text: string): void {
    g.log.push({ at: this.iso(), text })
  }

  private static unitDef(id: string): TrialUnit | null {
    if (id === FAST_UNIT_ID) return { id: FAST_UNIT_ID, title: unitTitle(FAST_UNIT_ID, t), tweaks: [...FAST_TWEAKS] }
    const def = TWEAKS.find((x) => x.id === id)
    return def ? { id: def.id, title: unitTitle(def.id, t), tweaks: [def.id] } : null
  }

  private static effective(u: UnitState | undefined): 'testing' | 'kept' | 'dropped' | 'inconclusive' {
    if (!u) return 'testing'
    if (u.override === 'keep') return 'kept'
    if (u.override === 'drop') return 'dropped'
    return u.status
  }

  /** The tweaks learned to help (and the ones the owner chose to keep). */
  private keptTweaks(g: TuneGame): TweakId[] {
    const out = new Set<TweakId>()
    for (const [id, u] of Object.entries(g.units)) {
      if (AutoTuneService.effective(u) !== 'kept') continue
      for (const t of AutoTuneService.unitDef(id)?.tweaks ?? []) out.add(t)
    }
    return TWEAKS.map((t) => t.id).filter((t) => out.has(t))
  }

  /** The units still to be tested, in catalog order (a tweak already inside a kept bundle is not tested again). */
  private candidates(g: TuneGame): TrialUnit[] {
    const kept = new Set(this.keptTweaks(g))
    return trialUnits(g.mode)
      .filter((u) => AutoTuneService.effective(g.units[u.id]) === 'testing' && !u.tweaks.every((id) => kept.has(id)))
      .map((u) => ({ ...u, title: unitTitle(u.id, t) }))
  }

  // ---- settings ----------------------------------------------------------------------------------------

  setGame(gameId: string, patch: TuneGamePatch): TuneSnapshot {
    const game = this.game(gameId)
    this.edit(gameId, (g) => {
      if (patch.mode !== undefined && patch.mode !== g.mode) {
        g.mode = patch.mode
        this.logLine(g, patch.mode === 'fast' ? t('tune.log.modeFast') : t('tune.log.modeSingle'))
      }
      if (patch.minBlocks !== undefined) g.minBlocks = patch.minBlocks
      if (patch.maxSessionsPerArm !== undefined) g.maxSessionsPerArm = patch.maxSessionsPerArm
      if (patch.enabled !== undefined && patch.enabled !== g.enabled) {
        g.enabled = patch.enabled
        this.logLine(
          g,
          patch.enabled
            ? t('tune.log.enabled', { game: game.name })
            : t('tune.log.disabled', { game: game.name })
        )
        if (!patch.enabled && this.active?.gameId === gameId) this.active.arm = null
      }
    })
    this.d.changed()
    return this.snapshot(gameId)
  }

  setPaused(paused: boolean): void {
    this.store.update((f) => ({ ...f, paused }))
    if (paused && this.active) this.active.arm = null
    this.d.changed()
  }

  reset(gameId: string): TuneSnapshot {
    const game = this.game(gameId)
    this.edit(gameId, (g) => {
      g.resets += 1
      g.seed = hashString(`${gameId}#${g.resets}`)
      g.units = {}
      g.skipped = {}
      g.wasted = 0
      this.logLine(g, t('tune.log.reset', { game: game.name }))
    })
    if (this.active?.gameId === gameId) this.active.arm = null
    this.d.changed()
    return this.snapshot(gameId)
  }

  /** "keep" or "drop" is the owner's decision and wins over the learned one; "auto" gives it back to the data. */
  override(gameId: string, unitId: string, mode: TuneOverride): TuneSnapshot {
    const unit = AutoTuneService.unitDef(unitId)
    if (!unit) throw new Error(t('tune.svc.tune.notTestable', { unit: unitId }))
    this.edit(gameId, (g) => {
      const u = g.units[unitId] ?? emptyUnit()
      u.override = mode === 'auto' ? null : mode
      g.units[unitId] = u
      this.logLine(g, mode === 'auto' ? t('tune.log.overrideAuto', { unit: unit.title }) : mode === 'keep' ? t('tune.log.overrideKeep', { unit: unit.title }) : t('tune.log.overrideDrop', { unit: unit.title }))
    })
    this.d.changed()
    return this.snapshot(gameId)
  }

  /** Saves the learned set as this game's advanced boost choices and applies it now when the game runs. */
  async applyLearned(gameId: string): Promise<TuneSnapshot> {
    const game = this.game(gameId)
    const g = this.tuneGame(gameId)
    const kept = this.keptTweaks(g)
    if (kept.length === 0) throw new Error(t('tune.svc.tune.nothingKept'))
    if (this.active?.gameId === gameId && this.active.arm !== null) {
      throw new Error(t('tune.svc.tune.trialRunning'))
    }
    this.d.advanced.setConfig(gameId, { tweaks: kept })
    const running = this.d.runningPids(gameId).length > 0
    let applied = false
    let inPlace = false
    if (running && !this.d.advanced.currentSession()?.items.some((i) => !i.persistent)) {
      const plan = await this.d.advanced.preview(gameId, kept)
      if (plan.steps.length > 0) {
        await this.d.advanced.apply(gameId, kept)
        applied = true
      } else inPlace = true
    }
    const keptNames = kept.map((k) => t(`tune.tweak.${k}.title`)).join(', ')
    this.edit(gameId, (tg) =>
      this.logLine(
        tg,
        applied
          ? t('tune.log.appliedNow', { game: game.name, tweaks: keptNames })
          : inPlace
            ? t('tune.log.inPlace', { game: game.name })
            : t('tune.log.saved', { game: game.name, tweaks: keptNames })
      )
    )
    this.d.changed()
    return this.snapshot(gameId)
  }

  // ---- game start / exit ------------------------------------------------------------------------------------

  /**
   * Called instead of the advanced boost's own start for a game. Games that are not tuned (or while
   * paused, or without an FPS source) take the ordinary path, `fallback`.
   */
  async gameStarted(game: GameRef, fallback: () => Promise<void>): Promise<void> {
    const st = this.store.get().games[game.id]
    if (!st?.enabled) return fallback()
    if (this.store.loadError) {
      await fallback()
      throw new Error(t('tune.svc.tune.notRunning', { game: game.name, error: this.store.loadError }))
    }
    if (this.active && this.active.gameId !== game.id) this.active = null
    const g = this.tuneGame(game.id)
    const kept = this.keptTweaks(g)
    const paused = this.store.get().paused
    const fpsOk = this.d.overlayOn()
    let note: string | null = paused ? t('tune.note.paused') : !fpsOk ? t('tune.note.noFps') : null

    // Which of the remaining tweaks can be tested at all right now (one read-only plan for all of them).
    let trial: TrialUnit | null = null
    if (!paused && fpsOk) {
      const cands = this.candidates(g)
      const union = [...new Set([...kept, ...cands.flatMap((u) => u.tweaks)])]
      let plan: AdvancedPlan | null = null
      if (union.length > 0) plan = await this.d.advanced.preview(game.id, union)
      const skipped: Record<string, string> = {}
      const reasonFor = (tw: TweakId): string | undefined => plan?.skipped.find((s) => s.tweak === tw)?.reason
      for (const u of cands) {
        const why = u.tweaks.map(reasonFor).filter((r): r is string => r !== undefined)
        if (u.tweaks.length > 0 && why.length === u.tweaks.length) skipped[u.id] = why[0] as string
      }
      this.edit(game.id, (t) => {
        t.skipped = skipped
      })
      const helper = this.d.helperConnected()
      trial = cands.find((u) => skipped[u.id] === undefined && (helper || !u.tweaks.some((t) => tweakDef(t).needsHelper))) ?? null
      if (!trial && cands.length > 0 && note === null) note = t('tune.note.noneTestable')
    }

    let arm: 'on' | 'off' | null = null
    if (trial) {
      const u = g.units[trial.id] ?? emptyUnit()
      const n = u.on.sessions.length + u.off.sessions.length
      let on = isOnSession(g.seed, trial.id, n)
      if (on && u.on.sessions.length >= g.maxSessionsPerArm) on = false
      if (!on && u.off.sessions.length >= g.maxSessionsPerArm) on = true
      arm = on ? 'on' : 'off'
    }
    let tweaks = [...new Set([...kept, ...(arm === 'on' && trial ? trial.tweaks : [])])]
    const startedAtMs = this.now().getTime()
    const active: ActiveTune = {
      gameId: game.id,
      gameName: game.name,
      unit: trial?.id ?? null,
      arm,
      applied: [],
      startedAtMs,
      builder: new SteadyBlocks(startedAtMs),
      signature: '',
      tainted: null,
      note
    }
    this.active = active
    // One read-only plan first: a tweak whose value is already what it would be set to is not a change,
    // so an "on" session for it would measure nothing; and nothing to change is not an error.
    let plan: AdvancedPlan | null = tweaks.length > 0 ? await this.d.advanced.preview(game.id, tweaks) : null
    if (arm === 'on' && trial && plan) {
      const steps = new Set(plan.steps.map((st) => st.tweak))
      if (!trial.tweaks.some((t) => steps.has(t))) {
        const why = plan.skipped.find((sk) => trial.tweaks.includes(sk.tweak))?.reason ?? t('tune.note.nothingForIt')
        const unitId = trial.id
        this.edit(game.id, (t) => {
          t.skipped = { ...t.skipped, [unitId]: why }
        })
        arm = null
        active.arm = null
        active.note = t('tune.note.nothingNow', { unit: trial.title, why })
        tweaks = [...kept]
        plan = tweaks.length > 0 ? await this.d.advanced.preview(game.id, tweaks) : null
      }
    }
    if (!plan || plan.steps.length === 0) {
      if (plan) {
        const nothing = t('tune.note.nothingToChange', { reasons: plan.skipped.map((sk) => sk.reason).join(' ') || t('tune.note.allInPlace') })
        active.note = active.note === null ? nothing : `${active.note} ${nothing}`
      }
      active.signature = this.signature()
      this.d.changed()
      return
    }
    active.applied = tweaks
    try {
      await this.d.advanced.apply(game.id, tweaks)
    } catch (err) {
      // A tweak that fails is not retried in this session; the session is not measured.
      active.arm = null
      active.note = t('tune.note.couldNotApply', { error: msg(err) })
      if (arm === 'on' && trial) this.recordFailure(game, trial, msg(err), false)
      this.d.changed()
      throw err
    }
    const done = new Set((this.d.advanced.currentSession()?.items ?? []).filter((i) => !i.persistent).map((i) => i.tweak))
    active.applied = tweaks.filter((t) => done.has(t))
    active.signature = this.signature()
    if (arm === 'on' && trial) {
      const missing = trial.tweaks.filter((t) => !done.has(t))
      if (missing.length === trial.tweaks.length || (trial.id !== FAST_UNIT_ID && missing.length > 0)) {
        active.arm = null
        const sess = this.d.advanced.currentSession()
        const errors = sess?.errors ?? []
        const notes = sess?.notes ?? []
        // Nothing failed but Windows refused on a protected program: that is the game's protection, not a glitch.
        const protectedByGame = errors.length === 0 && notes.length > 0
        const why = errors[0] ?? notes[0] ?? t('tune.note.skipped')
        active.note = t('tune.note.notApplied', { unit: trial.title })
        this.recordFailure(game, trial, why, protectedByGame)
      }
    }
    this.d.changed()
  }

  private recordFailure(game: GameRef, unit: TrialUnit, why: string, protectedByGame: boolean): void {
    this.edit(game.id, (g) => {
      const u = g.units[unit.id] ?? emptyUnit()
      u.failures += 1
      if (protectedByGame && u.status === 'testing') {
        u.status = 'dropped'
        u.reason = t('tune.fail.protected', { why })
        u.decidedAt = this.iso()
        this.logLine(g, t('tune.log.dropped', { unit: unit.title, reason: u.reason }))
      } else if (u.failures >= 2 && u.status === 'testing') {
        u.status = 'dropped'
        u.reason = t('tune.fail.twice', { failures: String(u.failures), why })
        u.decidedAt = this.iso()
        this.logLine(g, t('tune.log.dropped', { unit: unit.title, reason: u.reason }))
      } else {
        this.logLine(g, t('tune.log.retry', { unit: unit.title, why }))
      }
      g.units[unit.id] = u
    })
  }

  private signature(): string {
    const items = this.d.advanced.currentSession()?.items ?? []
    return [...new Set(items.filter((i) => !i.persistent).map((i) => i.tweak))].sort().join(',')
  }

  /** Once per metrics tick (about every second while the stats overlay is on). */
  onMetrics(m: MetricsLike): void {
    const a = this.active
    if (!a || a.arm === null || a.tainted !== null) return
    if (this.d.runningPids(a.gameId).length === 0) return
    if (this.signature() !== a.signature) {
      a.tainted = t('tune.note.tainted')
      return
    }
    a.builder.push(this.now().getTime(), readingFromMetrics(m), m.frametimesMs)
  }

  /** Called when a game exits, BEFORE the advanced boost is put back. Never throws into the restore. */
  gameExited(game: GameRef): void {
    const a = this.active
    if (!a || a.gameId !== game.id) return
    this.active = null
    if (a.arm === null || a.unit === null) return
    const unit = AutoTuneService.unitDef(a.unit)
    if (!unit) return
    const arm = a.arm
    this.edit(game.id, (g) => {
      const label = arm === 'on' ? t('tune.log.labelOn', { unit: unit.title }) : t('tune.log.labelOff', { unit: unit.title })
      const why = (r: Record<string, number>): string => {
        const parts = Object.entries(r)
          .filter(([, n]) => n > 0)
          .map(([k, n]) => rejectText(k, n))
        return parts.length > 0 ? ` ${t('tune.log.thrownAway', { parts: parts.join(', ') })}` : ''
      }
      if (a.tainted) {
        g.wasted += 1
        this.logLine(g, t('tune.log.tainted', { label, reason: a.tainted }))
        return
      }
      const res = a.builder.result()
      const stat = sessionStat(this.iso(), res.blocks, MIN_SESSION_BLOCKS)
      if (!stat) {
        g.wasted += 1
        this.logLine(g, `${t('tune.log.tooFew', { label, blocks: String(res.blocks.length), min: String(MIN_SESSION_BLOCKS) })}${why(res.rejected)}`)
        return
      }
      const u = g.units[unit.id] ?? emptyUnit()
      const side = arm === 'on' ? u.on : u.off
      side.sessions = [...side.sessions, stat].slice(-g.maxSessionsPerArm)
      g.units[unit.id] = u
      this.logLine(g, `${t('tune.log.counted', { label, blocks: String(stat.blocks), minutes: String(Math.round(stat.blocks / 6)) })}${why(res.rejected)}`)
      if (u.override !== null || u.status !== 'testing') return
      const dec = decide(u.on, u.off, { minBlocks: g.minBlocks, maxSessionsPerArm: g.maxSessionsPerArm })
      u.effect = dec.effect
      if (dec.state === 'continue') return
      u.decidedAt = this.iso()
      u.reason = dec.reason
      if (dec.state === 'keep') {
        u.status = 'kept'
        this.logLine(g, t('tune.log.kept', { unit: unit.title, effect: effectLabel(dec.effect, t, fmt()), reason: dec.reason }))
      } else if (dec.state === 'drop') {
        u.status = 'dropped'
        this.logLine(g, `${t('tune.log.droppedOff', { unit: unit.title, reason: dec.reason })}${dec.effect ? ` ${effectLabel(dec.effect, t, fmt())}.` : ''}`)
      } else {
        u.status = 'inconclusive'
        this.logLine(g, t('tune.log.inconclusive', { unit: unit.title, reason: dec.reason }))
      }
    })
    this.d.changed()
  }

  /** quick: true while a trial of this game is being measured (switching the boost now would spoil it). */
  trialRunning(gameId: string): boolean {
    const a = this.active
    return a !== null && a.gameId === gameId && a.arm !== null && a.tainted === null
  }

  /** The app is ending: the measurement of a half session is thrown away (the boost is restored by the service). */
  discard(): void {
    this.active = null
  }

  /** Wraps the controller's advanced hooks: Auto-tune decides what is applied at the start of a tuned game. */
  wrapHooks(base: AdvancedHooks, games: () => GameRef[]): AdvancedHooks {
    const ref = (g: { id: string; name: string; exe: string }): GameRef => games().find((x) => x.id === g.id) ?? { id: g.id, name: g.name, exe: g.exe }
    return {
      recoverOnStartup: (notes, problems) => base.recoverOnStartup(notes, problems),
      // The gate and run-sheet questions go to the advanced boost itself (they were dropped by this wrapper before).
      hasProcessTweaks: (g) => base.hasProcessTweaks?.(g) ?? false,
      setGateSkip: (id, on) => base.setGateSkip?.(id, on),
      appliedFor: (g) => base.appliedFor?.(g) ?? false,
      autoInfo: (g) => {
        const i = base.autoInfo?.(g) ?? { auto: false, tweaks: 0, tuned: false }
        return { ...i, tuned: this.store.get().games[g.id]?.enabled === true }
      },
      gameStarted: (g) => this.gameStarted(ref(g), () => base.gameStarted(g)),
      gameExited: async (g) => {
        try {
          this.gameExited(ref(g))
        } catch (err) {
          const m = t('tune.svc.tune.saveFailed', { game: g.name, error: msg(err) })
          if (this.d.reportError) this.d.reportError(m)
          else console.error(m)
        }
        return base.gameExited(g)
      },
      shutdown: () => {
        this.discard()
        return base.shutdown()
      }
    }
  }

  // ---- what the page sees ---------------------------------------------------------------------------------------

  snapshot(gameId: string): TuneSnapshot {
    const game = this.game(gameId)
    const file = this.store.get()
    const g = this.tuneGame(gameId)
    const kept = this.keptTweaks(g)
    const rows: TuneRow[] = trialUnits(g.mode).map((u) => {
      const st = g.units[u.id]
      const eff = AutoTuneService.effective(st)
      const on = st?.on.sessions ?? []
      const off = st?.off.sessions ?? []
      const blocksOn = on.reduce((s, x) => s + x.blocks, 0)
      const blocksOff = off.reduce((s, x) => s + x.blocks, 0)
      const coveredByBundle = eff === 'testing' && u.tweaks.every((t) => kept.includes(t))
      const skipped = g.skipped[u.id]
      let state: TuneRow['state'] = eff === 'kept' ? 'keeping' : eff === 'dropped' ? 'dropped' : eff === 'inconclusive' ? 'inconclusive' : 'testing'
      let text: string
      if (st?.override === 'keep') text = `${t('tune.row.keepChoice')}${st.effect ? ` ${t('tune.row.measured', { effect: effectLabel(st.effect, t, fmt()) })}` : ''}`
      else if (st?.override === 'drop') text = t('tune.row.dropChoice')
      else if (state === 'keeping') text = t('tune.row.keeping', { effect: effectLabel(st?.effect ?? null, t, fmt()) })
      else if (state === 'dropped') text = t('tune.row.dropped', { reason: st?.reason ?? t('tune.row.noClear') })
      else if (state === 'inconclusive') text = t('tune.row.inconclusive', { reason: st?.reason ?? '' })
      else if (coveredByBundle) {
        state = 'keeping'
        text = t('tune.row.bundle')
      } else if (skipped) {
        state = 'unavailable'
        text = t('tune.row.cantTest', { reason: skipped })
      } else text = t('tune.row.testing', { on: String(on.length), blocksOn: String(blocksOn), off: String(off.length), blocksOff: String(blocksOff) })
      return {
        unit: u.id,
        title: unitTitle(u.id, t),
        tweaks: u.tweaks,
        state,
        text,
        overridden: st?.override ?? null,
        sessionsOn: on.length,
        sessionsOff: off.length,
        blocksOn,
        blocksOff,
        effect: st?.effect ?? null,
        kept: state === 'keeping'
      }
    })
    const testable = rows.filter((r) => r.state !== 'unavailable')
    const decided = testable.filter((r) => r.state !== 'testing').length
    const done = testable.length > 0 && decided === testable.length
    const progress = { decided: String(decided), total: String(testable.length) }
    const label = !g.enabled ? t('tune.label.off') : file.paused ? t('tune.label.paused', progress) : done ? t('tune.label.done') : t('tune.label.learning', progress)
    const a = this.active
    let current: TuneCurrentTrial | null = null
    if (a && a.gameId === gameId) {
      const unit = a.unit ? AutoTuneService.unitDef(a.unit) : null
      const res = a.builder.result()
      current = {
        unit: a.unit,
        title: unit?.title ?? null,
        arm: a.arm,
        applied: a.applied,
        secondsSinceStart: Math.max(0, Math.floor((this.now().getTime() - a.startedAtMs) / 1000)),
        warmupLeft: a.builder.warmupLeft(this.now().getTime()),
        blocks: res.blocks.length,
        rejected: res.rejected,
        note: a.tainted ?? a.note
      }
    }
    return {
      gameId,
      gameName: game.name,
      enabled: g.enabled,
      mode: g.mode,
      paused: file.paused,
      minBlocks: g.minBlocks,
      maxSessionsPerArm: g.maxSessionsPerArm,
      stateLabel: label,
      decided,
      total: testable.length,
      done,
      rows,
      log: g.log,
      current,
      wasted: g.wasted,
      kept,
      fpsReady: this.d.overlayOn(),
      gameRunning: this.d.runningPids(gameId).length > 0,
      explanation: t('tune.auto.explanation'),
      caveat: t('tune.auto.caveat'),
      loadError: this.store.loadError
    }
  }

  /** For tests and the Doctor: the validated file as it is now. */
  file(): AutotuneFile {
    return this.store.get()
  }
}
