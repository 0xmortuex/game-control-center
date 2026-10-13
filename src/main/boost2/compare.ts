/**
 * The A/B measurement: a recorder that turns the per-second readings into 10-second block means,
 * and the statistics that compare "boost off" runs with "boost on" runs.
 *
 * The rules are written so the page cannot claim more than the numbers support:
 *  - the arm of a run (on/off) is what the app was actually doing, not what was clicked;
 *  - blocks, not single seconds, are the sample (neighbouring seconds are not independent);
 *  - an arm needs at least MIN_BLOCKS blocks (60 s) before any verdict;
 *  - "better" or "worse" needs the 95% interval to exclude zero AND a difference of at least
 *    2% (and 1 fps for frame rates). Everything else is "no clear difference".
 */
import {
  BLOCK_SECONDS,
  COMPARE_METRICS,
  type CompareMetric,
  type CompareResult,
  type CompareRun,
  type CompareVerdict,
  type MetricComparison,
  type TweakId
} from '../../shared/boost2'

export const MIN_BLOCKS = 6
export const MIN_RELATIVE_DIFF = 0.02
export const MIN_FPS_DIFF = 1

export const CAVEAT =
  'Frame rates move from run to run (the scene you are in, background tasks, temperature). Two runs can differ by several percent with nothing changed. Repeat each side at least twice in the same place and read small differences as noise.'

export interface Reading {
  fpsAvg: number | null
  fps1Low: number | null
  fps01Low: number | null
  cpuLoad: number | null
  gpuLoad: number | null
}

const METRIC_TITLE: Record<CompareMetric, string> = {
  fpsAvg: 'Average FPS',
  fps1Low: '1% low FPS',
  fps01Low: '0.1% low FPS',
  cpuLoad: 'CPU load',
  gpuLoad: 'GPU load'
}
export const metricTitle = (m: CompareMetric): string => METRIC_TITLE[m]
const isFps = (m: CompareMetric): boolean => m === 'fpsAvg' || m === 'fps1Low' || m === 'fps01Low'

// ---- recorder ----------------------------------------------------------------------------------

export interface RecorderStart {
  runId: string
  gameId: string
  gameName: string
  seconds: number
  boostOn: boolean
  applied: TweakId[]
}

export type PushResult =
  | { state: 'recording' }
  | { state: 'finished'; run: CompareRun }
  | { state: 'discarded'; reason: string }

/** Collects readings (at most one per second) and builds the stored run. */
export class CompareRecorder {
  private readings: Reading[] = []
  private startedAtMs = 0
  private lastMs = 0
  private cfg: RecorderStart | null = null

  constructor(private readonly now: () => number) {}

  get active(): boolean {
    return this.cfg !== null
  }
  get config(): RecorderStart | null {
    return this.cfg
  }
  get count(): number {
    return this.readings.length
  }
  get fpsCount(): number {
    return this.readings.filter((r) => r.fpsAvg !== null).length
  }
  get elapsedSeconds(): number {
    return this.cfg ? Math.floor((this.now() - this.startedAtMs) / 1000) : 0
  }

  start(cfg: RecorderStart): void {
    if (this.cfg) throw new Error('A measurement is already running; stop it first.')
    this.cfg = cfg
    this.readings = []
    this.startedAtMs = this.now()
    this.lastMs = 0
  }

  /** boostOn is what the app is doing right now; a change during the run throws the run away. */
  push(r: Reading, boostOn: boolean): PushResult {
    const cfg = this.cfg
    if (!cfg) return { state: 'discarded', reason: 'No measurement is running.' }
    if (boostOn !== cfg.boostOn) {
      this.cfg = null
      return { state: 'discarded', reason: 'The boost was switched on or off during the measurement, so the run was thrown away: it would not be a fair "on" or "off" sample.' }
    }
    const t = this.now()
    const hasAny = r.fpsAvg !== null || r.fps1Low !== null || r.fps01Low !== null || r.cpuLoad !== null || r.gpuLoad !== null
    if (hasAny && t - this.lastMs >= 900) {
      this.readings.push(r)
      this.lastMs = t
    }
    if (t - this.startedAtMs >= cfg.seconds * 1000) return { state: 'finished', run: this.finish() }
    return { state: 'recording' }
  }

