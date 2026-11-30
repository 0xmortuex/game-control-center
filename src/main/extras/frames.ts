/**
 * Records the frames of a running game for the play-session summary and the live frame-time
 * graph. Pure: no clock, no files. The controller feeds it the frame batches PresentMon reports
 * (the same ones the FPS numbers come from) and the overlay's sensor readings.
 *
 * Memory per swap chain is fixed: a histogram of frame times (0.25 ms bins up to 500 ms), so a
 * ten-hour session costs the same as a ten-minute one. The lows are read from the histogram, so
 * they are accurate to about 0.13 ms of frame time.
 */
import { MIN_FRAMES_LOW01, MIN_FRAMES_LOW1, MIN_SPIKE_MS, SPIKE_FACTOR } from '../../shared/frame-stats'
import type { SessionSummary } from '../../shared/sessions'
import { HIST_BINS, histBin, sharesFromCounts } from '../../shared/runcard' // runcard
// bottleneck: begin
import { boundSamples, classifyBottleneck, MAX_SAMPLES, throttleSeries, type BnSample } from '../../shared/bottleneck'
// throttle: begin
import { summarizeThrottle } from '../../shared/throttle'
import { t } from '../i18n'
// throttle: end
// bottleneck: end

export const BIN_MS = 0.25
export const MAX_BIN_MS = 500
const BIN_COUNT = MAX_BIN_MS / BIN_MS
/** A summary is only made from at least this many frames; fewer is "no frame data". */
export const MIN_SUMMARY_FRAMES = 30
/** The frame-time graph never receives more than this many frames per push. */
export const MAX_PENDING = 600
const MAX_STREAMS_PER_GAME = 6
/** The lag detective reads once a second; this bounds what it can have to look at. */
const MAX_LAG_FRAMES = 2000 // lag

export interface FrameBatch {
  pid: number
  swapChain: string
  frametimesMs: readonly number[]
}

export class FrameAccumulator {
  count = 0
  sumMs = 0
  maxMs = 0
  spikes = 0
  private ema: number | null = null
  private readonly hist = new Uint32Array(BIN_COUNT)
  private overflow = 0
  private overflowSumMs = 0
  /** Frames since the graph last asked, oldest first. */
  pending: number[] = []
  /** Frames since the lag detective last asked (bounded), oldest first. */
  lagFrames: number[] = [] // lag

  add(ms: number): void {
    // PresentMon never reports a non-positive or absurd frame time; one that does is not counted.
    if (!Number.isFinite(ms) || ms <= 0 || ms > 60_000) return
    if (this.ema !== null && this.count > 30 && ms > MIN_SPIKE_MS && ms > SPIKE_FACTOR * this.ema) this.spikes++
    this.ema = this.ema === null ? ms : this.ema * 0.95 + ms * 0.05
    this.count++
    this.sumMs += ms
    if (ms > this.maxMs) this.maxMs = ms
    if (ms >= MAX_BIN_MS) {
      this.overflow++
      this.overflowSumMs += ms
    } else {
      const i = Math.floor(ms / BIN_MS)
      this.hist[i] = (this.hist[i] ?? 0) + 1
    }
    this.pending.push(ms)
    if (this.pending.length > MAX_PENDING) this.pending.splice(0, this.pending.length - MAX_PENDING)
    this.lagFrames.push(ms) // lag
    if (this.lagFrames.length > MAX_LAG_FRAMES) this.lagFrames.splice(0, this.lagFrames.length - MAX_LAG_FRAMES) // lag
  }

  // runcard: begin
  /** Thousandths of the frames per Run Card bin (HIST_EDGES_MS), or null when nothing was counted. */
  compactHistogram(): number[] | null {
    const counts = new Array<number>(HIST_BINS).fill(0)
    for (let i = 0; i < BIN_COUNT; i++) {
      const c = this.hist[i] ?? 0
      if (c === 0) continue
      // The bin's mid-point decides the card bin; every card edge is a multiple of 0.25 ms.
      const idx = histBin(i * BIN_MS + BIN_MS / 2)
      counts[idx] = (counts[idx] ?? 0) + c
    }
    counts[HIST_BINS - 1] = (counts[HIST_BINS - 1] ?? 0) + this.overflow
    return sharesFromCounts(counts)
  }
  // runcard: end

