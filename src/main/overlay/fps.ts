/**
 * FPS numbers from the frames PresentMon reports, and the plain reason for every state in
 * which there is no number. Pure: time is passed in, nothing is read from the PC.
 *
 *  - average FPS over the last second of frames;
 *  - 1% low and 0.1% low over the last minute: the FPS of the slowest 1% (0.1%) of frames,
 *    from the mean frame time of those frames. They are only given once there are enough frames
 *    for the number to mean something (100 and 1000), never guessed from fewer.
 *  - a game can have several processes and several swap chains (launcher, overlays, a browser
 *    view): the one that presents the most frames is the game's.
 */
import type { FpsStage } from '../../shared/fps-diag'
import type { Metric } from '../../shared/types'
import { t } from '../i18n'

export const AVG_WINDOW_MS = 1000
export const LOW_WINDOW_MS = 60_000
/** Frames older than this (by arrival) mean the game stopped presenting. */
export const STALE_AFTER_MS = 2500
export const MIN_FRAMES_LOW1 = 100
export const MIN_FRAMES_LOW01 = 1000
/**
 * A capture with no frame after this long (counted from the moment PresentMon was started, not
 * from the request: the helper may spend seconds verifying and copying it first) is "no frames".
 */
export const NO_FRAMES_AFTER_MS = 8000

export interface FrameStream {
  pid: number
  swapChain: string
  frametimesMs: readonly number[]
}

export interface FpsSnapshot {
  fps: Metric
  low1: Metric
  low01: Metric
  /** The process whose frames are shown, null while there are none. */
  pid: number | null
  /** Frames behind the 1% low (the last minute of the chosen stream). */
  frames: number
  /** The FPS number is missing because frames had arrived and then stopped (FPS_REASONS.stalled). */
  stalled: boolean
}

/** FPS from a list of frame times in ms; null for an empty or zero list. */
export function fpsFromFrametimes(frametimesMs: readonly number[]): number | null {
  if (frametimesMs.length === 0) return null
  const total = frametimesMs.reduce((a, b) => a + b, 0)
  return total > 0 ? (1000 * frametimesMs.length) / total : null
}

/** Keep only the frames of the last `windowMs` (frames are in order, newest last). */
export function trimToWindow(frametimesMs: readonly number[], windowMs: number): number[] {
  let sum = 0
  let i = frametimesMs.length - 1
  for (; i >= 0; i--) {
    sum += frametimesMs[i] as number
    if (sum > windowMs) break
  }
  return frametimesMs.slice(Math.max(0, i + 1))
}

/**
 * The "1% low" style number: FPS of the mean of the slowest `fraction` of the frames
 * (at least one frame). Null for no frames.
 */
export function lowFps(frametimesMs: readonly number[], fraction: number): number | null {
  if (frametimesMs.length === 0) return null
  const sorted = [...frametimesMs].sort((a, b) => b - a)
  const n = Math.max(1, Math.ceil(sorted.length * fraction))
  const worst = sorted.slice(0, n)
  const mean = worst.reduce((a, b) => a + b, 0) / n
  return mean > 0 ? 1000 / mean : null
}

/** The texts are read when they are shown (getters on FPS_REASONS), so they follow the app's language. */
export interface FpsReason {
  readonly long: string
  readonly short: string
  /** Which step of the capture this reason belongs to (the diagnostics panel groups by it). */
  stage: FpsStage
}

export const FPS_REASONS = {
  noGame: {
    get short() {
      return t('overlay.reason.noGame.short')
    },
    get long() {
      return t('overlay.reason.noGame.long')
    },
    stage: 'no-game'
  },
  safeMode: {
    get short() {
      return t('overlay.reason.safeMode.short')
    },
    get long() {
      return t('overlay.reason.safeMode.long')
    },
    stage: 'safe-mode'
  },
  setupHelper: {
    get short() {
      return t('overlay.reason.setupHelper.short')
    },
    get long() {
      return t('overlay.reason.setupHelper.long')
    },
    stage: 'helper-missing'
  },
  waitingHelper: {
    get short() {
      return t('overlay.reason.waitingHelper.short')
    },
    get long() {
      return t('overlay.reason.waitingHelper.long')
    },
    stage: 'helper-waiting'
  },
  startingCapture: {
    get short() {
      return t('overlay.reason.startingCapture.short')
    },
    get long() {
      return t('overlay.reason.startingCapture.long')
    },
    stage: 'starting'
  },
  /** A protected game (anti-cheat) has only just started: the ETW capture waits so it cannot disturb the game's login. */
  protectedWait: {
    get short() {
      return t('overlay.reason.protectedWait.short')
    },
    get long() {
      return t('overlay.reason.protectedWait.long')
    },
    stage: 'starting'
  },
  /**
   * The capture runs and nothing has been counted yet. The controller replaces this by the
   * specific no-rows / no-match / no-usable reason from the helper's counts (see fps-diag.ts).
   */
  notPresenting: {
    get short() {
      return t('overlay.reason.notPresenting.short')
    },
    get long() {
      return t('overlay.reason.notPresenting.long')
    },
    stage: 'no-rows'
  },
  stalled: {
    get short() {
      return t('overlay.reason.stalled.short')
    },
    get long() {
      return t('overlay.reason.stalled.long')
    },
    stage: 'stalled'
  },
  hidden: {
    get short() {
      return t('overlay.reason.hidden.short')
    },
    get long() {
      return t('overlay.reason.hidden.long')
    },
    stage: 'hidden'
  }
} as const satisfies Record<string, FpsReason>

export function helperErrorReason(message: string): FpsReason {
  return { short: t('overlay.reason.helperError.short'), long: t('overlay.reason.helperError.long', { message }), stage: 'helper-error' }
}

