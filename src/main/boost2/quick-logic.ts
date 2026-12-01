/**
 * Boost "Quick test", the pure parts: the schedule of off / on parts inside ONE play session, the
 * steady-play filter of each part, the verdict and what is done about it. No clock, no files, no
 * system calls.
 *
 * ---- The schedule ------------------------------------------------------------------------------------
 *
 * Eight parts in the order OFF ON ON OFF  ON OFF OFF ON. Each part is SETTLE_SECONDS (15 s) after the
 * switch, which are not measured, then MEASURE_SECONDS (40 s = four 10 second blocks) that are:
 * 8 x 55 s = 7 min 20 s in all, inside the 5 to 8 minutes one sitting allows.
 *
 *  - Why this order and not OFF ON OFF ON: a session drifts (the map gets busier, the GPU warms up,
 *    a match gets to its end phase). With plain alternation "on" always comes later than "off", so a
 *    steady drift is read as an effect of the boost. In ABBA BAAB order the "on" parts sit at
 *    positions 2, 3, 5, 8 and the "off" parts at 1, 4, 6, 7: the mean position (4.5) AND the mean
 *    squared position (25.5) are the same for both, so a straight or a gently curved drift cancels
 *    out of the difference. Inside each adjacent pair (1-2, 3-4, 5-6, 7-8) the order also flips
 *    every time (off-on, on-off, on-off, off-on), so the pairs cancel the drift between them too.
 *  - Why 15 s of settling: the average FPS reading covers the last second only, so it is clean
 *    almost at once; the power plan, priority, efficiency mode and CPU-set changes act within a
 *    scheduler tick or a few seconds. 15 s also covers the helper's round trip and a frame-time
 *    hitch from the switch itself. The 1% low that the overlay shows covers the last MINUTE and
 *    would mix the two arms for a whole part; the test therefore computes its own 1% low from the
 *    frame times of each part's steady blocks only.
 *  - Why 40 s of measuring and 8 parts: four blocks per part leaves room for a block or two to be
 *    thrown away (alt-tab, a menu) and still have a part (MIN_PART_BLOCKS = 2); 8 parts give 4
 *    off / on pairs. More parts would push past 8 minutes; fewer would leave too few pairs for any
 *    interval at all (see below).
 *
 * ---- The statistics -------------------------------------------------------------------------------------
 *
 * Auto-tune's note applies here in full: the 10 second blocks of one session share the map, the
 * background load and the temperature, so they are NOT independent samples, and treating 16 blocks
 * per arm as 16 independent values would make a noise difference look "clear". So:
 *
 *  - the blocks of a part are averaged into ONE number per part (they are not counted separately);
 *  - the unit is the PAIR of adjacent parts (one off, one on), and its value is on minus off. The
 *    difference removes what the two neighbouring parts share (the scene of that minute, the drift);
 *  - the interval is a paired Student t interval over the pairs: mean difference +- t(n - 1) x sd / sqrt(n).
 *    With 4 pairs that is t(3) = 3.18, a deliberately wide interval; with fewer than MIN_PAIRS (3)
 *    usable pairs there is no verdict at all, only "not enough steady play" with the reason;
 *  - "better" or "worse" needs the 95% interval to exclude zero AND a difference of at least 2% and
 *    1 fps, the compare engine's floors. The test looks at its data ONCE, at the end, so the 95%
 *    level is not worn down by repeated looks (Auto-tune needs its stricter 99% check for that);
 *  - two numbers are judged (average FPS and 1% low). One up and the other down is "no clear
 *    difference", never a win.
 *
 * Even pairs are not fully independent (neighbouring minutes of a session still resemble each
 * other), so the interval can still be a little too narrow. That is why every sentence says "in
 * this session" and points to Auto-tune, which compares whole sessions, for proof per tweak.
 */
