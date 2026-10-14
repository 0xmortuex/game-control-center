/**
 * Bottleneck coach, part 1: what limited a game. A pure classifier over one-second samples of a
 * play session (frames, CPU, GPU, memory, disk, temperatures, ping) and the stored verdict shape.
 * No clock, no files, no Electron: the main process feeds it samples, tests feed it synthetic ones.
 *
 * Honesty rules the classifier keeps:
 *  - It only calls a limit when most of the steady-state time points at it AND the readings that
 *    would contradict it are not present. Mixed or thin data is "unclear", never a guess.
 *  - A reading that was not available is never treated as zero. What was missing is recorded
 *    (`missing`) so the page can say exactly what to enable.
 *  - Menus, loading screens and idle time are dropped before anything is counted.
 *  - "Network-bound" only describes the connection; it makes no claim about FPS.
 */
import { z } from 'zod'
// throttle: begin
import { classifyThrottle, mergeReadings, type ThCore, type ThReading, type ThSecond } from './throttle'
// throttle: end

// bottleneck: begin

export const BOTTLENECK_KINDS = [
  'gpu-bound',
  'cpu-main-thread',
  'cpu-wide',
  'memory-pressure',
  'frame-cap',
  'thermal',
  'disk-stalls',
  'network',
  'unclear'
] as const
export type BottleneckKind = (typeof BOTTLENECK_KINDS)[number]

export const MISSING_CODES = ['frames', 'gpu-load', 'cpu-load', 'cpu-core', 'ram', 'disk', 'clocks', 'temps', 'ping', 'too-short', 'refresh'] as const
export type MissingCode = (typeof MISSING_CODES)[number]

export const CONFIDENCE_LEVELS = ['high', 'medium', 'low'] as const
export type ConfidenceLevel = (typeof CONFIDENCE_LEVELS)[number]

/** Most one-second samples kept per run; beyond this adjacent samples are merged (2x coarser). */
export const MAX_SAMPLES = 3600
/** The first seconds of a run are loading, whatever the numbers say. */
export const WARMUP_SEC = 20
/** Less steady-state time than this is not enough to say anything. */
export const MIN_ACTIVE_SEC = 60
/** Full confidence needs this much steady-state time. */
export const FULL_CONFIDENCE_SEC = 300

export const GPU_BOUND_LOAD = 93
export const GPU_IDLE_LOAD = 80
export const CORE_NEAR_MAX = 92
export const CPU_WIDE_TOTAL = 85
export const CPU_MODERATE_TOTAL = 75
export const RAM_LOW_FREE_PCT = 8
export const COMMIT_HIGH_PCT = 92
export const DISK_BUSY_PCT = 85
export const GPU_HOT_C = 80
export const GPU_CLOCK_DROP = 0.85
export const CPU_AT_LIMIT_C = 98
export const PING_BAD_MS = 80
export const PING_SPIKE_MS = 150
/** Frame rates games are commonly capped to (refresh rates and their halves/thirds). */
export const COMMON_CAPS = [24, 30, 40, 45, 48, 50, 60, 72, 75, 90, 100, 120, 144, 165, 180, 240] as const

/** One sample covers `w` seconds (1 until samples were merged). Null = that reading was not available. */
export interface BnSample {
  w: number
  frames: number
  meanMs: number | null
  /** Slowest 1% of the frames in this interval, ms. */
  p99Ms: number | null
  /** Coefficient of variation of the frame times in this interval. */
  cv: number | null
  cpu: number | null
  maxCore: number | null
  gpu: number | null
  /** Available physical memory, percent of the total. */
  ramFreePct: number | null
  commitPct: number | null
  disk: number | null
  gpuTemp: number | null
  cpuTemp: number | null
  clockMhz: number | null
  clockMaxMhz: number | null
  ping: number | null
  // throttle: begin (the richer readings the throttle explainer uses; absent on older samples)
  thr?: ThReading | null
  // throttle: end
}

export interface BnContext {
  /** Logical processors; lets total CPU be compared with "one busy thread" when per-core data is missing. */
  logicalCores: number | null
}

