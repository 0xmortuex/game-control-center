/** Spike detection on synthetic series: one hitch is one event, noise is not a spike, clock jumps start over. */
import { describe, expect, it } from 'vitest'
import { SpikeDetector, THRESHOLDS, type SpikeEvent } from '../src/shared/lag-engine'
import { quiet, run, T0 } from './lag-fixtures'
import type { LagSample } from '../src/shared/lag-engine'

function feedAll(samples: LagSample[], sensitivity: 'low' | 'normal' | 'high' = 'normal'): SpikeEvent[] {
  const d = new SpikeDetector(sensitivity)
  const out: SpikeEvent[] = []
  for (const s of samples) {
    const r = d.feed(s)
    if (r.event) out.push(r.event)
  }
  return out
}

describe('frame-time spikes', () => {
  it('reports a single hitch exactly once', () => {
    const s = run(0, 40, (i) => (i === 20 ? { frametimeMs: 140 } : null))
    const ev = feedAll(s)
    expect(ev).toHaveLength(1)
    expect(ev[0]).toMatchObject({ kind: 'frametime', value: 140, seconds: 1, at: T0 + 20_000 })
    expect(ev[0]?.normal).toBeCloseTo(7, 5)
  })

  it('needs both more than 3x the middle frame time and more than 50 ms', () => {
    // 3.5x but only 24.5 ms: not a spike. 60 ms is over 50 ms and over 3x of 7 ms.
    expect(feedAll(run(0, 30, (i) => (i === 15 ? { frametimeMs: 24.5 } : null)))).toHaveLength(0)
    expect(feedAll(run(0, 30, (i) => (i === 15 ? { frametimeMs: 49 } : null)))).toHaveLength(0)
    expect(feedAll(run(0, 30, (i) => (i === 15 ? { frametimeMs: 60 } : null)))).toHaveLength(1)
  })

  it('does not call a game that always runs at 60 ms frames spiky', () => {
    const s = run(0, 40, () => ({ frametimeMs: 70, frametimeMedMs: 60, fps: 16 }))
    expect(feedAll(s)).toHaveLength(0)
  })

  it('debounces: hitches inside the cooldown are the same event', () => {
    const s = run(0, 40, (i) => (i === 20 || i === 22 || i === 24 ? { frametimeMs: 150 } : null))
    expect(feedAll(s)).toHaveLength(1)
    // After the cooldown (10 s at Normal) a new hitch is a new event.
    const s2 = run(0, 60, (i) => (i === 20 || i === 40 ? { frametimeMs: 150 } : null))
    expect(feedAll(s2)).toHaveLength(2)
  })

  it('gives no event before there is a baseline', () => {
    const s = run(0, 6, (i) => (i === 4 ? { frametimeMs: 300 } : null))
    expect(feedAll(s)).toHaveLength(0)
  })

  it('a noisy baseline does not trigger and a real spike still does', () => {
    // Frame time wobbles 5..13 ms and the max frame of each second jumps around 10..40 ms.
    let seed = 7
    const rnd = (): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed / 0x7fffffff
    }
    const noisy = (): Partial<LagSample> => ({ frametimeMedMs: 5 + rnd() * 8, frametimeMs: 10 + rnd() * 30, fps: 90 + rnd() * 50 })
    const s = run(0, 120, (i) => (i === 100 ? { frametimeMedMs: 9, frametimeMs: 180, fps: 100 } : noisy()))
    const ev = feedAll(s)
    expect(ev).toHaveLength(1)
    expect(ev[0]?.at).toBe(T0 + 100_000)
  })
})

