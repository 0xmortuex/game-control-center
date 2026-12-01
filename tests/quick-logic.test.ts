/** Boost Quick test, the pure parts: schedule, per-part steady filter, verdict and what is done about it. */
import { describe, expect, it } from 'vitest'
import type { Reading } from '../src/main/boost2/compare'
import {
  MEASURE_SECONDS,
  MIN_PAIRS,
  PART_SECONDS,
  PartAccumulator,
  QUICK_PLAN,
  SETTLE_SECONDS,
  TOTAL_SECONDS,
  endPlan,
  judge,
  pairedEffect,
  partPhase,
  planPairs,
  progressOf,
  switchFor,
  undoPlan,
  type PartResult
} from '../src/main/boost2/quick-logic'
import { normal, rng } from './tune-sim'

const R = (fpsAvg: number | null, gpu: number | null = 80): Reading => ({ fpsAvg, fps1Low: null, fps01Low: null, cpuLoad: 40, gpuLoad: gpu })
const none = { warmup: 0, idle: 0, stall: 0, capped: 0, gap: 0 }
const part = (arm: 'on' | 'off', avgFps: number | null, low1: number | null = null, blocks = 4): PartResult => ({ arm, blocks, avgFps, low1, rejected: { ...none } })

/** Parts in plan order whose value is `base` plus `gain` when on, plus a per-part wiggle. */
function parts(gain: number, opts: { base?: number; lowGain?: number | null; drift?: number; wiggle?: number[] } = {}): PartResult[] {
  const base = opts.base ?? 100
  const wiggle = opts.wiggle ?? [0.3, -0.2, 0.1, -0.4, 0.2, 0.3, -0.1, -0.2]
  return QUICK_PLAN.map((arm, i) => {
    const level = base + (opts.drift ?? 0) * i + (wiggle[i] ?? 0)
    const avg = level + (arm === 'on' ? gain : 0)
    const low = opts.lowGain === null ? null : 0.6 * level + (arm === 'on' ? (opts.lowGain ?? gain * 0.6) : 0)
    return part(arm, avg, low)
  })
}

describe('schedule', () => {
  it('fits one sitting of 5 to 8 minutes', () => {
    expect(PART_SECONDS).toBe(SETTLE_SECONDS + MEASURE_SECONDS)
    expect(TOTAL_SECONDS).toBeGreaterThanOrEqual(5 * 60)
    expect(TOTAL_SECONDS).toBeLessThanOrEqual(8 * 60)
    expect(MEASURE_SECONDS % 10).toBe(0)
  })

  it('has as many on as off parts, and every adjacent pair is one off and one on', () => {
    expect(QUICK_PLAN.filter((a) => a === 'on')).toHaveLength(QUICK_PLAN.length / 2)
    const pairs = planPairs()
    expect(pairs).toHaveLength(QUICK_PLAN.length / 2)
    expect(pairs.length).toBeGreaterThanOrEqual(MIN_PAIRS)
    for (const [i, j] of pairs) expect(new Set([QUICK_PLAN[i], QUICK_PLAN[j]])).toEqual(new Set(['on', 'off']))
  })

  it('balances a straight and a curved drift: same mean position and mean squared position for on and off', () => {
    const pos = (arm: string): number[] => QUICK_PLAN.map((a, i) => (a === arm ? i + 1 : 0)).filter((p) => p > 0)
    const sum = (xs: number[], f: (x: number) => number): number => xs.reduce((s, x) => s + f(x), 0)
    expect(sum(pos('on'), (x) => x)).toBe(sum(pos('off'), (x) => x))
    expect(sum(pos('on'), (x) => x * x)).toBe(sum(pos('off'), (x) => x * x))
  })

  it('a steady drift alone is not read as an effect of the boost', () => {
    const v = judge(parts(0, { drift: 3, wiggle: [0, 0, 0, 0, 0, 0, 0, 0] }))
    expect(v.outcome).toBe('no-clear-difference')
  })

  it('each part settles first, then measures', () => {
    expect(partPhase(0)).toBe('settling')
    expect(partPhase(SETTLE_SECONDS - 1)).toBe('settling')
    expect(partPhase(SETTLE_SECONDS)).toBe('measuring')
    expect(partPhase(PART_SECONDS - 1)).toBe('measuring')
    expect(partPhase(PART_SECONDS)).toBe('done')
  })

  it('progress counts down the part and the whole test', () => {
    const p0 = progressOf(0, 0, false, 0)
    expect(p0).toMatchObject({ part: 1, parts: QUICK_PLAN.length, arm: 'off', phase: 'settling', secondsLeftInPart: PART_SECONDS, secondsLeftTotal: TOTAL_SECONDS })
    const p = progressOf(2, SETTLE_SECONDS + 5, false, 7)
    expect(p).toMatchObject({ part: 3, arm: QUICK_PLAN[2], phase: 'measuring', secondsLeftInPart: PART_SECONDS - SETTLE_SECONDS - 5, blocks: 7 })
    expect(p.secondsLeftTotal).toBe(p.secondsLeftInPart + 5 * PART_SECONDS)
    expect(progressOf(3, 0, true, 0).phase).toBe('switching')
  })
})

