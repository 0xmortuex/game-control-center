/** Trim (start/end) maths and waveform helpers. Pure: used by the player, the editor and tests. */
import { MIN_TRIM_MS } from './sounds'

export class TrimError extends Error {
  override name = 'TrimError'
}

export interface Trim {
  startMs: number | null
  endMs: number | null
}

/**
 * Validate and canonicalise a trim. A start of 0 or an end at/after the end of the file means
 * "not trimmed on that side" and becomes null. Raises TrimError for a window that is backwards,
 * shorter than MIN_TRIM_MS, or starts after the end of the file.
 */
export function normalizeTrim(startMs: number | null, endMs: number | null, durationMs: number | null): Trim {
  let start = startMs === null ? null : Math.round(startMs)
  let end = endMs === null ? null : Math.round(endMs)
  if (start !== null && (!Number.isFinite(start) || start < 0)) throw new TrimError(`The trim start must be 0 or more (got ${startMs}).`)
  if (end !== null && (!Number.isFinite(end) || end <= 0)) throw new TrimError(`The trim end must be more than 0 (got ${endMs}).`)
  if (durationMs !== null) {
    if (start !== null && start >= durationMs) throw new TrimError(`The trim start (${start} ms) is after the end of the sound (${durationMs} ms).`)
    if (end !== null && end >= durationMs) end = null
  }
  if (start === 0) start = null
  if (start !== null && end !== null) {
    if (end <= start) throw new TrimError(`The trim ends (${end} ms) before it starts (${start} ms).`)
    if (end - start < MIN_TRIM_MS) throw new TrimError(`The trimmed part must be at least ${MIN_TRIM_MS} ms long.`)
  } else if (end !== null && end < MIN_TRIM_MS) {
    throw new TrimError(`The trimmed part must be at least ${MIN_TRIM_MS} ms long.`)
  } else if (start !== null && durationMs !== null && durationMs - start < MIN_TRIM_MS) {
    throw new TrimError(`The trimmed part must be at least ${MIN_TRIM_MS} ms long.`)
  }
  return { startMs: start, endMs: end }
}

export interface PlaybackWindow {
  offsetSec: number
  /** null = play to the end of the file. */
  lengthSec: number | null
  effectiveMs: number
}

/** Where in the decoded file to start and for how long. Raises TrimError if the start is past the end. */
export function playbackWindow(startMs: number | null, endMs: number | null, durationMs: number): PlaybackWindow {
  const start = startMs ?? 0
  if (start >= durationMs) throw new TrimError(`The trim start (${start} ms) is after the end of the sound (${durationMs} ms).`)
  const end = endMs === null || endMs >= durationMs ? null : endMs
  if (end !== null && end <= start) throw new TrimError(`The trim ends (${end} ms) before it starts (${start} ms).`)
  return {
    offsetSec: start / 1000,
    lengthSec: end === null ? null : (end - start) / 1000,
    effectiveMs: (end ?? durationMs) - start
  }
}

export function msToFraction(ms: number, durationMs: number): number {
  if (durationMs <= 0) return 0
  return Math.min(1, Math.max(0, ms / durationMs))
}

export function fractionToMs(fraction: number, durationMs: number): number {
  return Math.round(Math.min(1, Math.max(0, fraction)) * durationMs)
}

/** The loudest absolute sample of every bucket (across channels), 0..1: what the waveform draws. */
export function peaksFromChannels(channels: readonly Float32Array[], buckets: number): number[] {
  const first = channels[0]
  if (!first) throw new Error('peaksFromChannels needs at least one channel')
  if (!Number.isInteger(buckets) || buckets < 1) throw new Error('peaksFromChannels needs a positive number of buckets')
  const n = first.length
  const out = new Array<number>(buckets).fill(0)
  for (let b = 0; b < buckets; b++) {
    const from = Math.floor((b * n) / buckets)
    const to = Math.floor(((b + 1) * n) / buckets)
    let peak = 0
    for (const ch of channels) {
      for (let i = from; i < to; i++) {
        const v = Math.abs(ch[i] ?? 0)
        if (v > peak) peak = v
      }
    }
    out[b] = Math.min(1, peak)
  }
  return out
}