  /** Stop now and keep what was recorded (null when there were no readings). */
  stop(): CompareRun | null {
    if (!this.cfg) return null
    return this.readings.length === 0 ? (this.cfg = null) : this.finish()
  }

  cancel(): void {
    this.cfg = null
    this.readings = []
  }

  private finish(): CompareRun {
    const cfg = this.cfg as RecorderStart
    const run = buildRun(cfg, new Date(this.startedAtMs).toISOString(), this.readings)
    this.cfg = null
    this.readings = []
    return run
  }
}

export function buildRun(cfg: RecorderStart, startedAt: string, readings: readonly Reading[]): CompareRun {
  const blocks = {} as Record<CompareMetric, number[]>
  const counts = {} as Record<CompareMetric, number>
  for (const m of COMPARE_METRICS) {
    const values = readings.map((r) => r[m]).filter((v): v is number => v !== null && Number.isFinite(v))
    counts[m] = values.length
    const out: number[] = []
    for (let i = 0; i + BLOCK_SECONDS <= values.length; i += BLOCK_SECONDS) {
      const slice = values.slice(i, i + BLOCK_SECONDS)
      out.push(slice.reduce((a, b) => a + b, 0) / slice.length)
    }
    blocks[m] = out
  }
  return {
    id: cfg.runId,
    gameId: cfg.gameId,
    gameName: cfg.gameName,
    startedAt,
    seconds: readings.length,
    boostOn: cfg.boostOn,
    applied: cfg.applied,
    fpsSource: counts.fpsAvg > 0,
    blocks: { fpsAvg: blocks.fpsAvg, fps1Low: blocks.fps1Low, fps01Low: blocks.fps01Low, cpuLoad: blocks.cpuLoad, gpuLoad: blocks.gpuLoad },
    counts: { fpsAvg: counts.fpsAvg, fps1Low: counts.fps1Low, fps01Low: counts.fps01Low, cpuLoad: counts.cpuLoad, gpuLoad: counts.gpuLoad }
  }
}

// ---- statistics ------------------------------------------------------------------------------------

/** Two-sided 95% Student t critical values for df 1..30; the normal 1.96 beyond. */
const T95 = [12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.16, 2.145, 2.131, 2.12, 2.11, 2.101, 2.093, 2.086, 2.08, 2.074, 2.069, 2.064, 2.06, 2.056, 2.052, 2.048, 2.045, 2.042]
export function tCritical95(df: number): number {
  if (!Number.isFinite(df) || df < 1) return T95[0] as number
  const d = Math.floor(df)
  return d > 30 ? 1.96 : (T95[d - 1] as number)
}

export function mean(xs: readonly number[]): number {
  return xs.reduce((a, b) => a + b, 0) / xs.length
}

/** Sample variance (n - 1). */
export function variance(xs: readonly number[]): number {
  if (xs.length < 2) return 0
  const m = mean(xs)
  return xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1)
}

/** Welch's interval for mean(b) - mean(a). */
export function welchDiff(a: readonly number[], b: readonly number[]): { diff: number; ci: [number, number] } {
  const diff = mean(b) - mean(a)
  const va = variance(a) / a.length
  const vb = variance(b) / b.length
  const se = Math.sqrt(va + vb)
  if (se === 0) return { diff, ci: [diff, diff] }
  const df = (va + vb) ** 2 / ((va * va) / (a.length - 1) + (vb * vb) / (b.length - 1))
  const half = tCritical95(df) * se
  return { diff, ci: [diff - half, diff + half] }
}

const round = (n: number, d = 1): number => Math.round(n * 10 ** d) / 10 ** d