import { BLOCK_SECONDS } from '../../shared/boost2'
import type { QuickAction, QuickArm, QuickOutcome, QuickProgress } from '../../shared/quicktest'
import { MIN_FPS_DIFF, MIN_RELATIVE_DIFF, mean, tCritical95, variance, type Reading } from './compare'
import { SteadyBlocks, type RejectReason } from './tune-logic'
import { MIN_FRAMES_LOW1, lowFps } from '../overlay/fps'
import { fmt, t } from '../i18n'

// ---- schedule --------------------------------------------------------------------------------------

export const QUICK_PLAN: readonly QuickArm[] = ['off', 'on', 'on', 'off', 'on', 'off', 'off', 'on']
export const SETTLE_SECONDS = 15
export const MEASURE_SECONDS = 4 * BLOCK_SECONDS
export const PART_SECONDS = SETTLE_SECONDS + MEASURE_SECONDS
export const TOTAL_SECONDS = QUICK_PLAN.length * PART_SECONDS
/** A part counts when at least this many of its blocks were steady play. */
export const MIN_PART_BLOCKS = 2
/** Off / on pairs needed for any verdict. */
export const MIN_PAIRS = 3
/** No FPS reading for this long (alt-tab, loading screen, overlay closed) ends the test. */
export const NO_FPS_END_SECONDS = 20

/** The off / on pairs as indexes into QUICK_PLAN: (0, 1), (2, 3), ... */
export function planPairs(plan: readonly QuickArm[] = QUICK_PLAN): [number, number][] {
  const out: [number, number][] = []
  for (let i = 0; i + 1 < plan.length; i += 2) out.push([i, i + 1])
  return out
}

export type PartPhase = 'settling' | 'measuring' | 'done'

export function partPhase(secondsIntoPart: number): PartPhase {
  if (secondsIntoPart < SETTLE_SECONDS) return 'settling'
  if (secondsIntoPart < PART_SECONDS) return 'measuring'
  return 'done'
}

/** What the page shows while the test runs. `part` is 0-based here. */
export function progressOf(part: number, secondsIntoPart: number, switching: boolean, blocks: number): QuickProgress {
  const into = Math.max(0, Math.min(PART_SECONDS, Math.floor(secondsIntoPart)))
  const leftInPart = PART_SECONDS - into
  const phase = partPhase(into)
  return {
    part: part + 1,
    parts: QUICK_PLAN.length,
    arm: QUICK_PLAN[part] as QuickArm,
    phase: switching ? 'switching' : phase === 'settling' ? 'settling' : 'measuring',
    secondsLeftInPart: leftInPart,
    secondsLeftTotal: leftInPart + (QUICK_PLAN.length - part - 1) * PART_SECONDS,
    blocks
  }
}

// ---- one part ------------------------------------------------------------------------------------------

export interface PartResult {
  arm: QuickArm
  /** Steady 10 second blocks. */
  blocks: number
  /** Mean of the steady blocks' average FPS (null: no steady block). */
  avgFps: number | null
  /** 1% low from the frame times of the steady blocks only (null: too few frames). */
  low1: number | null
  rejected: Record<RejectReason, number>
}

/**
 * The measured part of one segment. Auto-tune's steady-state filter decides which 10 second blocks
 * count (menus and loading, stalls such as alt-tab, a frame rate held at a cap, gaps in the
 * readings); there is no warm-up here, the settle time before the part plays that role. The frame
 * times of the blocks that count are kept for the part's own 1% low.
 */
export class PartAccumulator {
  private readonly steady: SteadyBlocks
  private pending: number[] = []
  private readonly frames: number[] = []

  constructor(
    readonly arm: QuickArm,
    startMs: number
  ) {
    this.steady = new SteadyBlocks(startMs, 0)
  }

  private closed(): number {
    const r = this.steady.rejected
    return this.steady.blocks.length + r.idle + r.stall + r.capped + r.gap
  }

  push(nowMs: number, r: Reading, frametimesMs?: readonly number[]): void {
    const closedBefore = this.closed()
    const keptBefore = this.steady.blocks.length
    if (frametimesMs) for (const f of frametimesMs) this.pending.push(f)
    this.steady.push(nowMs, r, frametimesMs)
    if (this.closed() === closedBefore) return
    if (this.steady.blocks.length > keptBefore) for (const f of this.pending) this.frames.push(f)
    this.pending = []
  }

