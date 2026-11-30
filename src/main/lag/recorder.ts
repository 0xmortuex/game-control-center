/**
 * The lag detective's recorder: once a second, while a configured game runs, it takes one reading
 * from `inputs` and gives it to that game's tracker (ring buffer + spike detector + analysis).
 * When the game's session ends the session service takes the finished incidents.
 *
 * It does nothing at all while no game runs or the feature is off: the counter streams are only
 * started on the first running game and stopped on the last. The cost of every tick is measured
 * and shown; if it ever averages over the budget the per-program reading is turned off and the
 * reason is said, instead of the feature quietly costing frames.
 */
import type { LagIncident, LagLive, LagLiveGame, LagSettings } from '../../shared/lag'
import { LagTracker, type LagSample } from '../../shared/lag-engine'
import { i18nFor } from '../../shared/i18n'
import { fmt, mainLanguage, t } from '../i18n'

export interface RunningRef {
  gameId: string
  name: string
  exe: string
}

export type InputReading = Omit<LagSample, 't'>

/** Where the numbers come from. The real one reads Windows counters; tests and the fixture script them. */
export interface LagInputs {
  /** Begin reading (a game started). */
  start(): void
  /** Stop reading and release everything (the last game ended, or the feature was turned off). */
  stop(): void
  /** Once per second before `read`: housekeeping (restarting a stream ...). */
  tick(): void
  read(game: RunningRef): InputReading
  /** Called by the overhead guard: stop the most expensive part. Returns what was turned off. */
  reduce?(): string | null
  /** Why readings are missing, or null. */
  problem?(): string | null
}

/** The time one tick took, averaged over the last `size` ticks (ms). */
export class OverheadMeter {
  private readonly values: number[] = []
  private worst = 0

  constructor(private readonly size = 60) {}

  add(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return
    this.values.push(ms)
    if (this.values.length > this.size) this.values.shift()
    if (ms > this.worst) this.worst = ms
  }

  get count(): number {
    return this.values.length
  }

  stats(): { avg: number; max: number } | null {
    if (this.values.length === 0) return null
    const avg = this.values.reduce((a, b) => a + b, 0) / this.values.length
    return { avg: Math.round(avg * 1000) / 1000, max: Math.round(this.worst * 1000) / 1000 }
  }
}

export interface RecorderDeps {
  now: () => number
  /** High-resolution milliseconds (performance.now); a fake in tests. */
  perf: () => number
  newId: () => string
  running: () => RunningRef[]
  settings: () => LagSettings
  inputs: LagInputs
  onLive: (live: LagLive) => void
  report: (message: string) => void
  /** Average ms per tick above which the per-program reading is turned off. Default 8. */
  budgetMs?: number
  /** The cost meter to use (the readers add their own handling time to it). */
  meter?: OverheadMeter
}

interface Run {
  ref: RunningRef
  tracker: LagTracker
  lastEvents: number
  missingSince: number | null
}

/** A run whose game vanished but whose session never took its incidents is dropped after this long. */
const ORPHAN_MS = 60_000
const GUARD_TICKS = 30

export class LagRecorder {
  private readonly runs = new Map<string, Run>()
  private started = false
  private readonly meter: OverheadMeter
  private reduced = false
  private lastKey = ''

  constructor(private readonly d: RecorderDeps) {
    this.meter = d.meter ?? new OverheadMeter()
  }

  /** The cost meter, so the readers' own handling time can be added to it. */
  get overhead(): OverheadMeter {
    return this.meter
  }

  /** One second. Never raises: a failing tick is reported and the next one tries again. */
  tick(): void {
    const t0 = this.d.perf()
    try {
      this.step()
    } catch (err) {
      this.d.report(t('blackbox.main.lagProblem', { detail: (err as Error).message }))
    }
    this.meter.add(this.d.perf() - t0)
    this.guard()
  }

