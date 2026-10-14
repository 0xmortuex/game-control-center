/**
 * The whole measurement path on synthetic FRAME series: frame times per second -> average FPS and a
 * 1% low -> the steady-state filter (warm-up, a capped menu, a stall) -> session summary -> schedule
 * -> decision. No system access; a seeded generator, so the outcome is the same every run.
 */
import { describe, expect, it } from 'vitest'
import { MIN_SESSION_BLOCKS, type Arm } from '../src/shared/autotune'
import { averageFps, lowFps } from '../src/shared/frame-stats'
import { SteadyBlocks, decide, isOnSession, sessionStat, type Decision } from '../src/main/boost2/tune-logic'
import { normal, rng } from './tune-sim'

interface FrameSessionOpts {
  /** Relative change of the frame rate caused by the tweak. */
  effect: number
  level: number
  seconds: number
  seed: number
  /** Seconds after the warm-up that are a menu held at a 60 fps limiter. */
  menuSeconds: number
  /** Seconds (from the start) at which one 400 ms stall happens, or null. */
  stallAt: number | null
}

function playFrameSession(o: FrameSessionOpts): { blocks: ReturnType<SteadyBlocks['result']> } {
  const r = rng(o.seed)
  const b = new SteadyBlocks(0)
  const window: number[][] = []
  for (let t = 0; t < o.seconds; t++) {
    const inMenu = t >= 90 && t < 90 + o.menuSeconds
    const frames: number[] = []
    const fps = inMenu ? 60 : 100 * o.level * (1 + o.effect)
    const n = Math.round(fps)
    for (let i = 0; i < n; i++) {
      if (inMenu) frames.push(1000 / 60)
      else {
        const hitch = r() < 0.005 ? 1.8 + r() * 1.2 : 1
        frames.push((1000 / fps) * Math.exp(0.12 * normal(r) - 0.0072) * hitch)
      }
    }
    if (o.stallAt === t) frames.push(400)
    window.push(frames)
    if (window.length > 10) window.shift()
    const recent = window.flat()
    b.push(t * 1000, { fpsAvg: averageFps(frames), fps1Low: lowFps(recent, 0.01), fps01Low: null, cpuLoad: 40, gpuLoad: 85 }, frames)
  }
  return { blocks: b.result() }
}

function runFrameTrial(effect: number, seed: number): { decision: Decision; sessions: number; arms: boolean[] } {
  const r = rng(seed * 31 + 7)
  const on: Arm = { sessions: [] }
  const off: Arm = { sessions: [] }
  const arms: boolean[] = []
  let decision: Decision = decide(on, off, { minBlocks: 12, maxSessionsPerArm: 10 })
  for (let n = 0; n < 20; n++) {
    const isOn = isOnSession(seed, 'power.minProcessor', n)
    arms.push(isOn)
    const level = 1 + normal(r) * 0.03
    const res = playFrameSession({ effect: isOn ? effect : 0, level, seconds: 90 + 300, seed: seed * 1000 + n, menuSeconds: 40, stallAt: n % 3 === 0 ? 150 : null })
    const stat = sessionStat('2026-01-01T00:00:00Z', res.blocks.blocks, MIN_SESSION_BLOCKS)
    if (!stat) continue
    ;(isOn ? on : off).sessions.push(stat)
    if (n % 2 === 1) {
      decision = decide(on, off, { minBlocks: 12, maxSessionsPerArm: 10 })
      if (decision.state !== 'continue') return { decision, sessions: n + 1, arms }
    }
  }
  return { decision, sessions: 20, arms }
}

describe('frame-level pipeline', () => {
  it('a menu at a limiter and a stall are removed from a session, the warm-up too', () => {
    const res = playFrameSession({ effect: 0, level: 1, seconds: 90 + 120, seed: 9, menuSeconds: 40, stallAt: 150 }).blocks
    expect(res.rejected.warmup).toBe(90)
    expect(res.rejected.capped).toBe(4)
    expect(res.rejected.stall).toBe(1)
    // 120 s after warm-up = 12 blocks, minus 4 menu blocks and 1 stalled block
    expect(res.blocks).toHaveLength(7)
    for (const blk of res.blocks) {
      expect(blk.fpsAvg).toBeGreaterThan(90)
      expect(blk.fpsAvg).toBeLessThan(110)
    }
  })

  it('a tweak that raises the frame rate by 5% is kept', () => {
    const kept = [1, 2, 3].map((s) => runFrameTrial(0.05, s).decision.state)
    console.log('frame-level +5%:', kept.join(', '))
    expect(kept.filter((k) => k === 'keep').length).toBeGreaterThanOrEqual(2)
    expect(kept).not.toContain('drop')
  })

  it('a tweak that does nothing is not kept', () => {
    const states = [1, 2, 3].map((s) => runFrameTrial(0, s).decision.state)
    console.log('frame-level 0%:', states.join(', '))
    expect(states).not.toContain('keep')
  })

  it('a tweak that lowers the frame rate by 5% is dropped', () => {
    const states = [1, 2, 3].map((s) => runFrameTrial(-0.05, s).decision.state)
    console.log('frame-level -5%:', states.join(', '))
    expect(states.every((s) => s === 'drop')).toBe(true)
  })

  it('a game held at a limiter the whole time gives no data at all (an honest "can not tell")', () => {
    const b = new SteadyBlocks(0)
    for (let t = 0; t < 400; t++) b.push(t * 1000, { fpsAvg: 60, fps1Low: 59, fps01Low: null, cpuLoad: 30, gpuLoad: 50 })
    expect(b.result().blocks).toHaveLength(0)
    expect(sessionStat('2026-01-01T00:00:00Z', b.result().blocks, MIN_SESSION_BLOCKS)).toBeNull()
  })
})