  get blocks(): number {
    return this.steady.blocks.length
  }

  result(): PartResult {
    const res = this.steady.result()
    return {
      arm: this.arm,
      blocks: res.blocks.length,
      avgFps: res.blocks.length > 0 ? mean(res.blocks.map((b) => b.fpsAvg)) : null,
      low1: this.frames.length >= MIN_FRAMES_LOW1 ? lowFps(this.frames, 0.01) : null,
      rejected: res.rejected
    }
  }
}

// ---- verdict -------------------------------------------------------------------------------------------

export interface MetricEffect {
  /** Mean of (on minus off) over the usable pairs. */
  diff: number
  ci95: [number, number]
  /** Mean of the "off" parts of those pairs. */
  base: number
  pairs: number
  call: 'up' | 'down' | 'none'
}

/** Paired t interval of on minus off; null with fewer than MIN_PAIRS pairs. */
export function pairedEffect(pairs: readonly { on: number; off: number }[]): MetricEffect | null {
  if (pairs.length < MIN_PAIRS) return null
  const d = pairs.map((p) => p.on - p.off)
  const diff = mean(d)
  const half = tCritical95(d.length - 1) * Math.sqrt(variance(d) / d.length)
  const ci95: [number, number] = [diff - half, diff + half]
  const base = mean(pairs.map((p) => p.off))
  const floor = Math.max(MIN_RELATIVE_DIFF * Math.abs(base), MIN_FPS_DIFF)
  const call = ci95[0] > 0 && diff >= floor ? 'up' : ci95[1] < 0 && -diff >= floor ? 'down' : 'none'
  return { diff, ci95, base, pairs: d.length, call }
}

export type Verdict =
  | { outcome: 'not-enough'; sentence: string; usablePairs: number }
  | { outcome: 'better' | 'worse' | 'no-clear-difference'; sentence: string; usablePairs: number; avg: MetricEffect; low1: MetricEffect | null }

const round1 = (n: number): number => Math.round(n * 10) / 10
const num = (n: number): string => fmt().number(round1(n) || 0, { maximumFractionDigits: 1, useGrouping: false })
const signed = (n: number): string => `${n >= 0 ? '+' : ''}${num(n)}`

const REJECT_ORDER: readonly RejectReason[] = ['idle', 'stall', 'capped', 'gap']

function rejectWords(r: Record<RejectReason, number>): string | null {
  const parts = REJECT_ORDER.filter((k) => r[k] > 0).map((k) => t(`tune.reject.${k}`, { n: String(r[k]) }))
  return parts.length > 0 ? parts.join(', ') : null
}

const usable = (p: PartResult | undefined): p is PartResult => p !== undefined && p.blocks >= MIN_PART_BLOCKS && p.avgFps !== null