  private step(): void {
    const settings = this.d.settings()
    const now = this.d.now()
    const present = this.d.running()
    const runningIds = new Set(present.map((g) => g.gameId))
    // Switched off: what was already found is kept until the session takes it, but nothing new is read.
    const running = settings.enabled ? present : []
    for (const g of present) {
      const kept = this.runs.get(g.gameId)
      if (kept) kept.missingSince = null
    }

    for (const g of running) {
      let run = this.runs.get(g.gameId)
      if (!run) {
        run = { ref: g, tracker: new LagTracker({ sensitivity: settings.sensitivity, newId: this.d.newId, i18n: i18nFor(mainLanguage()) }), lastEvents: 0, missingSince: null }
        this.runs.set(g.gameId, run)
      }
      run.ref = g
      run.missingSince = null
      run.tracker.setSensitivity(settings.sensitivity)
    }
    for (const [id, run] of this.runs) {
      if (runningIds.has(id)) continue
      run.missingSince ??= now
      if (now - run.missingSince > ORPHAN_MS) this.runs.delete(id)
    }

    if (running.length > 0) {
      if (!this.started) {
        this.d.inputs.start()
        this.started = true
      }
      this.d.inputs.tick()
      for (const g of running) {
        const run = this.runs.get(g.gameId) as Run
        const reading = this.d.inputs.read(g)
        run.tracker.push({ ...reading, t: now })
      }
    } else if (this.started) {
      this.d.inputs.stop()
      this.started = false
    }
    this.emitIfChanged()
  }

  private guard(): void {
    const budget = this.d.budgetMs ?? 8
    if (this.reduced || this.meter.count < GUARD_TICKS) return
    const s = this.meter.stats()
    if (!s || s.avg <= budget) return
    this.reduced = true
    const what = this.d.inputs.reduce?.() ?? null
    const avg = fmt().number(s.avg, { minimumFractionDigits: 1, maximumFractionDigits: 1, useGrouping: false })
    this.d.report(what ? t('blackbox.main.overBudgetOff', { avg, budget, what }) : t('blackbox.main.overBudget', { avg, budget }))
    this.lastKey = ''
    this.emitIfChanged()
  }

  /** The finished incidents of a game's run (pending ones are completed with what exists). The run is forgotten. */
  incidentsFor(gameId: string): LagIncident[] {
    const run = this.runs.get(gameId)
    if (!run) return []
    run.tracker.flush()
    const out = run.tracker.completed()
    this.runs.delete(gameId)
    if (this.runs.size === 0 && this.started) {
      this.d.inputs.stop()
      this.started = false
    }
    this.emitIfChanged()
    return out
  }

  live(): LagLive {
    const s = this.d.settings()
    const games: LagLiveGame[] = []
    for (const run of this.runs.values()) {
      if (run.missingSince !== null) continue
      const last = run.tracker.last
      games.push({
        gameId: run.ref.gameId,
        gameName: run.ref.name,
        events: run.tracker.events,
        lastHeadline: last.headline,
        lastAt: last.at === null ? null : new Date(last.at).toISOString()
      })
    }
    const problem = this.reduced ? t('blackbox.main.reduced') : (this.d.inputs.problem?.() ?? null)
    return { enabled: s.enabled, sensitivity: s.sensitivity, games, overheadMs: this.meter.stats(), problem }
  }

  /** Push the live state when it changed (a game came or went, an event was found, a setting moved). */
  emitIfChanged(): void {
    const l = this.live()
    const key = JSON.stringify({ e: l.enabled, s: l.sensitivity, g: l.games.map((g) => [g.gameId, g.events, g.lastHeadline]), p: l.problem })
    if (key === this.lastKey) return
    this.lastKey = key
    this.d.onLive(l)
  }

  /** The app is closing or the feature was switched off for good: release the readers. */
  stop(): void {
    if (this.started) this.d.inputs.stop()
    this.started = false
  }
}
