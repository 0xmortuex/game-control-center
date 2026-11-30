/**
 * Pure statistics and the plain-English verdict for one target's rolling
 * window. A lost sample has ms = null; it counts for loss, never for latency.
 */
import { NETQ_MIN_SAMPLES_FOR_VERDICT, type QualityStats, type Verdict } from '../../shared/netq'
import type { PingSample } from '../../shared/types'
import { t } from '../i18n'

/** Verdict thresholds in one place; the tests pin them. All times in ms, loss in percent. */
export const VERDICT_LIMITS = {
  /** At or above this loss the line is "losing packets". */
  losingLossPercent: 2,
  /** Mean consecutive difference at or above this is "spiky". */
  spikyJitterMs: 15,
  /** p95 at or above max(avg * ratio, avg + extra) is "spiky": the slow tail is far from the typical value. */
  spikyP95Ratio: 2.5,
  spikyP95ExtraMs: 40,
  /** Average at or above this is "slow" (high delay but steady). */
  slowAvgMs: 100,
  /** "Good" needs p95 under this and loss under goodLossPercent. */
  goodP95Ms: 100,
  goodLossPercent: 1
} as const

/**
 * Nearest-rank percentile (p in 0..100) of numbers. Empty -> null; one value
 * -> that value for every p. Does not interpolate: it never returns a number
 * that was not measured.
 */
export function percentile(values: readonly number[], p: number): number | null {
  if (!(p >= 0 && p <= 100)) throw new RangeError(`percentile p must be between 0 and 100, got ${p}`)
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length))
  return sorted[Math.min(rank, sorted.length) - 1] as number
}

export function qualityStats(samples: readonly PingSample[]): QualityStats {
  const count = samples.length
  const last = count > 0 ? (samples[count - 1] as PingSample).ms : null
  const ok = samples.map((s) => s.ms).filter((v): v is number => v !== null)
  const lossPercent = count === 0 ? 0 : ((count - ok.length) / count) * 100
  if (ok.length === 0) return { count, received: 0, lossPercent, last, min: null, avg: null, max: null, p95: null, jitter: null }
  const avg = ok.reduce((a, b) => a + b, 0) / ok.length
  let jitter: number | null = null
  if (ok.length >= 2) {
    let sum = 0
    for (let i = 1; i < ok.length; i++) sum += Math.abs((ok[i] as number) - (ok[i - 1] as number))
    jitter = sum / (ok.length - 1)
  }
  return {
    count,
    received: ok.length,
    lossPercent,
    last,
    min: Math.min(...ok),
    avg,
    max: Math.max(...ok),
    p95: percentile(ok, 95),
    jitter
  }
}

export function verdictFor(stats: QualityStats): Verdict {
  const L = VERDICT_LIMITS
  if (stats.count < NETQ_MIN_SAMPLES_FOR_VERDICT) {
    return { kind: 'unknown', text: t('network.verdictText.few', { count: stats.count, needed: NETQ_MIN_SAMPLES_FOR_VERDICT }) }
  }
  if (stats.lossPercent >= L.losingLossPercent) {
    return { kind: 'losing', text: t('network.verdictText.losing') }
  }
  if (stats.avg === null || stats.p95 === null) {
    // Cannot happen with loss under the limit and enough samples, but never guess a verdict from nothing.
    return { kind: 'unknown', text: t('network.verdictText.none') }
  }
  const spikyJitter = stats.jitter !== null && stats.jitter >= L.spikyJitterMs
  const spikyTail = stats.p95 >= Math.max(stats.avg * L.spikyP95Ratio, stats.avg + L.spikyP95ExtraMs)
  if (spikyJitter || spikyTail) {
    return { kind: 'spiky', text: t('network.verdictText.spiky') }
  }
  if (stats.avg >= L.slowAvgMs) {
    return { kind: 'slow', text: t('network.verdictText.slow') }
  }
  if (stats.p95 < L.goodP95Ms && stats.lossPercent < L.goodLossPercent) {
    return { kind: 'good', text: t('network.verdictText.good') }
  }
  return { kind: 'fair', text: t('network.verdictText.fair') }
}