/** The numbers that led to the verdict. Everything is nullable and bounded. */
export const evidenceSchema = z
  .object({
    fpsAvg: z.number().min(0).max(100000).nullable(),
    gpuAvg: z.number().min(0).max(100).nullable(),
    /** Seconds with GPU load at or above the bound threshold. */
    gpuHighSec: z.number().int().min(0).max(1000000),
    cpuAvg: z.number().min(0).max(100).nullable(),
    maxCoreAvg: z.number().min(0).max(100).nullable(),
    maxCoreP95: z.number().min(0).max(100).nullable(),
    ramFreeMinPct: z.number().min(0).max(100).nullable(),
    commitMaxPct: z.number().min(0).max(1000).nullable(),
    diskAvg: z.number().min(0).max(100).nullable(),
    diskP95: z.number().min(0).max(100).nullable(),
    gpuTempMax: z.number().min(0).max(200).nullable(),
    cpuTempMax: z.number().min(0).max(200).nullable(),
    /** Lowest GPU clock as a share of its maximum, 0..1. */
    clockRatioMin: z.number().min(0).max(2).nullable(),
    frametimeCv: z.number().min(0).max(100).nullable(),
    /** Seconds that had a frame spike; of those, seconds with the disk busy. */
    spikeSec: z.number().int().min(0).max(1000000),
    spikeDiskSec: z.number().int().min(0).max(1000000),
    pingAvg: z.number().min(0).max(100000).nullable(),
    pingP95: z.number().min(0).max(100000).nullable(),
    /** The frame rate the frame times sat at when the run looked capped. */
    capFps: z.number().min(0).max(10000).nullable()
  })
  .strict()
export type BottleneckEvidence = z.infer<typeof evidenceSchema>

export const verdictSchema = z
  .object({
    /** Verdict format version. */
    v: z.literal(1),
    kind: z.enum(BOTTLENECK_KINDS),
    /** 0..1 */
    confidence: z.number().min(0).max(1),
    level: z.enum(CONFIDENCE_LEVELS),
    /** Seconds of steady-state play the verdict is based on, and of the whole run. */
    activeSec: z.number().int().min(0).max(1000000),
    totalSec: z.number().int().min(0).max(1000000),
    evidence: evidenceSchema,
    /** The next most likely limit when it was close, else null. */
    secondary: z.enum(BOTTLENECK_KINDS).nullable(),
    /** True when a per-core reading was missing and "one busy thread" was inferred from the total. */
    inferred: z.boolean(),
    missing: z.array(z.enum(MISSING_CODES)).max(MISSING_CODES.length)
  })
  .strict()
export type BottleneckVerdict = z.infer<typeof verdictSchema>

// ---- helpers --------------------------------------------------------------------------------

function wmean(items: readonly { v: number; w: number }[]): number | null {
  let sum = 0
  let w = 0
  for (const i of items) {
    sum += i.v * i.w
    w += i.w
  }
  return w > 0 ? sum / w : null
}

/** Weighted percentile (0..1) of the values. */
function wpercentile(items: readonly { v: number; w: number }[], p: number): number | null {
  if (items.length === 0) return null
  const sorted = [...items].sort((a, b) => a.v - b.v)
  const total = sorted.reduce((a, i) => a + i.w, 0)
  let acc = 0
  for (const i of sorted) {
    acc += i.w
    if (acc >= total * p) return i.v
  }
  return (sorted[sorted.length - 1] as { v: number }).v
}

const r1 = (v: number | null): number | null => (v === null ? null : Math.round(v * 10) / 10)
const r2 = (v: number | null): number | null => (v === null ? null : Math.round(v * 100) / 100)
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v))

export function clockRatio(s: BnSample): number | null {
  return s.clockMhz !== null && s.clockMaxMhz !== null && s.clockMaxMhz > 0 ? s.clockMhz / s.clockMaxMhz : null
}

/** The frame rate of a sample (frames over the seconds it covers). */
export function sampleFps(s: BnSample): number | null {
  return s.w > 0 && s.frames > 0 ? s.frames / s.w : null
}

