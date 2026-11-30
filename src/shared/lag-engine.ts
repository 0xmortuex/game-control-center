/**
 * Lag detective, the pure part: a bounded ring buffer of once-a-second readings, the spike
 * detector, and the analysis that turns the seconds around a spike into a plain-English verdict.
 * No clock of its own, no Windows calls, no files: every reading is passed in, so the whole thing
 * is tested with synthetic series (tests/lag-*.test.ts).
 *
 * Honesty rules the code follows:
 *  - A verdict only names a cause when a reading moved enough to point at it. "Dominant" needs a
 *    clear gap to the second candidate; otherwise it says "probably" and lists what coincided.
 *  - When nothing readable moved the verdict is "nothing obvious", never a guess.
 *  - Only what the readings show is claimed. Correlation is worded as correlation.
 */
import type { I18n, Translate } from './i18n'
import {
  LAG_AFTER_SECONDS,
  LAG_BEFORE_SECONDS,
  LAG_WINDOW_SECONDS, // flight
  LONG_STEP_SECONDS, // flight
  MAX_LONG_POINTS, // flight
  MAX_INCIDENTS_PER_SESSION,
  type LagCauseKind,
  type LagIncident,
  type LagKind,
  type LagSensitivity,
  type LagTabCause, // culprit
  type LagVerdict
} from './lag'

// ---- readings --------------------------------------------------------------------------------

/** One program's load in one second. `cpu` is percent of the whole machine; `ioBps` is disk bytes per second. */
export interface ProcLoad {
  name: string
  cpu: number
  ioBps: number
}

/** Every number is null when it could not be read in that second. */
export interface LagSample {
  /** Milliseconds since the epoch (the PC clock). */
  t: number
  cpu: number | null
  cpuMaxCore: number | null
  gpu: number | null
  memAvailMb: number | null
  memCommitPct: number | null
  diskBusy: number | null
  diskQueue: number | null
  netBytes: number | null
  /** The busiest network adapter as a percent of its link speed. */
  netSat: number | null
  /** Windows' "% performance limit": under 100 means the CPU was held back (heat or a power limit). */
  perfLimit: number | null
  // flight: begin
  /** The graphics card's clock as a percent of its maximum (the Bottleneck coach's reading, never a new one). Absent or null when unknown. */
  gpuClockPct?: number | null
  // flight: end
  fps: number | null
  /** The longest frame of this second, and the middle one. */
  frametimeMs: number | null
  frametimeMedMs: number | null
  pingMs: number | null
  procs: ProcLoad[]
}

export function emptySample(t: number): LagSample {
  return {
    t,
    cpu: null,
    cpuMaxCore: null,
    gpu: null,
    memAvailMb: null,
    memCommitPct: null,
    diskBusy: null,
    diskQueue: null,
    netBytes: null,
    netSat: null,
    perfLimit: null,
    fps: null,
    frametimeMs: null,
    frametimeMedMs: null,
    pingMs: null,
    procs: []
  }
}

// ---- ring buffer -----------------------------------------------------------------------------

/** Fixed capacity; the oldest item is dropped when full. */
export class RingBuffer<T> {
  private readonly items: T[] = []

  constructor(readonly capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new Error(`RingBuffer capacity must be a positive integer, got ${capacity}`)
  }

  push(item: T): void {
    this.items.push(item)
    if (this.items.length > this.capacity) this.items.splice(0, this.items.length - this.capacity)
  }

  get length(): number {
    return this.items.length
  }

  toArray(): T[] {
    return [...this.items]
  }

  clear(): void {
    this.items.length = 0
  }
}

// ---- small maths -----------------------------------------------------------------------------

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null
  const s = [...values].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 === 1 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2
}

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v))
}

function nums(samples: readonly LagSample[], pick: (s: LagSample) => number | null): number[] {
  const out: number[] = []
  for (const s of samples) {
    const v = pick(s)
    if (v !== null && Number.isFinite(v)) out.push(v)
  }
  return out
}

function maxOf(values: readonly number[]): number | null {
  return values.length === 0 ? null : Math.max(...values)
}

function minOf(values: readonly number[]): number | null {
  return values.length === 0 ? null : Math.min(...values)
}

function meanOf(values: readonly number[]): number | null {
  return values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length
}

// ---- detection -------------------------------------------------------------------------------

export interface Thresholds {
  /** A frame is a spike when longer than this times the recent middle frame time ... */
  frametimeFactor: number
  /** ... and longer than this many ms. */
  frametimeMinMs: number
  pingFactor: number
  pingMinMs: number
  /** An FPS drop episode: FPS under this fraction of the recent middle FPS ... */
  fpsFraction: number
  /** ... for this many seconds in a row. */
  fpsSustain: number
  /** After an event, nothing new is reported for this many seconds (one hitch is one event). */
  cooldownSeconds: number
}

export const THRESHOLDS: Record<LagSensitivity, Thresholds> = {
  low: { frametimeFactor: 4, frametimeMinMs: 70, pingFactor: 4, pingMinMs: 120, fpsFraction: 0.5, fpsSustain: 4, cooldownSeconds: 15 },
  normal: { frametimeFactor: 3, frametimeMinMs: 50, pingFactor: 3, pingMinMs: 80, fpsFraction: 0.6, fpsSustain: 3, cooldownSeconds: 10 },
  high: { frametimeFactor: 2.5, frametimeMinMs: 35, pingFactor: 2.5, pingMinMs: 60, fpsFraction: 0.7, fpsSustain: 2, cooldownSeconds: 6 }
}

/** Readings older than this many values are not part of "normal". */
const BASELINE_VALUES = 30
/** No event until this many readings of the kind exist: a baseline from three numbers is not a baseline. */
const MIN_BASELINE = 8
/** A pause in the readings longer than this ends the baseline (the game was paused, the PC slept ...). */
export const MAX_GAP_MS = 5000

export interface SpikeEvent {
  kind: LagKind
  /** Time of the event (for an FPS drop, when the drop began). */
  at: number
  value: number
  normal: number | null
  /** Seconds it lasted when it was reported. */
  seconds: number
  /** FPS under which a second counts as part of an FPS drop (for measuring its length later). */
  fpsLimit: number | null
}

export interface FeedResult {
  event: SpikeEvent | null
  /** The clock went backwards: readings before this are in the wrong order. */
  clockWentBack: boolean
}