export function captureRefusedReason(message: string): FpsReason {
  return { short: t('overlay.reason.refused.short'), long: t('overlay.reason.refused.long', { message }), stage: 'launch-failed' }
}

/** PresentMon ended on its own. `code` is its exit code, `detail` the last thing it wrote to stderr. */
export function captureStoppedReason(detail: string | null, code: number | null = null): FpsReason {
  const short = code === null ? t('overlay.reason.stopped.short') : t('overlay.reason.stoppedCode.short', { code })
  let long: string
  if (code === null) long = detail ? t('overlay.reason.stoppedDetail.long', { detail }) : t('overlay.reason.stopped.long')
  else long = detail ? t('overlay.reason.stoppedCodeDetail.long', { code, detail }) : t('overlay.reason.stoppedCode.long', { code })
  return { short, long, stage: 'exited' }
}

export function missing(reason: FpsReason): Metric {
  return { value: null, unavailable: reason.long, short: reason.short }
}

function ok(value: number): Metric {
  return { value, unavailable: null }
}

interface Stored {
  at: number
  ms: number
}

export class FpsTracker {
  private streams = new Map<string, { pid: number; frames: Stored[] }>()
  private chosen: string | null = null

  /** Add a batch of frames that arrived at `now`. */
  add(streams: readonly FrameStream[], now: number): void {
    for (const s of streams) {
      const key = `${s.pid}:${s.swapChain}`
      let entry = this.streams.get(key)
      if (!entry) {
        entry = { pid: s.pid, frames: [] }
        this.streams.set(key, entry)
      }
      for (const ms of s.frametimesMs) entry.frames.push({ at: now, ms })
    }
    this.prune(now)
  }

  reset(): void {
    this.streams.clear()
    this.chosen = null
  }

  private prune(now: number): void {
    for (const [key, entry] of this.streams) {
      // Keep the last LOW_WINDOW_MS of frame time, and drop a stream that went silent for a minute.
      const kept = trimToWindow(
        entry.frames.map((f) => f.ms),
        LOW_WINDOW_MS
      )
      entry.frames = entry.frames.slice(entry.frames.length - kept.length)
      const newest = entry.frames[entry.frames.length - 1]
      if (!newest || now - newest.at > LOW_WINDOW_MS) {
        this.streams.delete(key)
        if (this.chosen === key) this.chosen = null
      }
    }
  }

  /** The stream that presents the most frames lately; the current one is kept unless another clearly leads. */
  private pick(now: number): string | null {
    let best: string | null = null
    let bestCount = 0
    const counts = new Map<string, number>()
    for (const [key, entry] of this.streams) {
      const n = entry.frames.filter((f) => now - f.at <= STALE_AFTER_MS).length
      counts.set(key, n)
      if (n > bestCount) {
        best = key
        bestCount = n
      }
    }
    if (best === null) {
      // Nothing presented lately: keep the stream that presented last, so "stalled" can be said.
      let newest = -Infinity
      for (const [key, entry] of this.streams) {
        const at = entry.frames[entry.frames.length - 1]?.at ?? -Infinity
        if (at > newest) {
          newest = at
          best = key
        }
      }
      this.chosen = best
      return best
    }
    const current = this.chosen !== null ? (counts.get(this.chosen) ?? 0) : 0
    if (this.chosen !== null && current > 0 && bestCount <= current * 1.5) return this.chosen
    this.chosen = best
    return best
  }

  /** PIDs that presented a frame in the last STALE_AFTER_MS (the processes whose frames are being counted). */
  presentingPids(now: number): Set<number> {
    const out = new Set<number>()
    for (const entry of this.streams.values()) {
      const newest = entry.frames[entry.frames.length - 1]
      if (newest && now - newest.at <= STALE_AFTER_MS) out.add(entry.pid)
    }
    return out
  }

  /** Numbers now. `idleReason` is what to say when there is nothing to show yet. */
  snapshot(now: number, idleReason: FpsReason = FPS_REASONS.notPresenting): FpsSnapshot {
    this.prune(now)
    const key = this.pick(now)
    const entry = key === null ? null : this.streams.get(key)
    if (!entry || entry.frames.length === 0) {
      const none = missing(idleReason)
      return { fps: none, low1: none, low01: none, pid: null, frames: 0, stalled: idleReason === FPS_REASONS.stalled }
    }
    const newest = entry.frames[entry.frames.length - 1] as Stored
    const times = entry.frames.map((f) => f.ms)
    if (now - newest.at > STALE_AFTER_MS) {
      const none = missing(FPS_REASONS.stalled)
      return { fps: none, low1: none, low01: none, pid: entry.pid, frames: times.length, stalled: true }
    }
    const avg = fpsFromFrametimes(trimToWindow(times, AVG_WINDOW_MS))
    const n = times.length
    const low = (fraction: number, min: number, label: string): Metric => {
      if (n < min) {
        return { value: null, unavailable: t('overlay.reason.collecting.long', { label, min, count: n }), short: t('overlay.reason.collecting.short', { count: n, min }) }
      }
      const v = lowFps(times, fraction)
      return v === null ? missing(FPS_REASONS.stalled) : ok(Math.round(v))
    }
    return {
      fps: avg === null ? missing(FPS_REASONS.stalled) : ok(Math.round(avg)),
      low1: low(0.01, MIN_FRAMES_LOW1, t('overlay.row.low1')),
      low01: low(0.001, MIN_FRAMES_LOW01, t('overlay.row.low01')),
      pid: entry.pid,
      frames: n,
      stalled: avg === null
    }
  }
}