/** Merge adjacent samples pairwise so a long run stays bounded; spikes and peaks are kept (max), loads averaged. */
export function mergeSamples(a: BnSample, b: BnSample): BnSample {
  const w = a.w + b.w
  const avg = (x: number | null, y: number | null): number | null => (x === null ? y : y === null ? x : (x * a.w + y * b.w) / w)
  const max = (x: number | null, y: number | null): number | null => (x === null ? y : y === null ? x : Math.max(x, y))
  const min = (x: number | null, y: number | null): number | null => (x === null ? y : y === null ? x : Math.min(x, y))
  return {
    w,
    frames: a.frames + b.frames,
    meanMs: avg(a.meanMs, b.meanMs),
    p99Ms: max(a.p99Ms, b.p99Ms),
    cv: avg(a.cv, b.cv),
    cpu: avg(a.cpu, b.cpu),
    maxCore: avg(a.maxCore, b.maxCore),
    gpu: avg(a.gpu, b.gpu),
    ramFreePct: min(a.ramFreePct, b.ramFreePct),
    commitPct: max(a.commitPct, b.commitPct),
    disk: avg(a.disk, b.disk),
    gpuTemp: max(a.gpuTemp, b.gpuTemp),
    cpuTemp: max(a.cpuTemp, b.cpuTemp),
    clockMhz: min(a.clockMhz, b.clockMhz),
    clockMaxMhz: max(a.clockMaxMhz, b.clockMaxMhz),
    ping: max(a.ping, b.ping),
    thr: mergeReadings(a.thr, b.thr) // throttle
  }
}

// throttle: begin
/** The readings the throttle explainer takes from a coach sample. */
export function throttleCore(s: BnSample): ThCore {
  return { gpuLoad: s.gpu, cpuLoad: s.cpu, gpuTemp: s.gpuTemp, cpuTemp: s.cpuTemp, clock: s.clockMhz, clockMax: s.clockMaxMhz }
}

/** The run as seconds for the throttle summary; `play` marks the same steady-state seconds the verdict uses. */
export function throttleSeries(samples: readonly BnSample[]): ThSecond[] {
  const steady = new Set<BnSample>(steadyStateSamples(samples))
  return samples.map((s) => ({ w: s.w, play: steady.has(s), core: throttleCore(s), thr: s.thr ?? null }))
}
// throttle: end

/** Keep at most MAX_SAMPLES by merging neighbours; returns a new array when it had to. */
export function boundSamples(samples: BnSample[]): BnSample[] {
  if (samples.length <= MAX_SAMPLES) return samples
  const out: BnSample[] = []
  for (let i = 0; i + 1 < samples.length; i += 2) out.push(mergeSamples(samples[i] as BnSample, samples[i + 1] as BnSample))
  if (samples.length % 2 === 1) out.push(samples[samples.length - 1] as BnSample)
  return out
}

// ---- which seconds count --------------------------------------------------------------------

/** A menu, a launcher or an idle game: low load on everything that was read. */
function isMenuLike(s: BnSample): boolean {
  const gpuLow = s.gpu === null || s.gpu < 25
  const cpuLow = s.cpu === null || s.cpu < 25
  const coreLow = s.maxCore === null || s.maxCore < 45
  // With nothing read at all there is nothing to call a menu; the frame rate alone decides below.
  const anyRead = s.gpu !== null || s.cpu !== null || s.maxCore !== null
  return anyRead && gpuLow && cpuLow && coreLow
}

/** Seconds that are real play: frames flowing at a playable rate, not a menu, after the warm-up. */
export function steadyStateSamples(samples: readonly BnSample[]): BnSample[] {
  const out: BnSample[] = []
  let t = 0
  for (const s of samples) {
    const start = t
    t += s.w
    if (start < WARMUP_SEC) continue
    const fps = sampleFps(s)
    if (fps === null || fps < 10) continue // loading, a black screen, or the game not presenting
    if (isMenuLike(s)) continue
    out.push(s)
  }
  return out
}

// ---- per-second labels ----------------------------------------------------------------------

type Label = 'thermal' | 'memory-pressure' | 'frame-cap' | 'gpu-bound' | 'cpu-wide' | 'cpu-main-thread' | 'balanced' | 'none'