function compareMetric(metric: CompareMetric, runsA: readonly CompareRun[], runsB: readonly CompareRun[]): MetricComparison {
  const blocksA = runsA.flatMap((r) => r.blocks[metric])
  const blocksB = runsB.flatMap((r) => r.blocks[metric])
  const secA = runsA.reduce((s, r) => s + r.counts[metric], 0)
  const secB = runsB.reduce((s, r) => s + r.counts[metric], 0)
  const arm = (blocks: number[], seconds: number, runs: readonly CompareRun[]): MetricComparison['a'] => ({
    mean: blocks.length > 0 ? mean(blocks) : null,
    blocks: blocks.length,
    seconds,
    runs: runs.filter((r) => r.counts[metric] > 0).length
  })
  const a = arm(blocksA, secA, runsA)
  const b = arm(blocksB, secB, runsB)
  const title = METRIC_TITLE[metric]
  const base = { metric, a, b, diff: null, diffPercent: null, ci95: null } as const
  if (secA === 0 && secB === 0) {
    const text = isFps(metric)
      ? `${title}: no readings yet. There is no FPS source for these runs (turn the stats overlay on for the game; FPS needs PresentMon and the admin helper).`
      : `${title}: no readings yet.`
    return { ...base, verdict: 'no-data', text }
  }
  if (blocksA.length < MIN_BLOCKS || blocksB.length < MIN_BLOCKS) {
    return {
      ...base,
      verdict: 'not-enough-data',
      text: `${title}: not enough data to say anything. Each side needs at least ${MIN_BLOCKS * BLOCK_SECONDS} seconds of readings (now: boost off ${secA} s, boost on ${secB} s).`
    }
  }
  const { diff, ci } = welchDiff(blocksA, blocksB)
  const meanA = a.mean as number
  const pct = meanA !== 0 ? (diff / Math.abs(meanA)) * 100 : null
  const excludesZero = ci[0] > 0 || ci[1] < 0
  const bigEnough = Math.abs(diff) >= MIN_RELATIVE_DIFF * Math.abs(meanA) && (!isFps(metric) || Math.abs(diff) >= MIN_FPS_DIFF)
  let verdict: CompareVerdict = 'no-clear-difference'
  if (excludesZero && bigEnough) verdict = diff > 0 === isFps(metric) ? 'better' : 'worse'
  const unit = isFps(metric) ? 'fps' : 'points'
  const sizes = `boost off ${a.blocks} blocks (${secA} s), boost on ${b.blocks} blocks (${secB} s)`
  const range = `95% range ${round(ci[0])} to ${round(ci[1])} ${unit}`
  let text: string
  if (!isFps(metric)) {
    text = `${title}: ${round(a.mean as number)}% off, ${round(b.mean as number)}% on (${diff >= 0 ? '+' : ''}${round(diff)} ${unit}); information only, a lower load is not "better" by itself. ${sizes}.`
  } else if (verdict === 'no-clear-difference') {
    text = `${title}: ${round(meanA)} off, ${round(b.mean as number)} on (${diff >= 0 ? '+' : ''}${round(diff)} ${unit}, ${range}). No clear difference: it is within the noise. ${sizes}.`
  } else {
    text = `${title}: ${round(meanA)} off, ${round(b.mean as number)} on (${diff >= 0 ? '+' : ''}${round(diff)} ${unit}, ${pct === null ? '' : `${diff >= 0 ? '+' : ''}${round(pct)}%, `}${range}). ${verdict === 'better' ? 'Higher with the boost on' : 'Lower with the boost on'} in these runs. ${sizes}.`
  }
  return { ...base, diff: round(diff, 2), diffPercent: pct === null ? null : round(pct, 1), ci95: [round(ci[0], 2), round(ci[1], 2)], verdict, text }
}

export function compareRuns(gameId: string, runs: readonly CompareRun[]): CompareResult {
  const mine = runs.filter((r) => r.gameId === gameId)
  const off = mine.filter((r) => !r.boostOn)
  const on = mine.filter((r) => r.boostOn)
  return {
    gameId,
    runsA: off.length,
    runsB: on.length,
    metrics: COMPARE_METRICS.map((m) => compareMetric(m, off, on)),
    caveat: CAVEAT
  }
}