  /** FPS of the mean of the slowest `fraction` of all frames seen (at least one frame). */
  low(fraction: number): number | null {
    if (this.count === 0) return null
    const want = Math.max(1, Math.ceil(this.count * fraction))
    let taken = 0
    let sum = 0
    if (this.overflow > 0) {
      const n = Math.min(this.overflow, want)
      // The overflow frames are the slowest; their own mean stands for the ones taken.
      sum += (this.overflowSumMs / this.overflow) * n
      taken += n
    }
    for (let i = BIN_COUNT - 1; i >= 0 && taken < want; i--) {
      const c = this.hist[i] ?? 0
      if (c === 0) continue
      const n = Math.min(c, want - taken)
      sum += (i * BIN_MS + BIN_MS / 2) * n
      taken += n
    }
    const mean = sum / taken
    return mean > 0 ? 1000 / mean : null
  }
}

interface GameRun {
  streams: Map<string, FrameAccumulator>
  cpuSum: number
  cpuN: number
  gpuSum: number
  gpuN: number
  // bottleneck: begin
  samples: BnSample[]
  // bottleneck: end
}

function newRun(): GameRun {
  return { streams: new Map(), cpuSum: 0, cpuN: 0, gpuSum: 0, gpuN: 0, samples: [] }
}

/** The game's own swap chain is the one that presented the most frames (launchers and overlays present few). */
function dominant(run: GameRun): FrameAccumulator | null {
  let best: FrameAccumulator | null = null
  for (const acc of run.streams.values()) if (best === null || acc.count > best.count) best = acc
  return best
}

export class FrameCollector {
  private readonly runs = new Map<string, GameRun>()

  // bottleneck: begin
  constructor(private readonly logicalCores: number | null = null) {}
  // bottleneck: end

  /** A game started: forget what an earlier run of the same program left. */
  begin(exe: string): void {
    this.runs.set(exe.toLowerCase(), newRun())
  }

  onFrames(exe: string, streams: readonly FrameBatch[]): void {
    const key = exe.toLowerCase()
    let run = this.runs.get(key)
    if (!run) {
      run = newRun()
      this.runs.set(key, run)
    }
    for (const s of streams) {
      const id = `${s.pid}:${s.swapChain}`
      let acc = run.streams.get(id)
      if (!acc) {
        if (run.streams.size >= MAX_STREAMS_PER_GAME) {
          // Drop the quietest stream to make room, never the busiest.
          let quiet: string | null = null
          let quietCount = Infinity
          for (const [k, a] of run.streams) {
            if (a.count < quietCount) {
              quiet = k
              quietCount = a.count
            }
          }
          if (quiet !== null) run.streams.delete(quiet)
        }
        acc = new FrameAccumulator()
        run.streams.set(id, acc)
      }
      for (const ms of s.frametimesMs) acc.add(ms)
    }
  }

  /** Load readings (percent) for every game that has a run; null readings are skipped. */
  onSensors(exes: readonly string[], cpuLoad: number | null, gpuLoad: number | null): void {
    for (const exe of exes) {
      const run = this.runs.get(exe.toLowerCase())
      if (!run) continue
      if (cpuLoad !== null && Number.isFinite(cpuLoad)) {
        run.cpuSum += Math.min(100, Math.max(0, cpuLoad))
        run.cpuN++
      }
      if (gpuLoad !== null && Number.isFinite(gpuLoad)) {
        run.gpuSum += Math.min(100, Math.max(0, gpuLoad))
        run.gpuN++
      }
    }
  }

  // bottleneck: begin
  /**
   * One second of system readings for the Bottleneck coach, with the frames that arrived in it
   * (what drainRecent returned). Readings that were not available stay null, never zero.
   */
  onSystem(exes: readonly string[], tick: BnTick, frametimesMs: readonly number[]): void {
    const sample = toSample(tick, frametimesMs)
    for (const exe of exes) {
      const run = this.runs.get(exe.toLowerCase())
      if (!run) continue
      run.samples.push(sample)
      if (run.samples.length > MAX_SAMPLES) run.samples = boundSamples(run.samples)
    }
  }
  // bottleneck: end