function nearCap(fps: number): number | null {
  for (const c of COMMON_CAPS) if (Math.abs(fps - c) <= c * 0.015) return c
  return null
}

function hasCoreData(samples: readonly BnSample[]): boolean {
  return samples.some((s) => s.maxCore !== null)
}

function label(s: BnSample, ctx: BnContext, coreData: boolean): { label: Label; inferred: boolean } {
  // throttle: begin (one explainer decides heat and power limits: reported reasons first, clocks + temperature otherwise)
  const th = classifyThrottle(throttleCore(s), s.thr)
  if (th.limiting && (th.kind === 'thermal' || th.kind === 'power-limit')) return { label: 'thermal', inferred: false }
  // throttle: end
  if ((s.ramFreePct !== null && s.ramFreePct < RAM_LOW_FREE_PCT) || (s.commitPct !== null && s.commitPct > COMMIT_HIGH_PCT)) {
    return { label: 'memory-pressure', inferred: false }
  }
  // Frame cap: flat frame times sitting on a common refresh multiple while nothing is saturated.
  const fps = sampleFps(s)
  const flat = s.cv !== null && s.cv < 0.08
  const gpuFree = s.gpu === null || s.gpu < 90
  const cpuFree = (s.maxCore === null || s.maxCore < 85) && (s.cpu === null || s.cpu < 85)
  if (fps !== null && flat && gpuFree && cpuFree && nearCap(fps) !== null) return { label: 'frame-cap', inferred: false }
  if (s.gpu !== null && s.gpu >= GPU_BOUND_LOAD) {
    const headroom = (s.maxCore === null || s.maxCore < CORE_NEAR_MAX) && (s.cpu === null || s.cpu < CPU_WIDE_TOTAL)
    return { label: headroom ? 'gpu-bound' : 'balanced', inferred: false }
  }
  if (s.cpu !== null && s.cpu >= CPU_WIDE_TOTAL) return { label: 'cpu-wide', inferred: false }
  if (s.maxCore !== null && s.maxCore >= CORE_NEAR_MAX) {
    if (s.cpu !== null && s.cpu >= CPU_MODERATE_TOTAL) return { label: 'cpu-wide', inferred: false }
    if (s.gpu === null || s.gpu < GPU_IDLE_LOAD) return { label: 'cpu-main-thread', inferred: false }
    return { label: 'none', inferred: false }
  }
  // No per-core reading: one busy thread shows as a total near 1/cores while the GPU waits.
  if (!coreData && s.cpu !== null && s.gpu !== null && s.gpu < GPU_IDLE_LOAD && ctx.logicalCores !== null && ctx.logicalCores >= 2) {
    const oneThread = 100 / ctx.logicalCores
    if (s.cpu >= oneThread * 0.8 && s.cpu < 55) return { label: 'cpu-main-thread', inferred: true }
  }
  return { label: 'none', inferred: false }
}

// ---- the verdict ----------------------------------------------------------------------------

function levelOf(c: number): ConfidenceLevel {
  return c >= 0.75 ? 'high' : c >= 0.5 ? 'medium' : 'low'
}