export class SpikeDetector {
  private th: Thresholds
  private lastT: number | null = null
  private frameBase: number[] = []
  private fpsBase: number[] = []
  private pingBase: number[] = []
  private lowRun: { startT: number; count: number; minFps: number } | null = null
  private inEpisode = false
  private quietUntil = -Infinity

  constructor(sensitivity: LagSensitivity) {
    this.th = THRESHOLDS[sensitivity]
  }

  setSensitivity(s: LagSensitivity): void {
    this.th = THRESHOLDS[s]
  }

  reset(): void {
    this.lastT = null
    this.frameBase = []
    this.fpsBase = []
    this.pingBase = []
    this.lowRun = null
    this.inEpisode = false
    this.quietUntil = -Infinity
  }

  feed(s: LagSample): FeedResult {
    let clockWentBack = false
    if (this.lastT !== null) {
      if (s.t <= this.lastT) {
        clockWentBack = s.t < this.lastT
        // Same instant twice: ignore it. Time going back: start over, the order of what came before is lost.
        if (!clockWentBack) return { event: null, clockWentBack }
        this.reset()
      } else if (s.t - this.lastT > MAX_GAP_MS) {
        this.reset()
      }
    }
    this.lastT = s.t

    const th = this.th
    const candidates: SpikeEvent[] = []

    // Frame-time spike: the longest frame of the second against the usual middle frame time.
    const frameMed = this.frameBase.length >= MIN_BASELINE ? median(this.frameBase) : null
    let frameSpike = false
    if (s.frametimeMs !== null && frameMed !== null && frameMed > 0 && s.frametimeMs > th.frametimeFactor * frameMed && s.frametimeMs > th.frametimeMinMs) {
      frameSpike = true
      candidates.push({ kind: 'frametime', at: s.t, value: s.frametimeMs, normal: frameMed, seconds: 1, fpsLimit: null })
    }

    // FPS drop episode: well under the usual FPS for several seconds in a row. One episode is one event.
    const fpsMed = this.fpsBase.length >= MIN_BASELINE ? median(this.fpsBase) : null
    let fpsLow = false
    if (s.fps !== null && fpsMed !== null && fpsMed > 0) {
      const limit = th.fpsFraction * fpsMed
      if (s.fps < limit) {
        fpsLow = true
        this.lowRun = this.lowRun ? { startT: this.lowRun.startT, count: this.lowRun.count + 1, minFps: Math.min(this.lowRun.minFps, s.fps) } : { startT: s.t, count: 1, minFps: s.fps }
        if (this.lowRun.count >= th.fpsSustain && !this.inEpisode) {
          this.inEpisode = true
          candidates.push({ kind: 'fps-drop', at: this.lowRun.startT, value: this.lowRun.minFps, normal: fpsMed, seconds: this.lowRun.count, fpsLimit: limit })
        }
      } else {
        this.lowRun = null
        this.inEpisode = false
      }
    }
    // No FPS this second (null): neither a drop nor a recovery.

    // Ping spike.
    const pingMed = this.pingBase.length >= MIN_BASELINE ? median(this.pingBase) : null
    let pingSpike = false
    if (s.pingMs !== null && pingMed !== null && s.pingMs > th.pingFactor * Math.max(pingMed, 1) && s.pingMs > th.pingMinMs) {
      pingSpike = true
      candidates.push({ kind: 'ping', at: s.t, value: s.pingMs, normal: pingMed, seconds: 1, fpsLimit: null })
    }

    // Baselines learn only from seconds that are not themselves part of a problem.
    if (s.frametimeMedMs !== null && !frameSpike && !this.inEpisode) this.frameBase = [...this.frameBase, s.frametimeMedMs].slice(-BASELINE_VALUES)
    if (s.fps !== null && !fpsLow && !this.inEpisode) this.fpsBase = [...this.fpsBase, s.fps].slice(-BASELINE_VALUES)
    if (s.pingMs !== null && !pingSpike) this.pingBase = [...this.pingBase, s.pingMs].slice(-BASELINE_VALUES)

    const first = candidates[0] ?? null
    if (first === null) return { event: null, clockWentBack }
    if (s.t < this.quietUntil) return { event: null, clockWentBack }
    this.quietUntil = s.t + th.cooldownSeconds * 1000
    return { event: first, clockWentBack }
  }
}

// ---- analysis --------------------------------------------------------------------------------

export interface Cause {
  kind: LagCauseKind
  score: number
  text: string
  // flight: begin
  confidence?: number
  evidence?: string[]
  // flight: end
}

// flight: begin (ranked causes with a confidence)
/** A cause as the analysis builds it, before confidence is worked out. `signals` = independent readings that point at it. */
interface Draft extends Cause {
  signals: number
}

/** One reading alone can never be more sure than this; several agreeing readings can reach the higher cap. */
export const CONFIDENCE_CAP_ONE_SIGNAL = 0.6
export const CONFIDENCE_CAP_CORROBORATED = 0.9
/** With no "normal" window before the event to compare against, nothing is more sure than this. */
export const CONFIDENCE_CAP_NO_BASELINE = 0.5

/**
 * Confidence = the cause's own score, shrunk when other causes coincide (the weight of the evidence
 * is shared out), then capped by how many independent readings back it and whether a "before" exists.
 * Pure and deterministic; the same score always gives the same confidence for the same company.
 */
export function rankWithConfidence(drafts: readonly Draft[], hasBaseline: boolean): Cause[] {
  const sum = drafts.reduce((a, d) => a + d.score, 0)
  return drafts.map((d) => {
    const share = sum > 0 ? d.score / sum : 1
    const raw = d.score * (0.55 + 0.45 * share)
    let cap = d.signals >= 2 ? CONFIDENCE_CAP_CORROBORATED : CONFIDENCE_CAP_ONE_SIGNAL
    if (!hasBaseline) cap = Math.min(cap, CONFIDENCE_CAP_NO_BASELINE)
    const { signals: _s, ...rest } = d
    void _s
    return { ...rest, confidence: Math.round(Math.min(cap, raw) * 100) / 100 }
  })
}

/** Seconds of the window in which a program used at least `minCpu` percent of the CPU. */
function secondsAbove(w: readonly LagSample[], name: string, minCpu: number): number {
  let n = 0
  for (const s of w) if (s.procs.some((p) => p.name === name && p.cpu >= minCpu)) n++
  return n
}
// flight: end

export interface Suspect {
  name: string
  what: 'cpu' | 'disk'
  share: number
}