/** The verdict of a test that ran all its parts (in QUICK_PLAN order). */
export function judge(parts: readonly PartResult[]): Verdict {
  const pairIdx = planPairs()
  const avgPairs: { on: number; off: number }[] = []
  const lowPairs: { on: number; off: number }[] = []
  for (const [i, j] of pairIdx) {
    const a = parts[i]
    const b = parts[j]
    if (!usable(a) || !usable(b)) continue
    const on = a.arm === 'on' ? a : b
    const off = a.arm === 'on' ? b : a
    avgPairs.push({ on: on.avgFps as number, off: off.avgFps as number })
    if (on.low1 !== null && off.low1 !== null) lowPairs.push({ on: on.low1, off: off.low1 })
  }
  const avg = pairedEffect(avgPairs)
  if (!avg) {
    const rejected: Record<RejectReason, number> = { warmup: 0, idle: 0, stall: 0, capped: 0, gap: 0 }
    for (const p of parts) for (const k of REJECT_ORDER) rejected[k] += p.rejected[k]
    const words = rejectWords(rejected)
    return {
      outcome: 'not-enough',
      usablePairs: avgPairs.length,
      sentence: t('tune.quick.notEnough', {
        usable: String(avgPairs.length),
        pairs: String(pairIdx.length),
        min: String(MIN_PAIRS),
        why: words ? t('tune.quick.leftOut', { parts: words }) : t('tune.quick.noSteady')
      })
    }
  }
  const low1 = pairedEffect(lowPairs)
  const calls = [avg.call, low1?.call ?? 'none']
  const up = calls.includes('up')
  const down = calls.includes('down')
  const outcome: QuickOutcome = up && !down ? 'better' : down && !up ? 'worse' : 'no-clear-difference'
  const words = {
    avg: signed(avg.diff),
    avgLo: num(avg.ci95[0]),
    avgHi: num(avg.ci95[1])
  }
  let sentence: string
  if (low1) {
    const both = { ...words, low: signed(low1.diff), lowLo: num(low1.ci95[0]), lowHi: num(low1.ci95[1]) }
    if (outcome === 'better') sentence = t('tune.quick.better', both)
    else if (outcome === 'worse') sentence = t('tune.quick.worse', both)
    else if (up && down) sentence = t('tune.quick.mixed', both)
    else sentence = t('tune.quick.noClear', both)
  } else {
    if (outcome === 'better') sentence = t('tune.quick.betterNoLow', words)
    else if (outcome === 'worse') sentence = t('tune.quick.worseNoLow', words)
    else sentence = t('tune.quick.noClearNoLow', words)
  }
  return { outcome: outcome as 'better' | 'worse' | 'no-clear-difference', sentence, usablePairs: avgPairs.length, avg, low1 }
}

// ---- what is done about it ------------------------------------------------------------------------------

/** The boost as it was when the test started. */
export interface BeforeTest {
  /** The advanced boost was applied for this game (its non-persistent steps). */
  applied: boolean
  /** "Apply when the game starts" was on for this game. */
  auto: boolean
}

export interface EndPlan {
  /** The boost should be applied (true) or put back (false) when the test ends. */
  boostOn: boolean
  /** Switch "apply when the game starts" off for this game. */
  autoOff: boolean
  action: QuickAction
  canUndo: boolean
}

/**
 * worse        turn the boost off for this game: put it back now and switch auto-apply off; Undo offered
 *              (when it was not on in any way before the test, it simply stays off: nothing to undo);
 * no clear     put back as it was; offer "Turn boost off for this game" when it was on in some way;
 * better       keep it on for the rest of the session; the saved choices are not touched;
 * not enough / ended   put back exactly as it was before the test.
 */
export function endPlan(outcome: QuickOutcome, before: BeforeTest): EndPlan {
  const wasOn = before.applied || before.auto
  switch (outcome) {
    case 'worse':
      return { boostOn: false, autoOff: before.auto, action: wasOn ? 'turned-off' : 'none', canUndo: wasOn }
    case 'better':
      return { boostOn: true, autoOff: false, action: 'none', canUndo: false }
    case 'no-clear-difference':
      return { boostOn: before.applied, autoOff: false, action: wasOn ? 'offer-off' : 'none', canUndo: false }
    case 'not-enough':
    case 'ended':
      return { boostOn: before.applied, autoOff: false, action: 'none', canUndo: false }
  }
}

/** The switch that brings the boost to `want` from `now` (null: already there). */
export function switchFor(want: boolean, now: boolean): 'apply' | 'restore' | null {
  if (want === now) return null
  return want ? 'apply' : 'restore'
}

/**
 * Undo of "turned off for this game": auto-apply back on when the test switched it off, and the
 * boost applied again when it was applied before the test (only while the game still runs).
 */
export function undoPlan(before: BeforeTest, autoWasSwitchedOff: boolean): { autoOn: boolean; apply: boolean } {
  return { autoOn: autoWasSwitchedOff, apply: before.applied }
}