describe('FPS drop episodes', () => {
  it('reports a sustained drop once, at its start', () => {
    const s = run(0, 60, (i) => (i >= 30 && i < 42 ? { fps: 40 } : null))
    const ev = feedAll(s)
    expect(ev).toHaveLength(1)
    expect(ev[0]).toMatchObject({ kind: 'fps-drop', at: T0 + 30_000, value: 40 })
    expect(ev[0]?.seconds).toBe(THRESHOLDS.normal.fpsSustain)
  })

  it('ignores a one-second dip', () => {
    expect(feedAll(run(0, 40, (i) => (i === 20 ? { fps: 30 } : null)))).toHaveLength(0)
  })

  it('a long drop is still one event even after the cooldown passes', () => {
    const s = run(0, 90, (i) => (i >= 20 && i < 70 ? { fps: 45 } : null))
    expect(feedAll(s)).toHaveLength(1)
  })

  it('two drops with a recovery between them are two events', () => {
    const s = run(0, 90, (i) => (i >= 20 && i < 26 ? { fps: 45 } : i >= 50 && i < 56 ? { fps: 45 } : null))
    expect(feedAll(s)).toHaveLength(2)
  })

  it('does not learn the dropped FPS as normal', () => {
    // 25 s of low FPS followed by a recovery to 143 and a second drop: still detected against 143.
    const s = run(0, 120, (i) => (i >= 20 && i < 45 ? { fps: 50 } : i >= 80 && i < 90 ? { fps: 50 } : null))
    expect(feedAll(s)).toHaveLength(2)
  })
})

describe('ping spikes', () => {
  it('needs 3x the middle ping and more than 80 ms', () => {
    expect(feedAll(run(0, 30, (i) => (i === 15 ? { pingMs: 70 } : null)))).toHaveLength(0)
    const ev = feedAll(run(0, 30, (i) => (i === 15 ? { pingMs: 200 } : null)))
    expect(ev).toHaveLength(1)
    expect(ev[0]).toMatchObject({ kind: 'ping', value: 200 })
  })

  it('a null ping (no reply) is not a spike and not a baseline value', () => {
    expect(feedAll(run(0, 30, (i) => (i >= 12 && i < 18 ? { pingMs: null } : null)))).toHaveLength(0)
  })
})

describe('sensitivity', () => {
  it('High catches a 40 ms hitch that Normal and Low let go', () => {
    const s = run(0, 30, (i) => (i === 15 ? { frametimeMs: 40 } : null))
    expect(feedAll(s, 'high')).toHaveLength(1)
    expect(feedAll(s, 'normal')).toHaveLength(0)
    expect(feedAll(s, 'low')).toHaveLength(0)
  })
})

describe('short windows and clock jumps', () => {
  it('works with a very short series without raising', () => {
    expect(feedAll([])).toEqual([])
    expect(feedAll([quiet(0)])).toEqual([])
  })

  it('ignores a repeated timestamp', () => {
    const d = new SpikeDetector('normal')
    const s = run(0, 20)
    for (const x of s) d.feed(x)
    const again = d.feed({ ...quiet(19), frametimeMs: 500 })
    expect(again.event).toBeNull()
    expect(again.clockWentBack).toBe(false)
  })

  it('the clock going backwards starts the baseline over and says so', () => {
    const d = new SpikeDetector('normal')
    for (const x of run(100, 30)) d.feed(x)
    // A hitch right after the clock was set back is not judged against the old baseline.
    const r = d.feed({ ...quiet(10), frametimeMs: 400 })
    expect(r.clockWentBack).toBe(true)
    expect(r.event).toBeNull()
  })

  it('a pause longer than 5 s ends the baseline (the game was paused or the PC slept)', () => {
    const d = new SpikeDetector('normal')
    for (const x of run(0, 30)) d.feed(x)
    const r = d.feed({ ...quiet(200), frametimeMs: 400 })
    expect(r.event).toBeNull()
    expect(r.clockWentBack).toBe(false)
  })

  it('a clock jump forward does not fire an event by itself', () => {
    const s = [...run(0, 30), ...run(3600, 30)]
    expect(feedAll(s)).toHaveLength(0)
  })
})
