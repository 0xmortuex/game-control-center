/**
 * Boost "Quick test" as the app sees it: switches the advanced boost off and on in the parts of
 * QUICK_PLAN while the game keeps running, measures each part (each one is also saved as an
 * ordinary A/B compare run), and at the end says in one sentence whether the boost helped in this
 * session. "Worse" turns the boost off for this game (with Undo).
 *
 * Every change to the PC goes through the advanced boost service (`apply` / `restoreRunning`):
 * snapshot first, put back at game exit, crash recovery. This class never calls a system operation
 * itself; in safe mode that service runs on its safe-mode operations, so nothing is changed there.
 *
 * Nothing is written to disk by this class except through the advanced boost (its session record,
 * the compare runs, and "apply when the game starts" when the boost is turned off for a game).
 */
import type { ConfigPatch, GameAdvancedConfig } from '../../shared/boost2'
import type { QuickProgress, QuickResult, QuickSnapshot } from '../../shared/quicktest'
import type { RestoreResult } from '../../shared/types'
import type { AdvancedHooks } from '../controller'
import { t } from '../i18n'
import {
  MEASURE_SECONDS,
  NO_FPS_END_SECONDS,
  QUICK_PLAN,
  endPlan,
  judge,
  partPhase,
  PartAccumulator,
  progressOf,
  switchFor,
  undoPlan,
  type BeforeTest,
  type PartResult
} from './quick-logic'
import { readingFromMetrics, type GameRef, type MetricsLike } from './service'

/** The part of the advanced boost service the Quick test uses. */
export interface QuickAdvanced {
  config(gameId: string): GameAdvancedConfig
  setConfig(gameId: string, patch: ConfigPatch): GameAdvancedConfig
  apply(gameId: string): Promise<void>
  restoreRunning(gameId: string): Promise<RestoreResult>
  boostOn(gameId: string): boolean
  compareActive(): boolean
  startCompare(gameId: string, seconds: number): void
  stopCompare(): void
}

export interface QuickDeps {
  advanced: QuickAdvanced
  games: () => GameRef[]
  runningPids: (gameId: string) => number[]
  /** An Auto-tune trial of this game is being measured right now. */
  trialRunning: (gameId: string) => boolean
  changed: () => void
  /** Where a failure that happens on the timer (no caller to raise to) is reported. */
  reportError: (message: string) => void
  /** Starts the once-a-second timer; returns its stop function. Absent: the tests call tick() themselves. */
  every?: (ms: number, fn: () => void) => () => void
  now?: () => Date
}

/** FPS readings count as "available" when the last one is at most this old. */
const FPS_FRESH_MS = 3000

type EndKind = 'stopped' | 'gameExit' | 'manual' | 'noFps'

interface RunningTest {
  gameId: string
  gameName: string
  before: BeforeTest
  /** Index into QUICK_PLAN. */
  part: number
  partStartMs: number
  switching: boolean
  acc: PartAccumulator | null
  parts: PartResult[]
  /** The compare run being recorded now was started by this test. */
  compareOurs: boolean
}

interface Finished {
  result: QuickResult
  /** The state Undo goes back to. */
  undoTo: BeforeTest
  autoSwitchedOff: boolean
}

