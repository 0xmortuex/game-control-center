import { describe, expect, it } from 'vitest'
import { percentile, qualityStats, verdictFor, VERDICT_LIMITS } from '../src/main/netq/stats'
import type { QualityStats } from '../src/shared/netq'
import type { PingSample } from '../src/shared/types'

const s = (ms: number | null, at = 0): PingSample => ({ at, ms })
const series = (values: (number | null)[]): PingSample[] => values.map((v, i) => s(v, i))

describe('percentile', () => {
  it('is null for no values', () => {
    expect(percentile([], 95)).toBeNull()
  })
  it('returns the only value for one sample, whatever p is', () => {
    expect(percentile([42], 0)).toBe(42)
    expect(percentile([42], 50)).toBe(42)
    expect(percentile([42], 100)).toBe(42)
  })
  it('uses nearest rank and never interpolates', () => {
    const hundred = Array.from({ length: 100 }, (_, i) => i + 1)
    expect(percentile(hundred, 95)).toBe(95)
    expect(percentile(hundred, 50)).toBe(50)
    expect(percentile(hundred, 100)).toBe(100)
    expect(percentile([10, 20, 30, 40], 50)).toBe(20)
    expect(percentile([40, 10, 30, 20], 95)).toBe(40) // input order does not matter
  })
  it('does not change the array it is given', () => {
    const v = [3, 1, 2]
    percentile(v, 50)
    expect(v).toEqual([3, 1, 2])
  })
  it('rejects p outside 0..100', () => {
    expect(() => percentile([1], 101)).toThrow(RangeError)
    expect(() => percentile([1], -1)).toThrow(RangeError)
    expect(() => percentile([1], Number.NaN)).toThrow(RangeError)
  })
})

describe('qualityStats', () => {
  it('handles an empty window', () => {
    const st = qualityStats([])
    expect(st).toEqual({ count: 0, received: 0, lossPercent: 0, last: null, min: null, avg: null, max: null, p95: null, jitter: null })
  })
  it('handles one sample: no jitter, p95 is the sample', () => {
    const st = qualityStats(series([12]))
    expect(st.count).toBe(1)
    expect(st.avg).toBe(12)
    expect(st.p95).toBe(12)
    expect(st.min).toBe(12)
    expect(st.max).toBe(12)
    expect(st.jitter).toBeNull()
    expect(st.lossPercent).toBe(0)
  })
  it('handles one lost sample', () => {
    const st = qualityStats(series([null]))
    expect(st.lossPercent).toBe(100)
    expect(st.received).toBe(0)
    expect(st.avg).toBeNull()
    expect(st.p95).toBeNull()
    expect(st.last).toBeNull()
  })
  it('counts loss without letting lost samples touch latency', () => {
    const st = qualityStats(series([10, 20, null, 14]))
    expect(st.count).toBe(4)
    expect(st.received).toBe(3)
    expect(st.lossPercent).toBe(25)
    expect(st.avg).toBeCloseTo(44 / 3)
    expect(st.min).toBe(10)
    expect(st.max).toBe(20)
    expect(st.last).toBe(14)
  })
  it('computes jitter as the mean difference between consecutive answers', () => {
    expect(qualityStats(series([10, 20, 10, 20])).jitter).toBeCloseTo(10)
    expect(qualityStats(series([10, null, 14])).jitter).toBe(4) // the gap is skipped, not counted as zero
    expect(qualityStats(series([5, 5, 5])).jitter).toBe(0)
  })
  it('reports p95 of the answered samples', () => {
    const v = Array.from({ length: 20 }, (_, i) => i + 1)
    expect(qualityStats(series(v)).p95).toBe(19)
  })
})

describe('verdictFor', () => {
  const base: QualityStats = { count: 60, received: 60, lossPercent: 0, last: 20, min: 18, avg: 20, max: 24, p95: 23, jitter: 2 }
  const v = (patch: Partial<QualityStats>) => verdictFor({ ...base, ...patch })

  it('gives no verdict on too little data', () => {
    expect(v({ count: 9 }).kind).toBe('unknown')
    expect(v({ count: 0, received: 0, avg: null, p95: null, jitter: null }).kind).toBe('unknown')
  })
  it('says good for steady low latency', () => {
    const r = v({})
    expect(r.kind).toBe('good')
    expect(r.text).toMatch(/good for online games/i)
  })
  it('says losing packets at the loss limit, before anything else', () => {
    expect(v({ lossPercent: VERDICT_LIMITS.losingLossPercent - 0.1 }).kind).not.toBe('losing')
    expect(v({ lossPercent: VERDICT_LIMITS.losingLossPercent }).kind).toBe('losing')
    expect(v({ lossPercent: 30, jitter: 90, avg: 300, p95: 900 }).kind).toBe('losing')
  })
  it('says spiky for high jitter', () => {
    expect(v({ jitter: VERDICT_LIMITS.spikyJitterMs - 0.1 }).kind).toBe('good')
    expect(v({ jitter: VERDICT_LIMITS.spikyJitterMs }).kind).toBe('spiky')
  })
  it('says spiky for a slow tail far from the average', () => {
    expect(v({ avg: 20, p95: 70 }).kind).toBe('spiky') // 70 >= max(50, 60)
    expect(v({ avg: 20, p95: 59 }).kind).toBe('good')
  })
  it('says slow for a steady high average', () => {
    expect(v({ avg: 130, p95: 140, jitter: 3 }).kind).toBe('slow')
  })
  it('says fair between good and bad', () => {
    expect(v({ lossPercent: 1.5 }).kind).toBe('fair')
    expect(v({ avg: 90, p95: 105, jitter: 5 }).kind).toBe('fair')
  })
  it('never invents a verdict when there are samples but no answers', () => {
    const r = verdictFor({ count: 20, received: 0, lossPercent: 100, last: null, min: null, avg: null, max: null, p95: null, jitter: null })
    expect(r.kind).toBe('losing')
    const odd = verdictFor({ count: 20, received: 20, lossPercent: 0, last: null, min: null, avg: null, max: null, p95: null, jitter: null })
    expect(odd.kind).toBe('unknown')
  })
})
