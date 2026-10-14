/** Synthetic play-session generator shared by the auto-tune simulation tests. No system access. */
import type { Arm, SessionStat } from '../src/shared/autotune'
import { decide, isOnSession, type Decision } from '../src/main/boost2/tune-logic'

/** Small deterministic generator (mulberry32) and a normal draw on top of it. */
export function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
export function normal(r: () => number): number {
  let u = 0
  while (u === 0) u = r()
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r())
}

export interface SimModel {
  /** Relative change of the tweak (0.05 = +5%). */
  effect: number
  /** Session-to-session spread (map, time of day, background load), relative. */
  sessionSd: number
  /** Block-to-block spread inside a session, relative. */
  blockSd: number
  blocksPerSession: number
  base: number
}

export const NORMAL_PC: SimModel = { effect: 0, sessionSd: 0.03, blockSd: 0.04, blocksPerSession: 60, base: 100 }

export function simSession(m: SimModel, on: boolean, r: () => number, at: string): SessionStat {
  const level = 1 + normal(r) * m.sessionSd
  const tweak = on ? 1 + m.effect : 1
  const n = m.blocksPerSession
  // The mean of n blocks has a spread of blockSd / sqrt(n); the 1% low is noisier than the average.
  const avg = m.base * level * tweak * (1 + (normal(r) * m.blockSd) / Math.sqrt(n))
  const low = m.base * 0.7 * level * tweak * (1 + (normal(r) * m.blockSd * 1.5) / Math.sqrt(n))
  return { at, blocks: n, fps1Low: low, fpsAvg: avg }
}

export interface TrialOutcome {
  decision: Decision
  sessions: number
}

/** Runs one unit's trial as the app would: schedule, sessions, a decision after each complete pair. */
export function runTrial(m: SimModel, seed: number, opts = { minBlocks: 12, maxSessionsPerArm: 10 }): TrialOutcome {
  const r = rng(seed * 7919 + 13)
  const on: Arm = { sessions: [] }
  const off: Arm = { sessions: [] }
  let last: Decision = decide(on, off, opts)
  for (let n = 0; n < opts.maxSessionsPerArm * 2; n++) {
    const isOn = isOnSession(seed, 'power.minProcessor', n)
    ;(isOn ? on : off).sessions.push(simSession(m, isOn, r, `2026-01-01T00:00:${String(n % 60).padStart(2, '0')}Z`))
    if (n % 2 === 1) {
      last = decide(on, off, opts)
      if (last.state !== 'continue') return { decision: last, sessions: n + 1 }
    }
  }
  return { decision: last, sessions: opts.maxSessionsPerArm * 2 }
}