export interface Analysis {
  verdict: LagVerdict
  headline: string
  details: string[]
  causes: Cause[]
  suspects: Suspect[]
  suggestion: string | null
}

const WINDOW_BEFORE_MS = 2000
const WINDOW_AFTER_MS = 2000

/** The translator and the number formatter the analysis writes its sentences with. */
export type LagI18n = Pick<I18n, 't' | 'fmt'>

/** A number with a fixed count of decimals, without thousands grouping ("1.5", "1,5" in Turkish). */
function fixedNum(i: LagI18n, v: number, digits: number): string {
  return i.fmt.number(v, { minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: false })
}

/** "chrome" -> "chrome.exe"; Windows' own pseudo-processes keep their name. */
export function displayName(name: string): string {
  if (/\.exe$/i.test(name)) return name
  if (/^(system|registry|memory compression|secure system|idle)$/i.test(name)) return name
  return `${name}.exe`
}

const UPDATE_PROCS = new Set(['tiworker', 'trustedinstaller', 'musnotification', 'usoclient', 'mousocoreworker', 'wuauclt', 'wuauserv', 'windowsupdateagent', 'tiworker.exe', 'updateassistant', 'windows10upgrade'])
const DEFENDER_PROCS = new Set(['msmpeng', 'mpdefendercoreservice', 'nissrv', 'mpcmdrun'])
const INDEX_PROCS = new Set(['searchindexer', 'searchprotocolhost', 'searchfilterhost'])
const SYNC_PROCS = new Set(['onedrive', 'dropbox', 'googledrivefs', 'googledrivesync', 'megasync', 'icloudservices', 'icloudphotos'])
const LAUNCHER_PROCS = new Set(['steam', 'steamwebhelper', 'steamservice', 'epicgameslauncher', 'epicwebhelper', 'battle.net', 'agent', 'origin', 'eadesktop', 'ealauncher', 'ubisoftconnect', 'upc', 'galaxyclient', 'riotclientservices', 'riotclientux'])
const BROWSER_PROCS = new Set(['chrome', 'msedge', 'firefox', 'brave', 'opera', 'vivaldi'])
const RECORDER_PROCS = new Set(['obs64', 'obs32', 'medal', 'shadowplay', 'nvcontainer', 'nvidia share', 'radeonsoftware', 'amdow'])
const BACKUP_PROCS = new Set(['backgroundtaskhost', 'sdclt', 'wbengine', 'veeam.agent.service', 'backupper', 'acronis_agent'])

function baseKey(name: string): string {
  return name.toLowerCase().replace(/\.exe$/, '')
}

// leaderboard: begin (which kind of program a name is, for the culprit leaderboard's advice)
export type CulpritProgramKind = 'update' | 'defender' | 'index' | 'sync' | 'launcher' | 'browser' | 'recorder' | 'backup'
export function culpritKindOf(name: string): CulpritProgramKind | null {
  const k = baseKey(name)
  if (UPDATE_PROCS.has(k)) return 'update'
  if (DEFENDER_PROCS.has(k)) return 'defender'
  if (INDEX_PROCS.has(k)) return 'index'
  if (SYNC_PROCS.has(k)) return 'sync'
  if (LAUNCHER_PROCS.has(k)) return 'launcher'
  if (BROWSER_PROCS.has(k)) return 'browser'
  if (RECORDER_PROCS.has(k)) return 'recorder'
  if (BACKUP_PROCS.has(k)) return 'backup'
  return null
}
// leaderboard: end

/** One safe sentence of advice for the program that was busiest, or null. Never an automatic change. */
export function suggestionFor(t: Translate, name: string): string | null {
  const k = baseKey(name)
  const n = { name: displayName(name) }
  if (UPDATE_PROCS.has(k)) return t('blackbox.sugg.update')
  if (DEFENDER_PROCS.has(k)) return t('blackbox.sugg.defender')
  if (INDEX_PROCS.has(k)) return t('blackbox.sugg.index')
  if (SYNC_PROCS.has(k)) return t('blackbox.sugg.sync', n)
  if (LAUNCHER_PROCS.has(k)) return t('blackbox.sugg.launcher', n)
  if (BROWSER_PROCS.has(k)) return t('blackbox.sugg.browser', n)
  if (RECORDER_PROCS.has(k)) return t('blackbox.sugg.recorder', n)
  if (BACKUP_PROCS.has(k)) return t('blackbox.sugg.backup', n)
  return null
}

function suggestionForCause(t: Translate, kind: LagCauseKind, suspects: readonly Suspect[]): string | null {
  for (const s of suspects) {
    const hit = suggestionFor(t, s.name)
    if (hit) return hit
  }
  const top = suspects[0]
  switch (kind) {
    case 'disk':
      return t('blackbox.sugg.disk')
    case 'cpu-process':
      return top ? t('blackbox.sugg.cpuProcess', { name: displayName(top.name) }) : null
    case 'cpu-bound':
      return t('blackbox.sugg.cpuBound')
    case 'gpu-bound':
      return t('blackbox.sugg.gpuBound')
    case 'memory':
      return t('blackbox.sugg.memory')
    case 'network':
      return t('blackbox.sugg.network')
    case 'throttle':
      return t('blackbox.sugg.throttle')
  }
}

interface Windows {
  /** Seconds around the event. */
  w: LagSample[]
  /** Seconds just before it, for "what was normal". */
  b: LagSample[]
}

function splitWindows(samples: readonly LagSample[], ev: SpikeEvent): Windows {
  const end = ev.at + Math.max(0, ev.seconds - 1) * 1000
  const w = samples.filter((s) => s.t >= ev.at - WINDOW_BEFORE_MS && s.t <= end + WINDOW_AFTER_MS)
  const b = samples.filter((s) => s.t >= ev.at - LAG_BEFORE_SECONDS * 1000 && s.t < ev.at - 3000)
  return { w, b }
}

/** Mean per second of each program's load over a window (a second where it is not listed counts as 0). */
function procMeans(window: readonly LagSample[]): Map<string, { cpu: number; io: number }> {
  const out = new Map<string, { cpu: number; io: number }>()
  const n = Math.max(1, window.length)
  for (const s of window) {
    for (const p of s.procs) {
      const e = out.get(p.name) ?? { cpu: 0, io: 0 }
      e.cpu += p.cpu / n
      e.io += p.ioBps / n
      out.set(p.name, e)
    }
  }
  return out
}

