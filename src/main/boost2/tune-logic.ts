/**
 * Auto-tune, the pure parts: the seeded balanced schedule, the steady-state block filter and the
 * keep / drop / continue decision. No clock, no files, no system calls.
 *
 * The statistics are the compare engine's (Welch interval, the 2% and 1 fps floors, the 10 second
 * blocks). One thing is different on purpose: the unit of the interval is a SESSION (the mean of
 * its steady blocks), not a block. Blocks of one session share the map, the time of day and the
 * background load, so they are not independent; treating them as independent would make a noise
 * difference between two sessions look "clear".
 */
import { BLOCK_SECONDS } from '../../shared/boost2'
import {
  FLAT_RANGE_FPS,
  MIN_ACTIVE_FPS,
  MIN_ACTIVE_GPU_LOAD,
  MIN_ACTIVE_SECONDS,
  MIN_SESSIONS_PER_ARM,
  REGRESSION_TOLERANCE,
  STALL_MS,
  WARMUP_SECONDS,
  hashString,
  type Arm,
  type Effect,
  type SessionStat
} from '../../shared/autotune'
import { MIN_FPS_DIFF, MIN_RELATIVE_DIFF, mean, tCritical95, variance, type Reading } from './compare'
import { fmt, t } from '../i18n'

// ---- schedule ------------------------------------------------------------------------------------

/**
 * Is session number `n` (0-based, counted over this unit's usable sessions) an "on" session?
 * Sessions come in pairs (n = 2k, 2k + 1); inside a pair the order is decided by a hash of the
 * game's seed, the unit and k. So after every complete pair there are exactly as many on as off
 * sessions, the same input always gives the same answer, and no fixed on-off-on-off pattern can
 * line up with a daily routine.
 */
export function isOnSession(seed: number, unit: string, n: number): boolean {
  const pair = Math.floor(n / 2)
  const first = (hashString(`${seed}:${unit}:${pair}`) >>> 7) & 1
  return n % 2 === 0 ? first === 1 : first === 0
}

// ---- steady-state blocks ------------------------------------------------------------------------------

export type RejectReason = 'warmup' | 'idle' | 'stall' | 'capped' | 'gap'

export interface BlockSample {
  fpsAvg: number
  fps1Low: number | null
}

export interface SteadyResult {
  blocks: BlockSample[]
  rejected: Record<RejectReason, number>
}

const MAX_BLOCK_SPAN_MS = (BLOCK_SECONDS + 5) * 1000

/**
 * Turns the per-second readings of one play session into usable 10 second blocks. A block is
 * thrown away (and counted under its reason) when it is in the first 90 s, when the game was not
 * really playing (frame rate under 10 for more than 2 s, GPU nearly idle: menus, loading), when it
 * holds a stall of 250 ms or more (alt-tab, disk, shader build), when the frame rate did not move
 * (a limiter: a menu or a cap would otherwise look like a win), or when readings were missing.
 */
export class SteadyBlocks {
  private window: { t: number; r: Reading }[] = []
  private frames: number[] = []
  readonly blocks: BlockSample[] = []
  readonly rejected: Record<RejectReason, number> = { warmup: 0, idle: 0, stall: 0, capped: 0, gap: 0 }
  private startMs: number
  private readonly warmupMs: number

  constructor(startMs: number, warmupSeconds: number = WARMUP_SECONDS) {
    this.startMs = startMs
    this.warmupMs = warmupSeconds * 1000
  }

  /** Seconds of the warm-up that are still to come at `nowMs`. */
  warmupLeft(nowMs: number): number {
    return Math.max(0, Math.ceil((this.startMs + this.warmupMs - nowMs) / 1000))
  }

  /** Forget the window (the arm changed or readings stopped for a while). */
  reset(): void {
    this.window = []
    this.frames = []
  }

  push(nowMs: number, r: Reading, frametimesMs?: readonly number[]): void {
    if (nowMs - this.startMs < this.warmupMs) {
      this.rejected.warmup++
      return
    }
    this.window.push({ t: nowMs, r })
    if (frametimesMs) for (const f of frametimesMs) this.frames.push(f)
    if (this.window.length < BLOCK_SECONDS) return
    this.close()
  }

