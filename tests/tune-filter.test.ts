import { describe, expect, it } from 'vitest'
import { WARMUP_SECONDS } from '../src/shared/autotune'
import type { Reading } from '../src/main/boost2/compare'
import { SteadyBlocks, sessionStat } from '../src/main/boost2/tune-logic'
import { normal, rng } from './tune-sim'

const R = (fpsAvg: number | null, gpu: number | null = 80, low: number | null = null): Reading => ({ fpsAvg, fps1Low: low ?? (fpsAvg === null ? null : fpsAvg * 0.7), fps01Low: null, cpuLoad: 40, gpuLoad: gpu })

/** Feeds `seconds` readings, one per second, starting at t = 0. */
function feed(b: SteadyBlocks, from: number, seconds: number, make: (i: number) => Reading, frames?: (i: number) => number[]): void {
  for (let i = 0; i < seconds; i++) b.push((from + i) * 1000, make(from + i), frames?.(from + i))
}

describe('steady-state filter', () => {
  const live = (r: () => number) => (): Reading => R(100 + normal(r) * 6)

  it('throws away the first 90 seconds and counts them', () => {
    const r = rng(1)
    const b = new SteadyBlocks(0)
    feed(b, 0, WARMUP_SECONDS + 30, live(r))
    const res = b.result()
    expect(res.rejected.warmup).toBe(WARMUP_SECONDS)
    expect(res.blocks).toHaveLength(3)
    expect(b.warmupLeft(30_000)).toBe(60)
  })

  it('a menu held at a frame-rate cap is not a block (so a menu does not look like a win)', () => {
    const b = new SteadyBlocks(0)
    feed(b, 0, WARMUP_SECONDS, () => R(100))
    feed(b, WARMUP_SECONDS, 40, () => R(60.0, 80)) // flat at 60: a limiter
    expect(b.result().blocks).toHaveLength(0)
    expect(b.result().rejected.capped).toBe(4)
  })

  it('a flat cap is thrown away but live play after it is kept', () => {
    const r = rng(2)
    const b = new SteadyBlocks(0)
    feed(b, 0, WARMUP_SECONDS, () => R(100))
    feed(b, WARMUP_SECONDS, 20, () => R(144.2))
    feed(b, WARMUP_SECONDS + 20, 30, live(r))
    expect(b.result().rejected.capped).toBe(2)
    expect(b.result().blocks).toHaveLength(3)
  })

  it('loading and idle menus (almost no frames, or an idle GPU) are not blocks', () => {
    const r = rng(3)
    const b = new SteadyBlocks(0)
    feed(b, 0, WARMUP_SECONDS, () => R(100))
    feed(b, WARMUP_SECONDS, 10, (i) => R(i % 2 === 0 ? 2 : 3 + normal(r))) // under 10 fps
    feed(b, WARMUP_SECONDS + 10, 10, () => R(90 + normal(r) * 5, 3)) // GPU idle
    feed(b, WARMUP_SECONDS + 20, 10, () => R(null, 80)) // no frame data at all
    expect(b.result().blocks).toHaveLength(0)
    expect(b.result().rejected.idle).toBe(3)
  })

  it('a block with a 250 ms stall (alt-tab, disk, shader build) is thrown away', () => {
    const r = rng(4)
    const b = new SteadyBlocks(0)
    feed(b, 0, WARMUP_SECONDS, () => R(100))
    feed(
      b,
      WARMUP_SECONDS,
      20,
      live(r),
      (i) => (i === WARMUP_SECONDS + 3 ? [10, 10, 480, 10] : [10, 11, 9])
    )
    const res = b.result()
    expect(res.rejected.stall).toBe(1)
    expect(res.blocks).toHaveLength(1)
  })

  it('missing readings (a gap longer than the block) do not make a block', () => {
    const r = rng(5)
    const b = new SteadyBlocks(0)
    feed(b, 0, WARMUP_SECONDS, () => R(100))
    for (let i = 0; i < 10; i++) b.push((WARMUP_SECONDS + i * 5) * 1000, R(100 + normal(r) * 6))
    expect(b.result().blocks).toHaveLength(0)
    expect(b.result().rejected.gap).toBe(1)
  })

  it('a session needs enough usable blocks to count', () => {
    const r = rng(6)
    const b = new SteadyBlocks(0)
    feed(b, 0, WARMUP_SECONDS + 20, live(r))
    const blocks = b.result().blocks
    expect(blocks).toHaveLength(2)
    expect(sessionStat('2026-01-01T00:00:00Z', blocks, 3)).toBeNull()
    const more = new SteadyBlocks(0)
    feed(more, 0, WARMUP_SECONDS + 60, live(rng(7)))
    const stat = sessionStat('2026-01-01T00:00:00Z', more.result().blocks, 3)
    expect(stat?.blocks).toBe(6)
    expect(stat?.fpsAvg).toBeGreaterThan(90)
    expect(stat?.fps1Low).toBeLessThan(stat?.fpsAvg ?? 0)
  })
})