/** Which kinds of reading were available at all in the window, for the "nothing obvious" explanation. */
function availability(t: Translate, w: readonly LagSample[]): { have: string[]; lack: string[] } {
  const probe: [string, (s: LagSample) => number | null][] = [
    [t('blackbox.avail.cpu'), (s) => s.cpu],
    [t('blackbox.avail.gpu'), (s) => s.gpu],
    [t('blackbox.avail.memory'), (s) => s.memAvailMb ?? s.memCommitPct],
    [t('blackbox.avail.disk'), (s) => s.diskBusy],
    [t('blackbox.avail.network'), (s) => s.netBytes],
    [t('blackbox.avail.programs'), (s) => (s.procs.length > 0 ? 1 : null)]
  ]
  const have: string[] = []
  const lack: string[] = []
  for (const [name, pick] of probe) (nums(w, pick).length > 0 ? have : lack).push(name)
  return { have, lack }
}

export function analyzeSpike(i18n: LagI18n, samples: readonly LagSample[], ev: SpikeEvent): Analysis {
  const { t } = i18n
  const pct = (v: number): string => i18n.fmt.percent(v)
  const fx = (v: number, digits: number): string => fixedNum(i18n, v, digits)
  const before = (v: number | null): string => (v === null ? '' : t('blackbox.lag.justBefore', { pct: pct(v) }))
  const { w, b } = splitWindows(samples, ev)
  const causes: Draft[] = [] // flight: Draft (a Cause plus how many readings back it)
  const suspects: Suspect[] = []

  // --- programs: CPU and disk, game and this app already left out by the reader
  const wMeans = procMeans(w)
  const bMeans = procMeans(b)
  const cpuCandidates: { name: string; w: number; b: number }[] = []
  for (const [name, m] of wMeans) {
    const before = bMeans.get(name)?.cpu ?? 0
    if (m.cpu >= 12 && m.cpu - before >= 8) cpuCandidates.push({ name, w: m.cpu, b: before })
  }
  cpuCandidates.sort((x, y) => y.w - y.b - (x.w - x.b))
  const topCpu = cpuCandidates[0]
  if (topCpu) {
    const delta = topCpu.w - topCpu.b
    const score = Math.min(0.9, 0.45 + (delta - 8) / 40)
    // flight: begin (evidence; a rise of the whole CPU is a second, independent reading)
    const wholeCpu = maxOf(nums(w, (s) => s.cpu))
    const wholeBefore = meanOf(nums(b, (s) => s.cpu))
    const cpuRose = wholeCpu !== null && wholeBefore !== null && wholeCpu - wholeBefore >= 15
    const evidence = [t('blackbox.ev.cpuProc', { name: topCpu.name, pct: pct(topCpu.w), s: Math.max(1, secondsAbove(w, topCpu.name, 12)) })]
    if (cpuRose) evidence.push(t('blackbox.ev.wholeCpu', { before: pct(wholeBefore), during: pct(wholeCpu) }))
    // flight: end
    causes.push({
      kind: 'cpu-process',
      score,
      text: topCpu.b < 1 ? t('blackbox.lag.cpuProc', { name: displayName(topCpu.name), pct: pct(topCpu.w) }) : t('blackbox.lag.cpuProcBefore', { name: displayName(topCpu.name), pct: pct(topCpu.w), before: pct(topCpu.b) }),
      evidence, // flight
      signals: cpuRose ? 2 : 1 // flight
    })
    for (const c of cpuCandidates.slice(0, 3)) suspects.push({ name: c.name, what: 'cpu', share: Math.min(100, Math.round(c.w)) })
  }

  // --- disk
  const wBusy = maxOf(nums(w, (s) => s.diskBusy))
  if (wBusy !== null && wBusy >= 70) {
    const bBusy = meanOf(nums(b, (s) => s.diskBusy)) ?? 0
    const queue = maxOf(nums(w, (s) => s.diskQueue)) ?? 0
    const score = 0.35 + 0.25 * clamp01((wBusy - 70) / 30) + 0.25 * clamp01((wBusy - bBusy) / 50) + 0.15 * clamp01((queue - 1) / 6)
    const ioList = [...wMeans.entries()].map(([name, m]) => ({ name, io: m.io })).filter((p) => p.io >= 512 * 1024)
    ioList.sort((x, y) => y.io - x.io)
    const ioTotal = ioList.reduce((a, p) => a + p.io, 0)
    const named = ioList[0] && ioTotal > 0 ? t('blackbox.lag.diskMostly', { name: displayName(ioList[0].name) }) : ''
    // flight: begin
    const evidence = [t('blackbox.ev.diskBusy', { pct: pct(wBusy) })]
    if (queue >= 1) evidence.push(t('blackbox.ev.diskQueue', { n: fx(queue, 1) }))
    const ioTop = ioList[0]
    if (ioTop && ioTotal > 0) evidence.push(t('blackbox.ev.diskTraffic', { name: ioTop.name, n: fx(ioTop.io / 1_000_000, 1) }))
    // flight: end
    causes.push({
      kind: 'disk',
      score,
      text: t('blackbox.lag.disk', { pct: pct(wBusy), queue: queue >= 2 ? t('blackbox.lag.diskQueue', { n: fx(queue, queue >= 10 ? 0 : 1) }) : '', before: bBusy < 30 ? before(bBusy) : '', mostly: named }),
      evidence, // flight
      signals: 1 + (queue >= 2 ? 1 : 0) + (ioTop && ioTotal > 0 ? 1 : 0) // flight: busy time, queue length and traffic are three readings
    })
    if (ioTotal > 0) {
      for (const p of ioList.slice(0, 3)) {
        if (!suspects.some((s) => s.name === p.name && s.what === 'disk')) suspects.push({ name: p.name, what: 'disk', share: Math.round((100 * p.io) / ioTotal) })
      }
    }
  }

  // --- CPU saturated, or one core pegged
  const sysMax = maxOf(nums(w, (s) => s.cpu))
  const coreMax = maxOf(nums(w, (s) => s.cpuMaxCore))
  const gpuMean = meanOf(nums(w, (s) => s.gpu))
  const bCpu = meanOf(nums(b, (s) => s.cpu))
  const bCore = maxOf(nums(b, (s) => s.cpuMaxCore))
  let cpuBound: Draft | null = null // flight: Draft
  if (sysMax !== null && sysMax >= 95) {
    const score = 0.5 + (bCpu !== null && bCpu <= sysMax - 25 ? 0.2 : 0)
    cpuBound = {
      kind: 'cpu-bound',
      score,
      text: t('blackbox.lag.wholeCpu', { pct: pct(sysMax), before: before(bCpu) }),
      evidence: [t('blackbox.ev.cpu', { pct: pct(sysMax), before: bCpu !== null ? t('blackbox.ev.before', { pct: pct(bCpu) }) : '' }), ...(coreMax !== null ? [t('blackbox.ev.busiestCore', { pct: pct(coreMax) })] : [])], // flight
      signals: coreMax !== null && coreMax >= 90 ? 2 : 1 // flight
    }
  } else if (coreMax !== null && coreMax >= 97 && (gpuMean === null || gpuMean < 90)) {
    const changed = bCore === null || bCore < 90
    cpuBound = {
      kind: 'cpu-bound',
      score: changed ? 0.55 : 0.25,
      text: changed ? t('blackbox.lag.oneCore', { pct: pct(coreMax) }) : t('blackbox.lag.oneCoreBackground', { pct: pct(coreMax) }),
      evidence: [t('blackbox.ev.oneCore', { pct: pct(coreMax) }), ...(gpuMean !== null ? [t('blackbox.ev.gpu', { pct: pct(gpuMean), before: '' })] : [])], // flight
      signals: gpuMean !== null ? 2 : 1 // flight: a pegged core AND a card that was not full
    }
  }
  if (cpuBound) {
    if (topCpu) cpuBound.score *= 0.5
    causes.push(cpuBound)
  }

  // --- GPU
  const wGpu = meanOf(nums(w, (s) => s.gpu))
  if (wGpu !== null && wGpu >= 97) {
    const bGpu = meanOf(nums(b, (s) => s.gpu))
    const wasFull = bGpu !== null && bGpu >= 92
    // flight: begin
    const clockNow = minOf(nums(w, (s) => s.gpuClockPct ?? null))
    const evidence = [t('blackbox.ev.gpu', { pct: pct(wGpu), before: bGpu !== null ? t('blackbox.ev.before', { pct: pct(bGpu) }) : '' })]
    if (clockNow !== null) evidence.push(t('blackbox.ev.gpuClock', { pct: pct(clockNow) }))
    // flight: end
    causes.push({
      kind: 'gpu-bound',
      score: wasFull ? 0.2 : bGpu !== null && bGpu <= 85 ? 0.7 : 0.45,
      text: t('blackbox.lag.gpu', { pct: pct(wGpu), before: before(bGpu), full: wasFull ? t('blackbox.lag.gpuFull') : '' }),
      evidence, // flight
      signals: bGpu !== null && bGpu <= 85 ? 2 : 1 // flight: it ROSE; a card that was always full is one reading
    })
  }

  // --- memory
  const minAvail = minOf(nums(w, (s) => s.memAvailMb))
  const maxCommit = maxOf(nums(w, (s) => s.memCommitPct))
  let memScore = 0
  const memBits: string[] = []
  if (minAvail !== null && minAvail < 1000) {
    memScore = Math.max(memScore, minAvail < 500 ? 0.8 : 0.6)
    memBits.push(t('blackbox.lag.memFree', { n: Math.round(minAvail) }))
  }
  if (maxCommit !== null && maxCommit >= 90) {
    memScore = Math.max(memScore, maxCommit >= 95 ? 0.7 : 0.5)
    memBits.push(t('blackbox.lag.memCommit', { pct: pct(maxCommit) }))
  }
  if (memScore > 0) {
    // flight: begin
    const evidence: string[] = []
    if (minAvail !== null && minAvail < 1000) evidence.push(t('blackbox.ev.memFree', { n: Math.round(minAvail) }))
    if (maxCommit !== null && maxCommit >= 90) evidence.push(t('blackbox.ev.commit', { pct: pct(maxCommit) }))
    // flight: end
    causes.push({ kind: 'memory', score: memScore, text: t('blackbox.lag.memTight', { list: memBits.join(', ') }), evidence, signals: evidence.length }) // flight
  }

  // --- network
  const wSat = maxOf(nums(w, (s) => s.netSat))
  const wBytes = maxOf(nums(w, (s) => s.netBytes))
  const bBytes = meanOf(nums(b, (s) => s.netBytes)) ?? 0
  let netScore = 0
  let netText = ''
  const netEvidence: string[] = [] // flight
  if (wSat !== null && wSat >= 70) {
    const bSat = meanOf(nums(b, (s) => s.netSat)) ?? 0
    netScore = 0.5 + (wSat - bSat >= 30 ? 0.2 : 0)
    netText = t('blackbox.lag.netFull', { pct: pct(wSat) })
    netEvidence.push(t('blackbox.ev.netLink', { pct: pct(wSat) })) // flight
    if (wBytes !== null && wBytes >= 8_000_000) netEvidence.push(t('blackbox.ev.netTraffic', { n: fx(wBytes / 1_000_000, 0) })) // flight
  } else if (wBytes !== null && wBytes >= 8_000_000 && wBytes >= 3 * Math.max(bBytes, 1_000_000)) {
    netScore = 0.4
    netText = t('blackbox.lag.netJump', { n: fx(wBytes / 1_000_000, 0), b: fx(bBytes / 1_000_000, 1) })
    netEvidence.push(t('blackbox.ev.netJump', { n: fx(wBytes / 1_000_000, 0), b: fx(bBytes / 1_000_000, 1) })) // flight
  }
  if (netScore > 0) {
    // flight: begin (a ping spike that coincides with a full link is two readings agreeing)
    if (ev.kind === 'ping') netEvidence.push(t('blackbox.ev.ping', { n: Math.round(ev.value), usual: ev.normal !== null ? t('blackbox.ev.usual', { n: Math.round(ev.normal) }) : '' }))
    // flight: end
    causes.push({ kind: 'network', score: ev.kind === 'ping' ? netScore : netScore * 0.6, text: netText, evidence: netEvidence, signals: ev.kind === 'ping' ? 2 : 1 }) // flight
  }

  // --- thermal or power limit
  const minLimit = minOf(nums(w, (s) => s.perfLimit))
  // flight: begin (the card's own clock falling away from its maximum while it is busy is the same kind of cause: a heat or power limit)
  const clockMin = minOf(nums(w, (s) => s.gpuClockPct ?? null))
  const gpuBusy = meanOf(nums(w, (s) => s.gpu))
  const clockBefore = meanOf(nums(b, (s) => s.gpuClockPct ?? null))
  const gpuHeld = clockMin !== null && clockMin < 85 && gpuBusy !== null && gpuBusy >= 85 && (clockBefore === null || clockBefore >= 95)
  // flight: end
  const cpuHeld = minLimit !== null && minLimit < 85 && (meanOf(nums(b, (s) => s.perfLimit)) === null || (meanOf(nums(b, (s) => s.perfLimit)) as number) >= 95) // flight
  if (cpuHeld || gpuHeld) {
    // flight: begin
    const parts: string[] = []
    const evidence: string[] = []
    let score = 0
    if (cpuHeld) {
      parts.push(t('blackbox.lag.cpuHeld', { pct: pct(minLimit as number) }))
      evidence.push(t('blackbox.ev.cpuLimit', { pct: pct(minLimit as number) }))
      score = Math.max(score, (minLimit as number) < 60 ? 0.65 : 0.45)
    }
    if (gpuHeld) {
      parts.push(t(cpuHeld ? 'blackbox.lag.gpuHeldAfter' : 'blackbox.lag.gpuHeld', { pct: pct(clockMin as number), load: pct(gpuBusy as number) }))
      evidence.push(t('blackbox.ev.gpuHeld', { pct: pct(clockMin as number), load: pct(gpuBusy as number) }))
      score = Math.max(score, (clockMin as number) < 70 ? 0.65 : 0.45)
    }
    causes.push({ kind: 'throttle', score, text: parts.join('; '), evidence, signals: cpuHeld && gpuHeld ? 2 : 1 })
    // flight: end
  }

  causes.sort((x, y) => y.score - x.score)
  const strongDrafts = causes.filter((c) => c.score >= 0.35).slice(0, 4) // flight
  const strong = rankWithConfidence(strongDrafts, b.some((s) => s.cpu !== null || s.gpu !== null || s.diskBusy !== null)) // flight: causes with a confidence
  const top = strong[0]
  const second = strong[1]

  let verdict: LagVerdict = 'nothing-obvious'
  if (top) verdict = top.score >= 0.6 && (!second || top.score - second.score >= 0.2) ? 'dominant' : 'probable'

  const what = describeEvent(i18n, ev)
  const avail = availability(t, w)
  const details: string[] = []
  let headline: string
  if (verdict === 'nothing-obvious' || !top) {
    headline = t('blackbox.lag.nothing', { what })
    details.push(avail.have.length > 0 ? t('blackbox.lag.lookedAt', { list: avail.have.join(', ') }) : t('blackbox.lag.lookedNothing'))
    if (avail.lack.length > 0) details.push(t('blackbox.lag.notReadable', { list: avail.lack.join(', ') }))
    details.push(t('blackbox.lag.mayCome'))
  } else if (verdict === 'dominant') {
    headline = t('blackbox.lag.dominant', { what, text: top.text })
    for (const c of strong.slice(1)) details.push(t('blackbox.lag.also', { text: lowerFirst(c.text) }))
  } else {
    const rest = strong.slice(1)
    headline = t(rest.length > 0 ? 'blackbox.lag.probableMore' : 'blackbox.lag.probable', { what, text: lowerFirst(top.text) })
    for (const c of rest) details.push(t('blackbox.lag.coincided', { text: lowerFirst(c.text) }))
  }
  const topSuspects = verdict === 'nothing-obvious' || !top ? [] : suspectsFor(top.kind, suspects)
  const suggestion = verdict === 'nothing-obvious' || !top ? null : suggestionForCause(t, top.kind, topSuspects)
  if (verdict !== 'nothing-obvious' && top && top.kind === 'network') details.push(t('blackbox.lag.netNoProgram'))
  if (verdict !== 'nothing-obvious' && top && top.kind === 'memory') details.push(t('blackbox.lag.memNoProgram'))

  return {
    verdict,
    headline: clip(headline, 240),
    details: details.slice(0, 5).map((d) => clip(d, 220)),
    causes: strong.map((c) => ({
      ...c,
      score: Math.round(c.score * 100) / 100,
      text: clip(c.text, 200),
      ...(c.evidence ? { evidence: c.evidence.slice(0, 3).map((e) => clip(e, 140)) } : {}) // flight
    })),
    suspects: (topSuspects.length > 0 ? topSuspects : verdict === 'nothing-obvious' ? [] : suspects).slice(0, 5),
    suggestion: suggestion === null ? null : clip(suggestion, 260)
  }
}