  private close(): void {
    const w = this.window
    const frames = this.frames
    this.window = []
    this.frames = []
    const first = w[0]
    const last = w[w.length - 1]
    if (!first || !last) return
    if (last.t - first.t > MAX_BLOCK_SPAN_MS) {
      this.rejected.gap++
      return
    }
    const fps = w.map((x) => x.r.fpsAvg).filter((v): v is number => v !== null && Number.isFinite(v))
    const active = fps.filter((v) => v >= MIN_ACTIVE_FPS).length
    const gpu = w.map((x) => x.r.gpuLoad).filter((v): v is number => v !== null && Number.isFinite(v)).sort((a, b) => a - b)
    const medianGpu = gpu.length > 0 ? (gpu[Math.floor(gpu.length / 2)] as number) : null
    if (fps.length === 0 || active < MIN_ACTIVE_SECONDS || (medianGpu !== null && medianGpu < MIN_ACTIVE_GPU_LOAD)) {
      this.rejected.idle++
      return
    }
    if (frames.some((f) => f >= STALL_MS)) {
      this.rejected.stall++
      return
    }
    const range = Math.max(...fps) - Math.min(...fps)
    if (range <= FLAT_RANGE_FPS) {
      this.rejected.capped++
      return
    }
    const lows = w.map((x) => x.r.fps1Low).filter((v): v is number => v !== null && Number.isFinite(v))
    this.blocks.push({ fpsAvg: mean(fps), fps1Low: lows.length > 0 ? mean(lows) : null })
  }

  result(): SteadyResult {
    return { blocks: [...this.blocks], rejected: { ...this.rejected } }
  }
}

/** One session's stored summary from its blocks (null when it did not reach `minBlocks`). */
export function sessionStat(at: string, blocks: readonly BlockSample[], minBlocks: number): SessionStat | null {
  if (blocks.length < minBlocks) return null
  const lows = blocks.map((b) => b.fps1Low).filter((v): v is number => v !== null)
  return { at, blocks: Math.min(blocks.length, 2000), fps1Low: lows.length > 0 ? mean(lows) : null, fpsAvg: mean(blocks.map((b) => b.fpsAvg)) }
}

// ---- decision --------------------------------------------------------------------------------------------

export type Decision =
  | { state: 'keep'; reason: string; effect: Effect }
  | { state: 'drop'; reason: string; effect: Effect | null }
  | { state: 'inconclusive'; reason: string; effect: Effect | null }
  | { state: 'continue'; reason: string; effect: Effect | null }

export interface DecideOptions {
  minBlocks: number
  maxSessionsPerArm: number
}

type Metric = 'fps1Low' | 'fpsAvg'

interface MetricResult {
  effect: Effect
  threshold: number
  base: number
  /** Lower end of the stricter 99% interval: the one a "keep" is held to (see KEEP_LEVEL_NOTE). */
  lower99: number
}

/** Two-sided 99% Student t critical values for df 1..30; 2.576 beyond. */
const T99 = [63.657, 9.925, 5.841, 4.604, 4.032, 3.707, 3.499, 3.355, 3.25, 3.169, 3.106, 3.055, 3.012, 2.977, 2.947, 2.921, 2.898, 2.878, 2.861, 2.845, 2.831, 2.819, 2.807, 2.797, 2.787, 2.779, 2.771, 2.763, 2.756, 2.75]
export function tCritical99(df: number): number {
  if (!Number.isFinite(df) || df < 1) return T99[0] as number
  const d = Math.floor(df)
  return d > 30 ? 2.576 : (T99[d - 1] as number)
}

/**
 * The interval of (on minus off) that is shown is the 95% one, like the compare engine's. A trial
 * is looked at after every pair of sessions, and many looks at a 95% interval would call a pure
 * noise difference "clear" in about one trial in twelve (measured by the simulation tests), so a
 * "keep" is held to the 99% interval's lower end as well.
 */
export const KEEP_LEVEL_NOTE = 'looked at repeatedly, so a keep needs the stricter 99% range above zero'

function welch(a: readonly number[], b: readonly number[]): { diff: number; ci95: [number, number]; lower99: number } {
  const diff = mean(b) - mean(a)
  const va = variance(a) / a.length
  const vb = variance(b) / b.length
  const se = Math.sqrt(va + vb)
  if (se === 0) return { diff, ci95: [diff, diff], lower99: diff }
  const df = (va + vb) ** 2 / ((va * va) / (a.length - 1) + (vb * vb) / (b.length - 1))
  return { diff, ci95: [diff - tCritical95(df) * se, diff + tCritical95(df) * se], lower99: diff - tCritical99(df) * se }
}

const round = (n: number, d = 1): number => Math.round(n * 10 ** d) / 10 ** d