const msg = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export class QuickTestService {
  private run: RunningTest | null = null
  private readonly finished = new Map<string, Finished>()
  private lastFpsMs = Number.NEGATIVE_INFINITY
  private stopTimer: (() => void) | null = null
  private chain: Promise<unknown> = Promise.resolve()
  private tickQueued = false

  constructor(private readonly d: QuickDeps) {}

  private nowMs(): number {
    return (this.d.now ?? (() => new Date()))().getTime()
  }

  private game(gameId: string): GameRef {
    const g = this.d.games().find((x) => x.id === gameId)
    if (!g) throw new Error(`game "${gameId}" does not exist`)
    return g
  }

  private running(gameId: string): boolean {
    return this.d.runningPids(gameId).length > 0
  }

  /**
   * Runs the steps that switch the boost one after another (a Stop pressed during a switch waits for
   * it). The caller of each step gets its result or its error; the chain itself only keeps the order.
   */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.chain.then(fn)
    this.chain = p.then(
      () => undefined,
      () => undefined
    )
    return p
  }

  // ---- what the page sees ---------------------------------------------------------------------------------

  private blockedReason(gameId: string): string | null {
    const game = this.game(gameId)
    if (this.run) return this.run.gameId === gameId ? t('tune.quick.why.running') : t('tune.quick.why.otherGame', { game: this.run.gameName })
    if (!this.running(gameId)) return t('tune.quick.why.notRunning', { game: game.name })
    if (this.d.advanced.config(gameId).tweaks.length === 0) return t('tune.quick.why.noTweaks')
    if (this.d.trialRunning(gameId)) return t('tune.quick.why.trial')
    if (this.d.advanced.compareActive()) return t('tune.quick.why.compare')
    if (this.nowMs() - this.lastFpsMs > FPS_FRESH_MS) return t('tune.quick.why.noFps')
    return null
  }

  snapshot(gameId: string): QuickSnapshot {
    const blocked = this.blockedReason(gameId)
    const r = this.run
    let progress: QuickProgress | null = null
    if (r && r.gameId === gameId) {
      const blocks = r.parts.reduce((s, p) => s + p.blocks, 0) + (r.acc?.blocks ?? 0)
      progress = progressOf(r.part, r.switching ? 0 : (this.nowMs() - r.partStartMs) / 1000, r.switching, blocks)
    }
    return { gameId, canStart: blocked === null, blocked, progress, result: this.finished.get(gameId)?.result ?? null }
  }

  // ---- readings -------------------------------------------------------------------------------------------

  /** Called once per metrics tick, after the advanced boost's own onMetrics (which records the compare run). */
  onMetrics(m: MetricsLike): void {
    const reading = readingFromMetrics(m)
    const now = this.nowMs()
    if (reading.fpsAvg !== null) this.lastFpsMs = now
    const r = this.run
    if (!r || r.switching || !r.acc || !this.running(r.gameId)) return
    r.acc.push(now, reading, m.frametimesMs)
  }

  // ---- start / stop ---------------------------------------------------------------------------------------

  start(gameId: string): Promise<void> {
    return this.serial(async () => {
      const game = this.game(gameId)
      const why = this.blockedReason(gameId)
      if (why) throw new Error(why)
      const r: RunningTest = {
        gameId,
        gameName: game.name,
        before: { applied: this.d.advanced.boostOn(gameId), auto: this.d.advanced.config(gameId).auto },
        part: 0,
        partStartMs: this.nowMs(),
        switching: true,
        acc: null,
        parts: [],
        compareOurs: false
      }
      this.finished.delete(gameId)
      this.run = r
      if (this.d.every) {
        this.stopTimer = this.d.every(1000, () => {
          this.tick().catch((err: unknown) => this.d.reportError(t('tune.quick.err.tick', { error: msg(err) })))
        })
      }
      this.d.changed()
      await this.enterPart(r, 0)
    })
  }

  stop(gameId: string): Promise<void> {
    return this.serial(async () => {
      const r = this.run
      if (!r || r.gameId !== gameId) throw new Error(t('tune.quick.err.notRunning'))
      await this.endEarly(r, 'stopped')
    })
  }

  /** Once a second while a test runs (the timer; the tests call it directly). */
  tick(): Promise<void> {
    if (this.tickQueued || !this.run) return Promise.resolve()
    this.tickQueued = true
    return this.serial(async () => {
      this.tickQueued = false
      const r = this.run
      if (!r || r.switching) return
      try {
        await this.step(r)
      } catch (err) {
        // A step that failed ends the test; the boost is put back as it was before it.
        if (this.run === r) await this.endWith(r, t('tune.quick.end.failed', { error: msg(err) }), true)
        throw err
      }
    })
  }

  private async step(r: RunningTest): Promise<void> {
    if (!this.running(r.gameId)) return this.endEarly(r, 'gameExit')
    const want = QUICK_PLAN[r.part] === 'on'
    if (this.d.advanced.boostOn(r.gameId) !== want) return this.endEarly(r, 'manual')
    const now = this.nowMs()
    if (now - this.lastFpsMs > NO_FPS_END_SECONDS * 1000) return this.endEarly(r, 'noFps')
    const phase = partPhase((now - r.partStartMs) / 1000)
    if (phase === 'measuring' && !r.acc) {
      r.acc = new PartAccumulator(QUICK_PLAN[r.part] as 'on' | 'off', now)
      // Each part is also an ordinary compare run (its arm is read from the app, as always).
      if (!this.d.advanced.compareActive()) {
        this.d.advanced.startCompare(r.gameId, MEASURE_SECONDS)
        r.compareOurs = true
      }
      this.d.changed()
      return
    }
    if (phase !== 'done') return
    this.closePart(r)
    if (r.part + 1 < QUICK_PLAN.length) await this.enterPart(r, r.part + 1)
    else await this.complete(r)
    this.d.changed()
  }

  private closePart(r: RunningTest): void {
    if (r.compareOurs && this.d.advanced.compareActive()) this.d.advanced.stopCompare()
    r.compareOurs = false
    const arm = QUICK_PLAN[r.part] as 'on' | 'off'
    r.parts.push(r.acc ? r.acc.result() : { arm, blocks: 0, avgFps: null, low1: null, rejected: { warmup: 0, idle: 0, stall: 0, capped: 0, gap: 0 } })
    r.acc = null
  }

  /** Brings the boost to `want` through the advanced boost service. Raises with the reason when it cannot. */
  private async switchBoost(gameId: string, want: boolean): Promise<void> {
    const s = switchFor(want, this.d.advanced.boostOn(gameId))
    if (s === 'apply') await this.d.advanced.apply(gameId)
    else if (s === 'restore') {
      const res = await this.d.advanced.restoreRunning(gameId)
      if (res.errors.length > 0) throw new Error(res.errors.join(' '))
    }
  }

  private async enterPart(r: RunningTest, part: number): Promise<void> {
    r.part = part
    r.switching = true
    r.acc = null
    const want = QUICK_PLAN[part] === 'on'
    try {
      await this.switchBoost(r.gameId, want)
    } catch (err) {
      if (this.run === r) await this.endWith(r, t('tune.quick.end.switchFailed', { arm: want ? t('tune.quick.arm.on') : t('tune.quick.arm.off'), error: msg(err) }), true)
      return
    }
    if (this.run !== r || !this.running(r.gameId)) {
      // The game closed (or the app is ending) while the boost was being switched: its exit put the
      // boost back already, unless this switch finished after it. Then it is put back here.
      if (this.d.advanced.boostOn(r.gameId)) {
        const res = await this.d.advanced.restoreRunning(r.gameId)
        if (res.errors.length > 0) this.d.reportError(t('tune.quick.putBackFailed', { error: res.errors.join(' ') }))
      }
      if (this.run === r) await this.endEarly(r, 'gameExit')
      return
    }
    if (this.d.advanced.boostOn(r.gameId) !== want) {
      // Applying left nothing that a part could switch off again (everything already in place, or only "stays until undone" steps).
      await this.endWith(r, t('tune.quick.end.noChange'), true)
      return
    }
    r.partStartMs = this.nowMs()
    r.switching = false
    this.d.changed()
  }

  // ---- the end --------------------------------------------------------------------------------------------

  private clearRun(): void {
    this.run = null
    this.stopTimer?.()
    this.stopTimer = null
  }

  /** Puts the boost to `want` at the end of a test; a failure is returned in plain words (and reported). */
  private async settle(r: RunningTest, want: boolean): Promise<string[]> {
    if (!this.running(r.gameId)) return [] // the game's exit puts the boost back by itself
    try {
      await this.switchBoost(r.gameId, want)
      return []
    } catch (err) {
      const text = t('tune.quick.putBackFailed', { error: msg(err) })
      this.d.reportError(text)
      return [text]
    }
  }

  private endText(kind: EndKind, game: string): string {
    switch (kind) {
      case 'stopped':
        return t('tune.quick.end.stopped')
      case 'gameExit':
        return t('tune.quick.end.gameExit', { game })
      case 'manual':
        return t('tune.quick.end.manual')
      case 'noFps':
        return t('tune.quick.end.noFps', { seconds: String(NO_FPS_END_SECONDS) })
    }
  }

  /**
   * Ends a test before its last part. The boost is put back as it was before the test, except when
   * the game closed (its exit put it back already) or when the owner switched it by hand (that newer
   * choice is left as it is).
   */
  private async endEarly(r: RunningTest, kind: EndKind): Promise<void> {
    await this.endWith(r, this.endText(kind, r.gameName), kind === 'stopped' || kind === 'noFps')
  }

  private async endWith(r: RunningTest, sentence: string, putBack: boolean): Promise<void> {
    if (this.run !== r) return
    // The part cut short is kept as a compare run only while its boost state was steady (the recorder throws away a switched run itself).
    if (r.compareOurs && this.d.advanced.compareActive()) this.d.advanced.stopCompare()
    r.compareOurs = false
    r.acc = null
    this.clearRun()
    const problems = putBack ? await this.settle(r, endPlan('ended', r.before).boostOn) : []
    this.finished.set(r.gameId, {
      result: { gameId: r.gameId, gameName: r.gameName, outcome: 'ended', sentence, actionText: null, action: 'none', canUndo: false, caveat: null, problems },
      undoTo: r.before,
      autoSwitchedOff: false
    })
    this.d.changed()
  }

  private async complete(r: RunningTest): Promise<void> {
    this.clearRun()
    const v = judge(r.parts)
    const plan = endPlan(v.outcome, r.before)
    const problems = await this.settle(r, plan.boostOn)
    let autoSwitchedOff = false
    if (plan.autoOff) {
      try {
        this.d.advanced.setConfig(r.gameId, { auto: false })
        autoSwitchedOff = true
      } catch (err) {
        const text = t('tune.quick.autoOffFailed', { error: msg(err) })
        this.d.reportError(text)
        problems.push(text)
      }
    }
    let actionText: string | null
    if (v.outcome === 'worse') actionText = plan.action === 'turned-off' ? this.offText(r.gameName, r.before.applied, autoSwitchedOff) : t('tune.quick.act.alreadyOff', { game: r.gameName })
    else if (v.outcome === 'better') actionText = t('tune.quick.act.kept')
    else if (v.outcome === 'no-clear-difference') actionText = plan.action === 'offer-off' ? t('tune.quick.act.offer') : null
    else actionText = t('tune.quick.act.putBack')
    this.finished.set(r.gameId, {
      result: {
        gameId: r.gameId,
        gameName: r.gameName,
        outcome: v.outcome,
        sentence: v.sentence,
        actionText,
        action: plan.action,
        canUndo: plan.canUndo && (autoSwitchedOff || r.before.applied),
        caveat: t('tune.quick.caveat', { pairs: String(v.usablePairs) }),
        problems
      },
      undoTo: r.before,
      autoSwitchedOff
    })
  }

  private offText(game: string, putBackNow: boolean, autoOff: boolean): string {
    if (putBackNow && autoOff) return t('tune.quick.act.offBoth', { game })
    if (autoOff) return t('tune.quick.act.offAuto', { game })
    return t('tune.quick.act.offNow')
  }

  // ---- after the result -------------------------------------------------------------------------------------

  /** "Turn boost off for this game" (offered after "no clear difference"). */
  turnOff(gameId: string): Promise<void> {
    return this.serial(async () => {
      const f = this.finished.get(gameId)
      if (!f || f.result.action !== 'offer-off') throw new Error(t('tune.quick.err.noOffer'))
      const game = this.game(gameId)
      const undoTo: BeforeTest = { applied: this.d.advanced.boostOn(gameId), auto: this.d.advanced.config(gameId).auto }
      if (undoTo.applied && this.running(gameId)) await this.switchBoost(gameId, false)
      if (undoTo.auto) this.d.advanced.setConfig(gameId, { auto: false })
      this.finished.set(gameId, {
        result: { ...f.result, action: 'turned-off', actionText: this.offText(game.name, undoTo.applied, undoTo.auto), canUndo: true },
        undoTo,
        autoSwitchedOff: undoTo.auto
      })
      this.d.changed()
    })
  }

  /** Undo of "turned off for this game": the boost set up as it was before. */
  undo(gameId: string): Promise<void> {
    return this.serial(async () => {
      const f = this.finished.get(gameId)
      if (!f || !f.result.canUndo) throw new Error(t('tune.quick.err.noUndo'))
      if (this.run) throw new Error(t('tune.quick.err.running'))
      const game = this.game(gameId)
      const plan = undoPlan(f.undoTo, f.autoSwitchedOff)
      if (plan.autoOn) this.d.advanced.setConfig(gameId, { auto: true })
      const applyNow = plan.apply && this.running(gameId)
      if (applyNow) await this.switchBoost(gameId, true)
      this.finished.set(gameId, {
        ...f,
        result: { ...f.result, action: 'none', canUndo: false, actionText: applyNow || !plan.apply ? t('tune.quick.undone', { game: game.name }) : t('tune.quick.undoneLater', { game: game.name }) }
      })
      this.d.changed()
    })
  }

  // ---- game exit and app end --------------------------------------------------------------------------------

  /**
   * The game's exit (or the app's end) ends a test at once, BEFORE the advanced boost puts things back,
   * so no part can switch the boost on again after that.
   */
  private halt(gameId: string | null): void {
    const r = this.run
    if (!r || (gameId !== null && r.gameId !== gameId)) return
    this.clearRun()
    this.finished.set(r.gameId, {
      result: { gameId: r.gameId, gameName: r.gameName, outcome: 'ended', sentence: this.endText('gameExit', r.gameName), actionText: null, action: 'none', canUndo: false, caveat: null, problems: [] },
      undoTo: r.before,
      autoSwitchedOff: false
    })
    this.d.changed()
  }

  /** Wraps the controller's advanced hooks: a game exit or the app's end stops the test first. */
  wrapHooks(base: AdvancedHooks): AdvancedHooks {
    return {
      ...base,
      gameExited: (g) => {
        this.halt(g.id)
        return base.gameExited(g)
      },
      shutdown: () => {
        this.halt(null)
        return base.shutdown()
      }
    }
  }
}
