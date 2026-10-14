/**
 * Frame-time maths shared by the main process (session summary) and the Overlay page (live graph).
 * Pure; no clock, no Node modules.
 */

/** Same minimums as the live overlay: a 1% low from fewer than 100 frames is not given. */
export const MIN_FRAMES_LOW1 = 100
export const MIN_FRAMES_LOW01 = 1000

/** A frame counts as a spike when it took over this many times the recent average and over MIN_SPIKE_MS. */
export const SPIKE_FACTOR = 3
export const MIN_SPIKE_MS = 20

export function averageFps(frametimesMs: readonly number[]): number | null {
  if (frametimesMs.length === 0) return null
  const total = frametimesMs.reduce((a, b) => a + b, 0)
  return total > 0 ? (1000 * frametimesMs.length) / total : null
}

/** FPS of the mean of the slowest `fraction` of the frames (at least one); null for none. */
export function lowFps(frametimesMs: readonly number[], fraction: number): number | null {
  if (frametimesMs.length === 0) return null
  const sorted = [...frametimesMs].sort((a, b) => b - a)
  const n = Math.max(1, Math.ceil(sorted.length * fraction))
  const worst = sorted.slice(0, n)
  const mean = worst.reduce((a, b) => a + b, 0) / n
  return mean > 0 ? 1000 / mean : null
}

export interface FrameWindowStats {
  frames: number
  avgFps: number | null
  /** null while there are fewer than MIN_FRAMES_LOW1 frames. */
  low1Fps: number | null
  /** null while there are fewer than MIN_FRAMES_LOW01 frames. */
  low01Fps: number | null
  maxMs: number | null
  spikes: number
}

/** Counts spikes in an ordered list the same way the session recorder does (running average, alpha 0.05). */
export function countSpikes(frametimesMs: readonly number[]): number {
  let ema: number | null = null
  let spikes = 0
  let seen = 0
  for (const ms of frametimesMs) {
    if (ema !== null && seen > 30 && ms > MIN_SPIKE_MS && ms > SPIKE_FACTOR * ema) spikes++
    ema = ema === null ? ms : ema * 0.95 + ms * 0.05
    seen++
  }
  return spikes
}

export function windowStats(frametimesMs: readonly number[]): FrameWindowStats {
  const n = frametimesMs.length
  let max: number | null = null
  for (const ms of frametimesMs) if (max === null || ms > max) max = ms
  return {
    frames: n,
    avgFps: averageFps(frametimesMs),
    low1Fps: n >= MIN_FRAMES_LOW1 ? lowFps(frametimesMs, 0.01) : null,
    low01Fps: n >= MIN_FRAMES_LOW01 ? lowFps(frametimesMs, 0.001) : null,
    maxMs: max,
    spikes: countSpikes(frametimesMs)
  }
}