function measure(metric: Metric, on: Arm, off: Arm): MetricResult | null {
  const use = (a: Arm): { values: number[]; blocks: number } => {
    const s = a.sessions.filter((x) => x[metric] !== null)
    return { values: s.map((x) => x[metric] as number), blocks: s.reduce((t, x) => t + x.blocks, 0) }
  }
  const a = use(off)
  const b = use(on)
  if (a.values.length < 2 || b.values.length < 2) return null
  const { diff, ci95: ci, lower99 } = welch(a.values, b.values)
  const base = mean(a.values)
  const threshold = Math.max(MIN_RELATIVE_DIFF * Math.abs(base), MIN_FPS_DIFF)
  return {
    base,
    threshold,
    lower99,
    effect: {
      metric,
      diff: round(diff, 2),
      diffPercent: base !== 0 ? round((diff / Math.abs(base)) * 100, 1) : null,
      ci95: [round(ci[0], 2), round(ci[1], 2)],
      sessionsOn: b.values.length,
      sessionsOff: a.values.length,
      blocksOn: b.blocks,
      blocksOff: a.blocks
    }
  }
}

const sizes = (on: Arm, off: Arm): string => t('tune.decide.sizes', { on: String(on.sessions.length), off: String(off.sessions.length) })
const metricName = (m: 'fps1Low' | 'fpsAvg'): string => (m === 'fps1Low' ? t('tune.effect.metric.fps1Low') : t('tune.effect.metric.fpsAvg'))

/**
 * keep     the 95% interval of (on minus off) is above zero, the gain is at least 2% and 1 fps on the
 *          1% low (primary) or the average FPS, and the other number did not drop by more than 3%;
 * drop     a gain worth having is ruled out (the whole interval is below the 2% / 1 fps floor), or one
 *          number rose while the other fell: "no clear difference" / "worse";
 * continue not enough data yet (fewer than the minimum blocks or sessions per arm) or the interval is
 *          still too wide to rule a gain out or in;
 * inconclusive  the maximum number of sessions is reached without a verdict: leave off.
 */
export function decide(on: Arm, off: Arm, o: DecideOptions): Decision {
  const n = Math.min(on.sessions.length, off.sessions.length)
  const m1 = measure('fps1Low', on, off)
  const m2 = measure('fpsAvg', on, off)
  const primary = m1 ?? m2
  const blocksOk = (m: MetricResult | null): boolean => m !== null && m.effect.blocksOn >= o.minBlocks && m.effect.blocksOff >= o.minBlocks
  const enough = n >= MIN_SESSIONS_PER_ARM && (blocksOk(m1) || blocksOk(m2))
  const atMax = on.sessions.length >= o.maxSessionsPerArm && off.sessions.length >= o.maxSessionsPerArm
  if (!enough || !primary) {
    if (atMax) return { state: 'inconclusive', reason: t('tune.decide.noData', { sizes: sizes(on, off) }), effect: primary?.effect ?? null }
    return { state: 'continue', reason: t('tune.decide.needs', { sessions: String(MIN_SESSIONS_PER_ARM), blocks: String(o.minBlocks), sizes: sizes(on, off) }), effect: primary?.effect ?? null }
  }
  const qualifies = (m: MetricResult | null): boolean => m !== null && blocksOk(m) && m.effect.ci95[0] > 0 && m.lower99 > 0 && m.effect.diff >= m.threshold
  const regressed = (m: MetricResult | null): boolean => m !== null && m.effect.diff < -REGRESSION_TOLERANCE * Math.abs(m.base)
  if (qualifies(m1) || qualifies(m2)) {
    const win = (qualifies(m1) ? m1 : m2) as MetricResult
    const other = win === m1 ? m2 : m1
    if (regressed(other)) {
      return {
        state: 'drop',
        reason: t('tune.decide.regressed', { metric: metricName(win.effect.metric), pct: fmt().percent(REGRESSION_TOLERANCE * 100), sizes: sizes(on, off) }),
        effect: win.effect
      }
    }
    return { state: 'keep', reason: t('tune.decide.keep'), effect: win.effect }
  }
  // A gain worth having is ruled out for every number we have: the upper end of the interval is below the floor.
  const measured = [m1, m2].filter((m): m is MetricResult => m !== null && blocksOk(m))
  const ruledOut = measured.length > 0 && measured.every((m) => m.effect.ci95[1] < m.threshold)
  if (ruledOut) {
    const p = measured[0] as MetricResult
    const worse = p.effect.ci95[1] < 0
    return {
      state: 'drop',
      reason: worse
        ? t('tune.decide.worse', { metric: metricName(p.effect.metric), sizes: sizes(on, off) })
        : t('tune.decide.noClear', { fps: fmt().number(round(p.threshold), { maximumFractionDigits: 1, useGrouping: false }), sizes: sizes(on, off) }),
      effect: p.effect
    }
  }
  if (atMax) {
    return { state: 'inconclusive', reason: t('tune.decide.maxReached', { sizes: sizes(on, off) }), effect: primary.effect }
  }
  return { state: 'continue', reason: t('tune.decide.tooWide', { sizes: sizes(on, off) }), effect: primary.effect }
}