  /** Frames since the last call from the game's own swap chain, for the live graph. Empty when there are none. */
  drainRecent(exes: readonly string[]): number[] {
    for (const exe of exes) {
      const run = this.runs.get(exe.toLowerCase())
      if (!run) continue
      const main = dominant(run)
      const out = main ? main.pending : []
      for (const acc of run.streams.values()) acc.pending = []
      if (out.length > 0) return out
    }
    return []
  }

  // lag: begin
  /**
   * The longest and the middle frame time of the game's own swap chain since the previous call (the
   * lag detective reads this once a second), or null when no frames came. Does not touch the graph's
   * or the summary's data.
   */
  lagTake(exe: string): { maxMs: number; medianMs: number } | null {
    const run = this.runs.get(exe.toLowerCase())
    if (!run) return null
    const main = dominant(run)
    const frames = main ? main.lagFrames : []
    const result = (() => {
      if (frames.length === 0) return null
      const sorted = [...frames].sort((a, b) => a - b)
      const mid = Math.floor(sorted.length / 2)
      const medianMs = sorted.length % 2 === 1 ? (sorted[mid] as number) : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2
      return { maxMs: sorted[sorted.length - 1] as number, medianMs }
    })()
    for (const acc of run.streams.values()) acc.lagFrames = []
    return result
  }
  // lag: end

  /** The summary of a finished run, or null when there was no usable frame data. The run is forgotten. */
  take(exe: string): SessionSummary | null {
    const key = exe.toLowerCase()
    const run = this.runs.get(key)
    this.runs.delete(key)
    if (!run) return null
    const main = dominant(run)
    if (!main || main.count < MIN_SUMMARY_FRAMES) return null
    const avg = main.sumMs > 0 ? (1000 * main.count) / main.sumMs : null
    const round = (v: number | null): number | null => (v === null ? null : Math.round(v * 10) / 10)
    const histogram = main.compactHistogram() // runcard
    return {
      frames: main.count,
      avgFps: round(avg),
      low1Fps: main.count >= MIN_FRAMES_LOW1 ? round(main.low(0.01)) : null,
      low01Fps: main.count >= MIN_FRAMES_LOW01 ? round(main.low(0.001)) : null,
      spikes: main.spikes,
      maxFrametimeMs: round(main.maxMs),
      avgCpuLoad: run.cpuN > 0 ? round(run.cpuSum / run.cpuN) : null,
      avgGpuLoad: run.gpuN > 0 ? round(run.gpuSum / run.gpuN) : null,
      bottleneck: classifyBottleneck(run.samples, { logicalCores: this.logicalCores }), // bottleneck
      throttle: summarizeThrottle(throttleSeries(run.samples), t), // throttle

      ...(histogram ? { histogram } : {}) // runcard
    }
  }
}

// bottleneck: begin
/** The readings of one second, before the frames of that second are added. */
export type BnTick = Omit<BnSample, 'w' | 'frames' | 'meanMs' | 'p99Ms' | 'cv'>

function toSample(tick: BnTick, frametimesMs: readonly number[]): BnSample {
  const ft = frametimesMs.filter((v) => Number.isFinite(v) && v > 0 && v <= 60_000)
  if (ft.length === 0) return { ...tick, w: 1, frames: 0, meanMs: null, p99Ms: null, cv: null }
  const mean = ft.reduce((a, b) => a + b, 0) / ft.length
  const sorted = [...ft].sort((a, b) => a - b)
  const p99 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99))] as number
  const variance = ft.reduce((a, b) => a + (b - mean) * (b - mean), 0) / ft.length
  return { ...tick, w: 1, frames: ft.length, meanMs: mean, p99Ms: p99, cv: mean > 0 ? Math.sqrt(variance) / mean : null }
}
// bottleneck: end

/** Safe-mode demo only (GCC_FRAMES_FIXTURE=1): the program name the made-up frames belong to. */
export const FRAMES_FIXTURE_EXE = 'gcc-frames-fixture.exe'

/** About one second of made-up frames for push number `n`: 6 to 9 ms frames with a slow one now and then. */
export function syntheticFrames(n: number): number[] {
  const out: number[] = []
  for (let i = 0; i < 120; i++) {
    const k = n * 120 + i
    let ms = 6 + ((k * 7919) % 31) / 10
    if (k % 97 === 0) ms = 42 + (k % 5) * 6
    out.push(ms)
  }
  return out
}