function collectEvidence(all: readonly BnSample[], active: readonly BnSample[]): BottleneckEvidence {
  const num = (pick: (s: BnSample) => number | null, src: readonly BnSample[] = active): { v: number; w: number }[] => {
    const out: { v: number; w: number }[] = []
    for (const s of src) {
      const v = pick(s)
      if (v !== null) out.push({ v, w: s.w })
    }
    return out
  }
  const maxOf = (items: { v: number }[]): number | null => (items.length ? Math.max(...items.map((i) => i.v)) : null)
  const minOf = (items: { v: number }[]): number | null => (items.length ? Math.min(...items.map((i) => i.v)) : null)
  const frames = active.reduce((a, s) => a + s.frames, 0)
  const sec = active.reduce((a, s) => a + s.w, 0)
  const gpu = num((s) => s.gpu)
  const core = num((s) => s.maxCore)
  const disk = num((s) => s.disk)
  const ping = num((s) => s.ping)
  const spikes = active.filter((s) => s.p99Ms !== null && s.meanMs !== null && s.p99Ms > 40 && s.p99Ms > 3 * s.meanMs)
  const caps = active.map(sampleFps).filter((v): v is number => v !== null)
  const capFps = caps.length ? nearCap(caps.reduce((a, b) => a + b, 0) / caps.length) : null
  return {
    fpsAvg: sec > 0 && frames > 0 ? r1(frames / sec) : null,
    gpuAvg: r1(wmean(gpu)),
    gpuHighSec: Math.round(active.filter((s) => s.gpu !== null && s.gpu >= GPU_BOUND_LOAD).reduce((a, s) => a + s.w, 0)),
    cpuAvg: r1(wmean(num((s) => s.cpu))),
    maxCoreAvg: r1(wmean(core)),
    maxCoreP95: r1(wpercentile(core, 0.95)),
    ramFreeMinPct: r1(minOf(num((s) => s.ramFreePct, all))),
    commitMaxPct: r1(maxOf(num((s) => s.commitPct, all))),
    diskAvg: r1(wmean(disk)),
    diskP95: r1(wpercentile(disk, 0.95)),
    gpuTempMax: r1(maxOf(num((s) => s.gpuTemp, all))),
    cpuTempMax: r1(maxOf(num((s) => s.cpuTemp, all))),
    clockRatioMin: r2(minOf(num((s) => clockRatio(s), active))),
    frametimeCv: r2(wmean(num((s) => s.cv))),
    spikeSec: Math.round(spikes.reduce((a, s) => a + s.w, 0)),
    spikeDiskSec: Math.round(spikes.filter((s) => s.disk !== null && s.disk >= DISK_BUSY_PCT).reduce((a, s) => a + s.w, 0)),
    pingAvg: r1(wmean(ping)),
    pingP95: r1(wpercentile(ping, 0.95)),
    capFps
  }
}

function missingCodes(all: readonly BnSample[], active: readonly BnSample[], ctx: BnContext): MissingCode[] {
  const any = (pick: (s: BnSample) => number | null): boolean => all.some((s) => pick(s) !== null)
  const out: MissingCode[] = []
  if (active.length === 0 && !all.some((s) => s.frames > 0)) out.push('frames')
  if (!any((s) => s.gpu)) out.push('gpu-load')
  if (!any((s) => s.cpu)) out.push('cpu-load')
  if (!any((s) => s.maxCore)) out.push('cpu-core')
  if (!any((s) => s.ramFreePct)) out.push('ram')
  if (!any((s) => s.disk)) out.push('disk')
  if (!any((s) => clockRatio(s))) out.push('clocks')
  if (!any((s) => s.gpuTemp) && !any((s) => s.cpuTemp)) out.push('temps')
  if (!any((s) => s.ping)) out.push('ping')
  void ctx
  return out
}

function unclear(totalSec: number, activeSec: number, evidence: BottleneckEvidence, missing: MissingCode[], secondary: BottleneckKind | null, inferred = false): BottleneckVerdict {
  return { v: 1, kind: 'unclear', confidence: 0, level: 'low', activeSec: Math.round(activeSec), totalSec: Math.round(totalSec), evidence, secondary, inferred, missing }
}

/**
 * The verdict for a run, or null when there were no samples at all. Always returns a verdict (possibly
 * "unclear") when there are samples: unclear is an answer, with the reason in `missing` / the evidence.
 */
