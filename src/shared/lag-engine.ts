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
import {
  LAG_AFTER_SECONDS,
  LAG_BEFORE_SECONDS,
  MAX_INCIDENTS_PER_SESSION,
  type LagCauseKind,
  type LagIncident,
  type LagKind,
  type LagSensitivity,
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
}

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

function pct(v: number): string {
  return `${Math.round(v)}%`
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

/** One safe sentence of advice for the program that was busiest, or null. Never an automatic change. */
export function suggestionFor(name: string): string | null {
  const k = baseKey(name)
  if (UPDATE_PROCS.has(k)) return 'Windows Update ran during the game: pause updates while gaming (Settings > Windows Update > Pause updates).'
  if (DEFENDER_PROCS.has(k)) return 'Microsoft Defender was scanning during the game: schedule scans for a time you are not playing.'
  if (INDEX_PROCS.has(k)) return 'Windows Search was indexing files during the game: it usually finishes by itself; avoid starting a game right after copying lots of files.'
  if (SYNC_PROCS.has(k)) return `${displayName(name)} was syncing files during the game: pause syncing while you play.`
  if (LAUNCHER_PROCS.has(k)) return `${displayName(name)} was busy (probably a download or update): pause downloads while you play.`
  if (BROWSER_PROCS.has(k)) return `${displayName(name)} was busy in the background: close the browser, or the tabs that play video, while gaming.`
  if (RECORDER_PROCS.has(k)) return `${displayName(name)} was busy: a lower recording quality or encoder load may help.`
  if (BACKUP_PROCS.has(k)) return `${displayName(name)} was busy: schedule backups for a time you are not playing.`
  return null
}

function suggestionForCause(kind: LagCauseKind, suspects: readonly Suspect[]): string | null {
  for (const s of suspects) {
    const hit = suggestionFor(s.name)
    if (hit) return hit
  }
  const top = suspects[0]
  switch (kind) {
    case 'disk':
      return 'Pause downloads and big file copies while you play. If the game is installed on a hard disk, an SSD removes most disk stalls.'
    case 'cpu-process':
      return top ? `${displayName(top.name)} was using a lot of the CPU: close it while gaming if you do not need it.` : null
    case 'cpu-bound':
      return 'The CPU was the limit: lower CPU-heavy settings (view distance, crowd or physics detail) or close other programs.'
    case 'gpu-bound':
      return 'The graphics card was the limit: lower the resolution or graphics quality, or cap the frame rate a little under what it can hold.'
    case 'memory':
      return 'Memory was nearly full: close other programs (browsers especially) before playing.'
    case 'network':
      return 'The connection was nearly full: pause downloads, streams and cloud backups on this PC and other devices, or use a cable instead of Wi-Fi.'
    case 'throttle':
      return 'Windows held the CPU back (heat or a power limit): check cooling and that the power plan is not on a saver mode.'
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
function availability(w: readonly LagSample[]): { have: string[]; lack: string[] } {
  const probe: [string, (s: LagSample) => number | null][] = [
    ['CPU', (s) => s.cpu],
    ['GPU', (s) => s.gpu],
    ['memory', (s) => s.memAvailMb ?? s.memCommitPct],
    ['disk', (s) => s.diskBusy],
    ['network', (s) => s.netBytes],
    ['programs', (s) => (s.procs.length > 0 ? 1 : null)]
  ]
  const have: string[] = []
  const lack: string[] = []
  for (const [name, pick] of probe) (nums(w, pick).length > 0 ? have : lack).push(name)
  return { have, lack }
}

export function analyzeSpike(samples: readonly LagSample[], ev: SpikeEvent): Analysis {
  const { w, b } = splitWindows(samples, ev)
  const causes: Cause[] = []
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
    causes.push({
      kind: 'cpu-process',
      score,
      text: `${displayName(topCpu.name)} was using about ${pct(topCpu.w)} of the CPU (${topCpu.b < 1 ? 'almost nothing' : `about ${pct(topCpu.b)}`} just before)`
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
    const named = ioList[0] && ioTotal > 0 ? `, mostly ${displayName(ioList[0].name)}` : ''
    causes.push({
      kind: 'disk',
      score,
      text: `The disk was ${pct(wBusy)} busy${queue >= 2 ? ` with ${queue.toFixed(queue >= 10 ? 0 : 1)} requests waiting` : ''}${bBusy < 30 ? ` (about ${pct(bBusy)} just before)` : ''}${named}`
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
  let cpuBound: Cause | null = null
  if (sysMax !== null && sysMax >= 95) {
    const score = 0.5 + (bCpu !== null && bCpu <= sysMax - 25 ? 0.2 : 0)
    cpuBound = { kind: 'cpu-bound', score, text: `The whole CPU was at ${pct(sysMax)}${bCpu !== null ? ` (about ${pct(bCpu)} just before)` : ''}` }
  } else if (coreMax !== null && coreMax >= 97 && (gpuMean === null || gpuMean < 90)) {
    const changed = bCore === null || bCore < 90
    cpuBound = {
      kind: 'cpu-bound',
      score: changed ? 0.55 : 0.25,
      text: `One CPU core was at ${pct(coreMax)} while the graphics card was not full${changed ? '' : ' (it was already like that before, so this is background, not the trigger)'}: the game was waiting on one thread`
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
    causes.push({
      kind: 'gpu-bound',
      score: wasFull ? 0.2 : bGpu !== null && bGpu <= 85 ? 0.7 : 0.45,
      text: `The graphics card was at ${pct(wGpu)}${bGpu !== null ? ` (about ${pct(bGpu)} just before)` : ''}${wasFull ? '; it was full before as well, so the game is simply GPU-limited here' : ''}`
    })
  }

  // --- memory
  const minAvail = minOf(nums(w, (s) => s.memAvailMb))
  const maxCommit = maxOf(nums(w, (s) => s.memCommitPct))
  let memScore = 0
  const memBits: string[] = []
  if (minAvail !== null && minAvail < 1000) {
    memScore = Math.max(memScore, minAvail < 500 ? 0.8 : 0.6)
    memBits.push(`only ${Math.round(minAvail)} MB of memory was free`)
  }
  if (maxCommit !== null && maxCommit >= 90) {
    memScore = Math.max(memScore, maxCommit >= 95 ? 0.7 : 0.5)
    memBits.push(`${pct(maxCommit)} of the commit limit was in use`)
  }
  if (memScore > 0) causes.push({ kind: 'memory', score: memScore, text: `Memory was tight: ${memBits.join(', ')}` })

  // --- network
  const wSat = maxOf(nums(w, (s) => s.netSat))
  const wBytes = maxOf(nums(w, (s) => s.netBytes))
  const bBytes = meanOf(nums(b, (s) => s.netBytes)) ?? 0
  let netScore = 0
  let netText = ''
  if (wSat !== null && wSat >= 70) {
    const bSat = meanOf(nums(b, (s) => s.netSat)) ?? 0
    netScore = 0.5 + (wSat - bSat >= 30 ? 0.2 : 0)
    netText = `The network connection was ${pct(wSat)} full`
  } else if (wBytes !== null && wBytes >= 8_000_000 && wBytes >= 3 * Math.max(bBytes, 1_000_000)) {
    netScore = 0.4
    netText = `Network traffic jumped to ${(wBytes / 1_000_000).toFixed(0)} MB/s (${(bBytes / 1_000_000).toFixed(1)} MB/s just before)`
  }
  if (netScore > 0) causes.push({ kind: 'network', score: ev.kind === 'ping' ? netScore : netScore * 0.6, text: netText })

  // --- thermal or power limit
  const minLimit = minOf(nums(w, (s) => s.perfLimit))
  if (minLimit !== null && minLimit < 85) {
    const bLimit = meanOf(nums(b, (s) => s.perfLimit))
    if (bLimit === null || bLimit >= 95) {
      causes.push({ kind: 'throttle', score: minLimit < 60 ? 0.65 : 0.45, text: `Windows held the CPU at ${pct(minLimit)} of its speed (a heat or power limit)` })
    }
  }

  causes.sort((x, y) => y.score - x.score)
  const strong = causes.filter((c) => c.score >= 0.35).slice(0, 4)
  const top = strong[0]
  const second = strong[1]

  let verdict: LagVerdict = 'nothing-obvious'
  if (top) verdict = top.score >= 0.6 && (!second || top.score - second.score >= 0.2) ? 'dominant' : 'probable'

  const what = describeEvent(ev)
  const avail = availability(w)
  const details: string[] = []
  let headline: string
  if (verdict === 'nothing-obvious' || !top) {
    headline = `${what}. Nothing obvious: no reading we can see moved at that moment.`
    details.push(`Looked at: ${avail.have.length > 0 ? avail.have.join(', ') : 'nothing was readable in this window'}.`)
    if (avail.lack.length > 0) details.push(`Not readable here: ${avail.lack.join(', ')}.`)
    details.push('It may come from the game itself (loading or a server hiccup), from the network beyond your router, or from something this app cannot see.')
  } else if (verdict === 'dominant') {
    headline = `${what}. ${top.text}; that is the most likely reason.`
    for (const c of strong.slice(1)) details.push(`Also: ${lowerFirst(c.text)}.`)
  } else {
    const rest = strong.slice(1)
    headline = `${what}. Probably ${lowerFirst(top.text)}${rest.length > 0 ? '; it coincided with other changes too' : ''}.`
    for (const c of rest) details.push(`Coincided with: ${lowerFirst(c.text)}.`)
  }
  const topSuspects = verdict === 'nothing-obvious' || !top ? [] : suspectsFor(top.kind, suspects)
  const suggestion = verdict === 'nothing-obvious' || !top ? null : suggestionForCause(top.kind, topSuspects)
  if (verdict !== 'nothing-obvious' && top && top.kind === 'network') details.push('Windows does not say which program used the network, so no program is named.')
  if (verdict !== 'nothing-obvious' && top && top.kind === 'memory') details.push('Which program used the memory is not recorded.')

  return {
    verdict,
    headline: clip(headline, 240),
    details: details.slice(0, 5).map((d) => clip(d, 220)),
    causes: strong.map((c) => ({ ...c, score: Math.round(c.score * 100) / 100, text: clip(c.text, 200) })),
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

export function describeEvent(ev: SpikeEvent): string {
  const normal = ev.normal
  switch (ev.kind) {
    case 'frametime':
      return `A frame took ${Math.round(ev.value)} ms${normal !== null ? ` (usually about ${normal < 10 ? normal.toFixed(1) : Math.round(normal)} ms)` : ''}`
    case 'fps-drop':
      return `FPS fell to ${Math.round(ev.value)}${normal !== null ? ` (usually about ${Math.round(normal)})` : ''} for ${ev.seconds} s`
    case 'ping':
      return `Ping jumped to ${Math.round(ev.value)} ms${normal !== null ? ` (usually about ${Math.round(normal)} ms)` : ''}`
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

// ---- tracker ---------------------------------------------------------------------------------

export interface TrackerOptions {
  sensitivity: LagSensitivity
  newId: () => string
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
      this.lastHeadline = describeEvent(fed.event)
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
    const a = analyzeSpike(samples, ev)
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
      timeline: buildTimeline(samples, ev.at)
    }
    this.done.push(incident)
    return [incident]
  }
}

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