function suspectsFor(kind: LagCauseKind, all: readonly Suspect[]): Suspect[] {
  if (kind === 'disk') return all.filter((s) => s.what === 'disk')
  if (kind === 'cpu-process' || kind === 'cpu-bound') return all.filter((s) => s.what === 'cpu')
  return []
}

function lowerFirst(text: string): string {
  // Keep program names ("chrome.exe") and acronyms as they are.
  return /^[A-Z][a-z]/.test(text) && !/^[A-Za-z0-9_-]+\.exe/i.test(text) ? text.charAt(0).toLowerCase() + text.slice(1) : text
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 3)}...`
}

export function describeEvent(i18n: LagI18n, ev: SpikeEvent): string {
  const { t } = i18n
  const normal = ev.normal
  switch (ev.kind) {
    case 'frametime':
      return t('blackbox.lag.frame', { ms: Math.round(ev.value), usual: normal !== null ? t('blackbox.lag.usualMs', { n: normal < 10 ? fixedNum(i18n, normal, 1) : Math.round(normal) }) : '' })
    case 'fps-drop':
      return t('blackbox.lag.fpsDrop', { n: Math.round(ev.value), usual: normal !== null ? t('blackbox.lag.usual', { n: Math.round(normal) }) : '', s: ev.seconds })
    case 'ping':
      return t('blackbox.lag.ping', { n: Math.round(ev.value), usual: normal !== null ? t('blackbox.lag.usualMs', { n: Math.round(normal) }) : '' })
  }
}

// ---- timeline --------------------------------------------------------------------------------

function round1(v: number | null): number | null {
  return v === null ? null : Math.round(v * 10) / 10
}

function roundInt(v: number | null): number | null {
  return v === null ? null : Math.round(v)
}

/** One point per second from 10 s before to 5 s after the event; a second with no reading is null. */
export function buildTimeline(samples: readonly LagSample[], at: number): LagIncident['timeline'] {
  const frametimeMs: (number | null)[] = []
  const fps: (number | null)[] = []
  const pingMs: (number | null)[] = []
  const cpu: (number | null)[] = []
  const gpu: (number | null)[] = []
  const disk: (number | null)[] = []
  for (let k = -LAG_BEFORE_SECONDS; k <= LAG_AFTER_SECONDS; k++) {
    const target = at + k * 1000
    let best: LagSample | null = null
    for (const s of samples) {
      const d = Math.abs(s.t - target)
      if (d <= 500 && (best === null || d < Math.abs(best.t - target))) best = s
    }
    frametimeMs.push(round1(best?.frametimeMs ?? null))
    fps.push(roundInt(best?.fps ?? null))
    pingMs.push(roundInt(best?.pingMs ?? null))
    cpu.push(roundInt(best?.cpu ?? null))
    gpu.push(roundInt(best?.gpu ?? null))
    disk.push(roundInt(best?.diskBusy ?? null))
  }
  return { startOffset: -LAG_BEFORE_SECONDS, frametimeMs, fps, pingMs, cpu, gpu, disk }
}

// flight: begin (pre-spike context: computed once per incident, never per tick)
/**
 * The longest frame of every 3 s over the whole recorded window (bounded at MAX_LONG_POINTS), and
 * the card clock and CPU limit on the timeline's own seconds. Null when there is nothing to keep
 * beyond what the timeline already holds.
 */
export function buildContext(samples: readonly LagSample[], at: number): LagIncident['context'] | undefined {
  const first = samples[0]
  if (!first) return undefined
  const step = LONG_STEP_SECONDS * 1000
  const buckets: (number | null)[] = []
  for (const s of samples) {
    if (s.t > at + LAG_AFTER_SECONDS * 1000) continue
    const k = Math.floor((s.t - first.t) / step)
    if (k < 0 || k >= MAX_LONG_POINTS) continue
    while (buckets.length <= k) buckets.push(null)
    if (s.frametimeMs !== null && Number.isFinite(s.frametimeMs)) {
      const prev = buckets[k] ?? null
      buckets[k] = prev === null ? s.frametimeMs : Math.max(prev, s.frametimeMs)
    }
  }
  const gpuClockPct: (number | null)[] = []
  const perfLimit: (number | null)[] = []
  for (let k = -LAG_BEFORE_SECONDS; k <= LAG_AFTER_SECONDS; k++) {
    const target = at + k * 1000
    let best: LagSample | null = null
    for (const s of samples) {
      const d = Math.abs(s.t - target)
      if (d <= 500 && (best === null || d < Math.abs(best.t - target))) best = s
    }
    gpuClockPct.push(roundInt(best?.gpuClockPct ?? null))
    perfLimit.push(roundInt(best?.perfLimit ?? null))
  }
  const anyLong = buckets.some((v) => v !== null)
  const anyExtra = gpuClockPct.some((v) => v !== null) || perfLimit.some((v) => v !== null)
  if (!anyLong && !anyExtra) return undefined
  const startOffset = Math.round((first.t - at) / 1000)
  return {
    frametimeLongMs: buckets.map((v) => round1(v)),
    longStartOffset: Math.max(-LAG_WINDOW_SECONDS - 10, Math.min(0, startOffset)),
    gpuClockPct,
    perfLimit
  }
}
// flight: end

// ---- tracker ---------------------------------------------------------------------------------

export interface TrackerOptions {
  sensitivity: LagSensitivity
  newId: () => string
  /** The language the incident texts are written in (they are stored with the session as written). */
  i18n: LagI18n
  /** Ring capacity in seconds. */
  windowSeconds?: number
  maxIncidents?: number
}

interface Pending {
  ev: SpikeEvent
  dueAt: number
}

/** Ring buffer + detector + the incidents of one game's session. */
export class LagTracker {
  private readonly ring: RingBuffer<LagSample>
  private readonly detector: SpikeDetector
  private pending: Pending[] = []
  private readonly done: LagIncident[] = []
  private detected = 0
  private lastT: number | null = null
  private lastHeadline: string | null = null
  private lastAt: number | null = null
  private readonly maxIncidents: number

  constructor(private readonly opts: TrackerOptions) {
    this.ring = new RingBuffer<LagSample>(opts.windowSeconds ?? 90)
    this.detector = new SpikeDetector(opts.sensitivity)
    this.maxIncidents = opts.maxIncidents ?? MAX_INCIDENTS_PER_SESSION
  }

  setSensitivity(s: LagSensitivity): void {
    this.detector.setSensitivity(s)
  }

  /** Readings kept right now (never more than the window). */
  get buffered(): number {
    return this.ring.length
  }

  /** Incidents detected this session, including any past the storage cap and ones still being written. */
  get events(): number {
    return this.detected
  }

  get last(): { headline: string | null; at: number | null } {
    return { headline: this.lastHeadline, at: this.lastAt }
  }

  completed(): LagIncident[] {
    return [...this.done]
  }

  /** Feed one second. Returns the incidents that were completed by it. */
  push(sample: LagSample): LagIncident[] {
    const fed = this.detector.feed(sample)
    const out: LagIncident[] = []
    if (fed.clockWentBack) {
      // The order of the buffered seconds is no longer true: finish what is pending with what exists, then start over.
      out.push(...this.flush())
      this.ring.clear()
    }
    if (!fed.clockWentBack && this.lastT !== null && sample.t === this.lastT) return out // the same instant again: nothing to add
    this.lastT = sample.t
    this.ring.push(sample)
    if (fed.event) {
      this.detected++
      this.lastAt = fed.event.at
      this.lastHeadline = describeEvent(this.opts.i18n, fed.event)
      this.pending.push({ ev: fed.event, dueAt: sample.t + LAG_AFTER_SECONDS * 1000 })
    }
    const due = this.pending.filter((p) => p.dueAt <= sample.t)
    if (due.length > 0) {
      this.pending = this.pending.filter((p) => p.dueAt > sample.t)
      for (const p of due) out.push(...this.finish(p.ev))
    }
    return out
  }

  /** Complete every pending incident with the seconds that exist (the game ended). */
  flush(): LagIncident[] {
    const out: LagIncident[] = []
    for (const p of this.pending) out.push(...this.finish(p.ev))
    this.pending = []
    return out
  }

  private finish(ev: SpikeEvent): LagIncident[] {
    const samples = this.ring.toArray()
    const a = analyzeSpike(this.opts.i18n, samples, ev)
    const seconds = ev.kind === 'fps-drop' && ev.fpsLimit !== null ? lowRunLength(samples, ev) : ev.seconds
    this.lastHeadline = a.headline
    if (this.done.length >= this.maxIncidents) return []
    const incident: LagIncident = {
      id: this.opts.newId(),
      at: new Date(ev.at).toISOString(),
      kind: ev.kind,
      value: Math.round(ev.value * 10) / 10,
      normal: ev.normal === null ? null : Math.round(ev.normal * 10) / 10,
      seconds: Math.max(1, Math.min(3600, seconds)),
      verdict: a.verdict,
      headline: a.headline,
      details: a.details,
      causes: a.causes,
      suspects: a.suspects,
      suggestion: a.suggestion,
      timeline: buildTimeline(samples, ev.at),
      ...contextField(samples, ev.at) // flight
    }
    this.done.push(incident)
    return [incident]
  }
}

// flight: begin
function contextField(samples: readonly LagSample[], at: number): { context: NonNullable<LagIncident['context']> } | Record<string, never> {
  const c = buildContext(samples, at)
  return c ? { context: c } : {}
}
// flight: end

/** How many seconds in a row, from the start of an FPS drop, stayed under its limit. */
function lowRunLength(samples: readonly LagSample[], ev: SpikeEvent): number {
  const limit = ev.fpsLimit ?? 0
  let n = 0
  for (const s of samples) {
    if (s.t < ev.at) continue
    if (s.fps !== null && s.fps < limit) n++
    else if (s.fps !== null) break
  }
  return Math.max(n, ev.seconds)
}

// culprit: begin (a browser tab as a cause candidate, from the Black Box lines Vex writes)

/** A tab must average at least this much of one core to be named; below it Vex itself says "nothing stands out". */
export const TAB_CULPRIT_MIN_PCT = 8

/**
 * The browser tab (a site, by host name) that Vex measured as busy while an incident happened, or null.
 *
 * A perf.tabcost line, written at time L, covers the `spanMs` before L (an average over minutes, not
 * one second), so it counts when that span touches the incident's own window (2 s either side).
 * Honesty rules:
 *  - Only a named site row counts (a private or Tor row has no name; panels and Vex itself are not a "tab").
 *  - It is an AVERAGE over the span, so it can never show the load moved at that moment. That is why,
 *    on its own, it is capped like an analysis with no "before" (0.5). It reaches the corroborated
 *    cap only when the incident's own readings also point at the CPU (a busy program or a full CPU);
 *    then the score is still limited to 0.7, so it never outranks a direct reading.
 *  - The wording says "using about N% of a core", not "caused".
 */
export function tabCulpritFor(
  i18n: LagI18n,
  events: readonly { t: string; kind: string; data: Record<string, unknown> }[],
  incident: { at: string; causes: readonly { kind: string }[] }
): LagTabCause | null {
  const at = Date.parse(incident.at)
  if (Number.isNaN(at)) return null
  let best: { host: string; pct: number; spanMs: number; at: number } | null = null
  for (const e of events) {
    if (e.kind !== 'perf.tabcost') continue
    const written = Date.parse(e.t)
    const span = typeof e.data['spanMs'] === 'number' && Number.isFinite(e.data['spanMs']) ? Math.max(0, e.data['spanMs']) : 0
    if (Number.isNaN(written)) continue
    if (written < at - WINDOW_BEFORE_MS || written - span > at + WINDOW_AFTER_MS) continue
    const top = Array.isArray(e.data['top']) ? (e.data['top'] as unknown[]) : []
    for (const r of top) {
      if (r === null || typeof r !== 'object') continue
      const row = r as Record<string, unknown>
      const host = row['name']
      const p = row['cpuPct']
      if (row['kind'] !== 'site' || typeof host !== 'string' || host === '' || typeof p !== 'number' || !Number.isFinite(p)) continue
      if (p < TAB_CULPRIT_MIN_PCT) continue
      if (best === null || p > best.pct) best = { host, pct: p, spanMs: span, at: written }
    }
  }
  if (best === null) return null
  const cpuPointed = incident.causes.some((c) => c.kind === 'cpu-process' || c.kind === 'cpu-bound')
  const score = Math.min(0.7, 0.35 + clamp01((best.pct - TAB_CULPRIT_MIN_PCT) / 60) * 0.35)
  const [ranked] = rankWithConfidence([{ kind: 'cpu-process', score, text: '', signals: cpuPointed ? 2 : 1 }], cpuPointed)
  const { t } = i18n
  const minutes = best.spanMs >= 90_000 ? t('blackbox.tab.minutes', { n: Math.round(best.spanMs / 60_000) }) : t('blackbox.tab.seconds', { n: Math.max(1, Math.round(best.spanMs / 1000)) })
  const pctText = i18n.fmt.percent(Math.round(best.pct))
  return {
    host: best.host,
    cpuPct: Math.round(best.pct),
    text: t('blackbox.tab.text', { host: best.host, pct: pctText }),
    confidence: ranked?.confidence ?? 0,
    evidence: [
      t('blackbox.tab.measured', { host: best.host, pct: pctText, span: minutes }),
      t('blackbox.tab.written', { time: new Date(best.at).toISOString().slice(11, 19) }),
      cpuPointed ? t('blackbox.tab.cpuToo') : t('blackbox.tab.average')
    ]
  }
}
// culprit: end

// ---- storage bounds --------------------------------------------------------------------------

/**
 * Keeps at most `max` incidents in the whole history: the oldest sessions lose theirs first.
 * `sessions` is oldest first. Returns new objects only where something was removed.
 */
export function boundIncidentTotal<T extends { incidents?: readonly unknown[] | undefined }>(sessions: readonly T[], max: number): T[] {
  let total = sessions.reduce((n, s) => n + (s.incidents?.length ?? 0), 0)
  if (total <= max) return [...sessions]
  const out = [...sessions]
  for (let i = 0; i < out.length && total > max; i++) {
    const s = out[i] as T
    const n = s.incidents?.length ?? 0
    if (n === 0) continue
    const drop = Math.min(n, total - max)
    const { incidents: _drop, ...rest } = s
    void _drop
    const kept = (s.incidents as readonly unknown[]).slice(drop)
    out[i] = (kept.length > 0 ? { ...rest, incidents: kept } : rest) as unknown as T
    total -= drop
  }
  return out
}