describe('one part', () => {
  const frames = (fps: number, slow = 0): number[] => [...Array.from({ length: Math.round(fps) - slow }, () => 1000 / fps), ...Array.from({ length: slow }, () => 2000 / fps)]

  it('averages the steady blocks and computes its own 1% low from their frames only', () => {
    const r = rng(3)
    const acc = new PartAccumulator('on', 0)
    for (let i = 1; i <= MEASURE_SECONDS; i++) {
      const fps = 100 + normal(r) * 3
      acc.push(i * 1000, R(fps), frames(fps, 1))
    }
    const res = acc.result()
    expect(res.blocks).toBe(4)
    expect(res.avgFps).toBeGreaterThan(97)
    expect(res.avgFps).toBeLessThan(103)
    // The slowest 1% are the doubled frames: about half the frame rate.
    expect(res.low1).toBeGreaterThan(45)
    expect(res.low1).toBeLessThan(55)
  })

  it('a block with an alt-tab stall is left out, and so are its frames', () => {
    const r = rng(4)
    const acc = new PartAccumulator('off', 0)
    for (let i = 1; i <= MEASURE_SECONDS; i++) {
      const fps = 100 + normal(r) * 3
      const f = frames(fps)
      if (i === 5) f.push(900) // alt-tab
      acc.push(i * 1000, R(fps), f)
    }
    const res = acc.result()
    expect(res.blocks).toBe(3)
    expect(res.rejected.stall).toBe(1)
    // Had the 900 ms frame been kept, the 1% low would be far lower.
    expect(res.low1).toBeGreaterThan(90)
  })

  it('a frame rate held at a cap is not steady play', () => {
    const acc = new PartAccumulator('on', 0)
    for (let i = 1; i <= MEASURE_SECONDS; i++) acc.push(i * 1000, R(60), frames(60))
    const res = acc.result()
    expect(res.blocks).toBe(0)
    expect(res.rejected.capped).toBe(4)
    expect(res.avgFps).toBeNull()
  })
})

