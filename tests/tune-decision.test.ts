/**
 * The decision rules, and how often they are wrong. The simulated play sessions carry what real
 * ones carry: a spread between sessions (map, time of day, background load) and a spread between
 * blocks. The same seeds always give the same numbers, so these bounds do not flake.
 */
import { describe, expect, it } from 'vitest'
import { MIN_SESSIONS_PER_ARM, type Arm, type SessionStat } from '../src/shared/autotune'
import { decide, tCritical99 } from '../src/main/boost2/tune-logic'
import { NORMAL_PC, runTrial, type SimModel } from './tune-sim'

const OPTS = { minBlocks: 12, maxSessionsPerArm: 10 }
const stat = (fps1Low: number | null, fpsAvg: number | null, blocks = 60): SessionStat => ({ at: '2026-01-01T00:00:00Z', blocks, fps1Low, fpsAvg })
const arm = (...s: SessionStat[]): Arm => ({ sessions: s })

function rates(model: SimModel, trials: number): { keep: number; drop: number; inconclusive: number; sessions: number } {
  const c = { keep: 0, drop: 0, inconclusive: 0, continue: 0 }
  let sessions = 0
  for (let s = 1; s <= trials; s++) {
    const o = runTrial(model, s)
    c[o.decision.state]++
    sessions += o.sessions
  }
  return { keep: c.keep / trials, drop: c.drop / trials, inconclusive: c.inconclusive / trials, sessions: sessions / trials }
}

describe('simulated trials (300 seeds each)', () => {
  const N = 300

  it('a tweak that truly helps by 5% is kept in most trials, and never dropped as useless', () => {
    const r = rates({ ...NORMAL_PC, effect: 0.05 }, N)
    console.log(`+5%: keep ${(r.keep * 100).toFixed(1)}%  dropped ${(r.drop * 100).toFixed(1)}%  inconclusive ${(r.inconclusive * 100).toFixed(1)}%  mean sessions ${r.sessions.toFixed(1)}`)
    expect(r.keep).toBeGreaterThan(0.7)
    // A real +5% gain must not be thrown away as "no clear difference": at worst it stays undecided.
    expect(r.drop).toBeLessThan(0.02)
  })

  it('a tweak that truly does nothing is almost never kept (false positives stay under 3%)', () => {
    const r = rates({ ...NORMAL_PC, effect: 0 }, N)
    console.log(`0%: keep ${(r.keep * 100).toFixed(1)}%  dropped ${(r.drop * 100).toFixed(1)}%  inconclusive ${(r.inconclusive * 100).toFixed(1)}%  mean sessions ${r.sessions.toFixed(1)}`)
    expect(r.keep).toBeLessThan(0.03)
    // Either way it stays off.
    expect(r.drop + r.inconclusive).toBeGreaterThan(0.97)
  })

  it('a tweak that truly hurts by 5% is dropped, and never kept', () => {
    const r = rates({ ...NORMAL_PC, effect: -0.05 }, N)
    console.log(`-5%: keep ${(r.keep * 100).toFixed(1)}%  dropped ${(r.drop * 100).toFixed(1)}%  inconclusive ${(r.inconclusive * 100).toFixed(1)}%  mean sessions ${r.sessions.toFixed(1)}`)
    expect(r.keep).toBe(0)
    expect(r.drop).toBeGreaterThan(0.97)
  })

  it('a noisier PC (5% between sessions) is not fooled either', () => {
    const r = rates({ ...NORMAL_PC, effect: 0, sessionSd: 0.05 }, N)
    console.log(`0% on a noisy PC: keep ${(r.keep * 100).toFixed(1)}%`)
    expect(r.keep).toBeLessThan(0.03)
  })

  it('a tiny real gain (1%) is rarely kept: the 2% floor applies to the measured effect, which is itself noisy', () => {
    const r = rates({ ...NORMAL_PC, effect: 0.01, sessionSd: 0.01, blockSd: 0.01 }, 300)
    console.log(`+1% (very quiet PC): keep ${(r.keep * 100).toFixed(1)}%`)
    expect(r.keep).toBeLessThan(0.15)
    // On an ordinary PC a 1% gain is below what 10 sessions can see; a lucky draw keeps it now and then (it is a real, if small, gain).
    expect(rates({ ...NORMAL_PC, effect: 0.01 }, 300).keep).toBeLessThan(0.12)
  })
})