export function classifyBottleneck(samples: readonly BnSample[], ctx: BnContext): BottleneckVerdict | null {
  if (samples.length === 0) return null
  const totalSec = samples.reduce((a, s) => a + s.w, 0)
  const active = steadyStateSamples(samples)
  const activeSec = active.reduce((a, s) => a + s.w, 0)
  const evidence = collectEvidence(samples, active)
  const missing = missingCodes(samples, active, ctx)
  if (activeSec < MIN_ACTIVE_SEC) {
    return unclear(totalSec, activeSec, evidence, [...new Set<MissingCode>([...missing, 'too-short'])], null)
  }

  const coreData = hasCoreData(active)
  const weight = new Map<Label, number>()
  let inferredW = 0
  let mainW = 0
  for (const s of active) {
    const l = label(s, ctx, coreData)
    weight.set(l.label, (weight.get(l.label) ?? 0) + s.w)
    if (l.label === 'cpu-main-thread') {
      mainW += s.w
      if (l.inferred) inferredW += s.w
    }
  }
  const share = (l: Label): number => (weight.get(l) ?? 0) / activeSec
  const ranked = (['thermal', 'memory-pressure', 'frame-cap', 'gpu-bound', 'cpu-wide', 'cpu-main-thread'] as Label[])
    .map((l) => ({ l, s: share(l) }))
    .sort((a, b) => b.s - a.s)
  const top = ranked[0] as { l: Label; s: number }
  const second = ranked[1] as { l: Label; s: number }
  const durFactor = clamp(activeSec / FULL_CONFIDENCE_SEC, 0.6, 1)
  const kindOf = (l: Label): BottleneckKind => (l === 'balanced' || l === 'none' ? 'unclear' : l === 'cpu-main-thread' ? 'cpu-main-thread' : l)

  // Stutter from the disk outranks the average limit: spikes that line up with a busy disk.
  const spikeFloor = Math.max(5, activeSec * 0.02)
  if (evidence.spikeSec >= spikeFloor && evidence.spikeDiskSec >= spikeFloor * 0.8 && evidence.spikeDiskSec >= 0.6 * evidence.spikeSec) {
    const c = clamp(0.55 + 0.4 * (evidence.spikeDiskSec / evidence.spikeSec) - 0.1, 0.4, 0.9) * durFactor
    return { v: 1, kind: 'disk-stalls', confidence: r2(c) as number, level: levelOf(c), activeSec: Math.round(activeSec), totalSec: Math.round(totalSec), evidence, secondary: top.s >= 0.5 ? kindOf(top.l) : null, inferred: false, missing }
  }

  // Network: only when the connection was bad for a good part of the run and no hardware limit is clear.
  const pingSamples = active.filter((s) => s.ping !== null)
  const badPing = pingSamples.filter((s) => (s.ping as number) >= PING_BAD_MS || (s.ping as number) >= PING_SPIKE_MS).reduce((a, s) => a + s.w, 0)
  const netShare = pingSamples.length ? badPing / activeSec : 0
  const hardwareClear = top.s >= 0.5 && top.l !== 'frame-cap'

  if (!hardwareClear && netShare >= 0.3) {
    const c = clamp(0.4 + netShare * 0.5, 0.4, 0.85) * durFactor
    return { v: 1, kind: 'network', confidence: r2(c) as number, level: levelOf(c), activeSec: Math.round(activeSec), totalSec: Math.round(totalSec), evidence, secondary: top.s >= 0.3 ? kindOf(top.l) : null, inferred: false, missing }
  }

  if (top.s < 0.5) {
    const sec = top.s >= 0.25 ? kindOf(top.l) : null
    return unclear(totalSec, activeSec, evidence, missing, sec)
  }
  let conf = (top.s - 0.5 * second.s) * durFactor
  let inferred = false
  if (top.l === 'cpu-main-thread' && mainW > 0 && inferredW / mainW > 0.5) {
    inferred = true
    conf = Math.min(conf, 0.6)
  }
  if (top.l === 'cpu-main-thread' && evidence.gpuAvg === null) conf = Math.min(conf, 0.6)
  if (top.l === 'gpu-bound' && evidence.frametimeCv !== null && evidence.frametimeCv > 0.4) conf -= 0.15
  if (top.l === 'frame-cap' && evidence.capFps === null) conf = Math.min(conf, 0.5)
  if (conf < 0.4) return unclear(totalSec, activeSec, evidence, missing, kindOf(top.l))
  const kind = kindOf(top.l)
  const withSecondary = second.s >= 0.2 ? kindOf(second.l) : null
  return {
    v: 1,
    kind,
    confidence: r2(clamp(conf, 0, 0.97)) as number,
    level: levelOf(conf),
    activeSec: Math.round(activeSec),
    totalSec: Math.round(totalSec),
    evidence,
    secondary: withSecondary,
    inferred,
    missing
  }
}

// bottleneck: end