describe('verdict', () => {
  it('better: names both numbers, says "in this session" and gives the 95% range', () => {
    const v = judge(parts(8))
    expect(v.outcome).toBe('better')
    expect(v.sentence).toMatch(/^Boost gave \+8(\.\d)? avg FPS and \+[\d.]+ 1% low in this session \(95% range /)
    if (v.outcome !== 'not-enough') expect(v.avg.pairs).toBe(4)
  })

  it('worse', () => {
    const v = judge(parts(-8))
    expect(v.outcome).toBe('worse')
    expect(v.sentence).toMatch(/^Boost made it worse in this session: -8/)
  })

  it('a clear but tiny difference is "no clear difference" (the 2% / 1 fps floor)', () => {
    const v = judge(parts(0.8, { wiggle: [0, 0.01, 0, -0.01, 0.01, 0, 0, -0.01] }))
    if (v.outcome === 'not-enough') throw new Error('expected a verdict')
    expect(v.avg.ci95[0]).toBeGreaterThan(0)
    expect(v.outcome).toBe('no-clear-difference')
    expect(v.sentence).toMatch(/^No clear difference in this session/)
  })

  it('noise is "no clear difference"', () => {
    const v = judge(parts(0.5, { wiggle: [3, -4, 2, 5, -3, 1, -2, 4] }))
    expect(v.outcome).toBe('no-clear-difference')
  })

  it('one number up and the other down is not a win', () => {
    const v = judge(parts(8, { lowGain: -8 }))
    expect(v.outcome).toBe('no-clear-difference')
    expect(v.sentence).toMatch(/one number went up and the other down/)
  })

  it('without a 1% low the sentence says so', () => {
    const v = judge(parts(8, { lowGain: null }))
    expect(v.outcome).toBe('better')
    expect(v.sentence).toMatch(/the 1% low had too few frames to judge/)
  })

  it('too few usable pairs is "not enough steady play" with the reason, never a verdict', () => {
    const ps = parts(20)
    // Two parts were menus / alt-tab: their pairs are gone, only 2 of 4 pairs are left.
    ps[0] = { ...part('off', null, null, 0), rejected: { ...none, idle: 3, stall: 1 } }
    ps[5] = { ...part('off', 90, 50, 1), rejected: { ...none, capped: 3 } }
    const v = judge(ps)
    expect(v.outcome).toBe('not-enough')
    expect(v.usablePairs).toBe(2)
    expect(v.sentence).toBe('Not enough steady play to judge: 2 of 4 off/on pairs had enough (at least 3 needed). Left out: 3 menu/idle blocks, 1 stall blocks, 3 capped blocks.')
  })

  it('no readings at all says so', () => {
    const v = judge(QUICK_PLAN.map((arm) => part(arm, null, null, 0)))
    expect(v.outcome).toBe('not-enough')
    expect(v.sentence).toMatch(/No FPS readings arrived/)
  })

  it('the paired interval uses t with n - 1 degrees of freedom', () => {
    const e = pairedEffect([
      { on: 11, off: 10 },
      { on: 12, off: 10 },
      { on: 13, off: 10 }
    ])
    if (!e) throw new Error('expected an effect')
    // mean 2, sd 1, n 3: 2 +- 4.303 * 1 / sqrt(3)
    expect(e.diff).toBe(2)
    expect(e.ci95[0]).toBeCloseTo(2 - 4.303 / Math.sqrt(3), 6)
    expect(e.ci95[1]).toBeCloseTo(2 + 4.303 / Math.sqrt(3), 6)
    expect(pairedEffect([{ on: 1, off: 0 }, { on: 1, off: 0 }])).toBeNull()
  })
})

describe('what is done about it', () => {
  it('worse turns the boost off for this game: put back now, auto-apply off, Undo offered', () => {
    expect(endPlan('worse', { applied: true, auto: true })).toEqual({ boostOn: false, autoOff: true, action: 'turned-off', canUndo: true })
    expect(endPlan('worse', { applied: true, auto: false })).toEqual({ boostOn: false, autoOff: false, action: 'turned-off', canUndo: true })
    expect(endPlan('worse', { applied: false, auto: true })).toEqual({ boostOn: false, autoOff: true, action: 'turned-off', canUndo: true })
  })

  it('worse when the boost was not on in any way: it just stays off, nothing to undo', () => {
    expect(endPlan('worse', { applied: false, auto: false })).toEqual({ boostOn: false, autoOff: false, action: 'none', canUndo: false })
  })

  it('no clear difference: put back as it was, offer to turn it off (never automatic)', () => {
    expect(endPlan('no-clear-difference', { applied: true, auto: true })).toEqual({ boostOn: true, autoOff: false, action: 'offer-off', canUndo: false })
    expect(endPlan('no-clear-difference', { applied: false, auto: false })).toEqual({ boostOn: false, autoOff: false, action: 'none', canUndo: false })
  })

  it('better keeps it on', () => {
    expect(endPlan('better', { applied: false, auto: false })).toMatchObject({ boostOn: true, autoOff: false, action: 'none' })
    expect(endPlan('better', { applied: true, auto: true })).toMatchObject({ boostOn: true, autoOff: false, action: 'none' })
  })

  it('not enough data and an early end put back exactly the state from before the test', () => {
    for (const outcome of ['not-enough', 'ended'] as const) {
      for (const applied of [true, false]) {
        for (const auto of [true, false]) expect(endPlan(outcome, { applied, auto })).toEqual({ boostOn: applied, autoOff: false, action: 'none', canUndo: false })
      }
    }
  })

  it('switches only what differs', () => {
    expect(switchFor(true, false)).toBe('apply')
    expect(switchFor(false, true)).toBe('restore')
    expect(switchFor(true, true)).toBeNull()
    expect(switchFor(false, false)).toBeNull()
  })

  it('undo goes back to the state from before', () => {
    expect(undoPlan({ applied: true, auto: true }, true)).toEqual({ autoOn: true, apply: true })
    expect(undoPlan({ applied: false, auto: true }, true)).toEqual({ autoOn: true, apply: false })
    expect(undoPlan({ applied: true, auto: false }, false)).toEqual({ autoOn: false, apply: true })
  })
})