describe('the decision rules', () => {
  it('fewer than 3 sessions per side can not prove anything, however large the difference', () => {
    const on = arm(stat(150, 200), stat(151, 201))
    const off = arm(stat(100, 140), stat(101, 141))
    const d = decide(on, off, OPTS)
    expect(d.state).toBe('continue')
    expect(d.reason).toMatch(new RegExp(`at least ${MIN_SESSIONS_PER_ARM} sessions`))
  })

  it('fewer blocks than the minimum is "not enough data", even with 3 sessions each', () => {
    const on = arm(stat(150, 200, 3), stat(151, 201, 3), stat(149, 199, 3))
    const off = arm(stat(100, 140, 3), stat(101, 141, 3), stat(99, 139, 3))
    expect(decide(on, off, OPTS).state).toBe('continue')
    // the same sessions with 6 blocks each (18 per side) are enough
    const on2 = arm(stat(150, 200, 6), stat(151, 201, 6), stat(149, 199, 6))
    const off2 = arm(stat(100, 140, 6), stat(101, 141, 6), stat(99, 139, 6))
    expect(decide(on2, off2, OPTS).state).toBe('keep')
  })

  it('a clear, large gain on the 1% low is kept, with its sample sizes', () => {
    const on = arm(stat(70, 100), stat(71, 101), stat(69, 99), stat(70.5, 100.5))
    const off = arm(stat(60, 100), stat(61, 100), stat(59, 100), stat(60.5, 100))
    const d = decide(on, off, OPTS)
    expect(d.state).toBe('keep')
    expect(d.effect?.metric).toBe('fps1Low')
    expect(d.effect).toMatchObject({ sessionsOn: 4, sessionsOff: 4, blocksOn: 240, blocksOff: 240 })
    expect((d.effect?.diffPercent ?? 0)).toBeGreaterThan(10)
  })

  it('a gain in the average FPS alone is also enough (when the 1% low is not clearly better)', () => {
    const on = arm(stat(60.2, 130), stat(59.8, 131), stat(60.1, 129), stat(60, 130.5))
    const off = arm(stat(60, 100), stat(60.1, 101), stat(59.9, 99), stat(60, 100.5))
    const d = decide(on, off, OPTS)
    expect(d.state).toBe('keep')
    expect(d.effect?.metric).toBe('fpsAvg')
  })

  it('a gain on one number with a loss of more than 3% on the other is not kept', () => {
    const on = arm(stat(70, 90), stat(71, 90.5), stat(69, 89.5), stat(70.5, 90))
    const off = arm(stat(60, 100), stat(61, 101), stat(59, 99), stat(60.5, 100))
    const d = decide(on, off, OPTS)
    expect(d.state).toBe('drop')
    expect(d.reason).toMatch(/lowered the other number/)
  })

  it('a gain under 2% (or under 1 fps) is never kept even when it is statistically visible', () => {
    const on = arm(stat(201.5, 201.5), stat(201.6, 201.6), stat(201.4, 201.4), stat(201.5, 201.5))
    const off = arm(stat(200, 200), stat(200.1, 200.1), stat(199.9, 199.9), stat(200, 200))
    const d = decide(on, off, OPTS)
    expect(d.state).not.toBe('keep')
  })

  it('"no clear difference" is dropped with the reason once a worthwhile gain is ruled out', () => {
    const on = arm(stat(100.1, 140), stat(99.9, 140.2), stat(100.0, 139.8), stat(100.2, 140.1))
    const off = arm(stat(100.0, 140), stat(100.1, 140.1), stat(99.9, 139.9), stat(100.1, 140))
    const d = decide(on, off, OPTS)
    expect(d.state).toBe('drop')
    expect(d.reason).toMatch(/No clear difference/)
  })

  it('stops at the maximum number of sessions with "inconclusive: leave off"', () => {
    // Sessions that swing by 20% with the same middle on both sides: the range never gets narrow enough to say anything.
    const offDelta = [-20, 15, -10, 25, -5, 10, -25, 20, 0, 5]
    const onDelta = [15, -20, 10, -15, 20, -25, 5, -5, 25, -10]
    const make = (deltas: number[], k: number): Arm => arm(...deltas.slice(0, k).map((d) => stat(70 + d * 0.7, 100 + d)))
    expect(decide(make(onDelta, 5), make(offDelta, 5), OPTS).state).toBe('continue')
    const end = decide(make(onDelta, 10), make(offDelta, 10), OPTS)
    expect(end.state).toBe('inconclusive')
    expect(end.reason).toMatch(/leave it off/)
    expect(end.reason).toMatch(/10 sessions on, 10 off/)
  })

  it('the t table for the stricter interval is sane', () => {
    expect(tCritical99(1)).toBeGreaterThan(60)
    expect(tCritical99(4)).toBeCloseTo(4.604)
    expect(tCritical99(500)).toBeCloseTo(2.576)
  })
})
