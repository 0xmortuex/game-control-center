import { describe, expect, it } from 'vitest'
import { FpsTracker, fpsFromFrametimes, lowFps, trimToWindow } from '../src/main/overlay/fps'

describe('frame time maths', () => {
  it('computes FPS over a window', () => {
    expect(fpsFromFrametimes([])).toBeNull()
    expect(fpsFromFrametimes([16.666, 16.666, 16.668])).toBeCloseTo(60, 1)
    expect(trimToWindow([100, 100, 10, 10, 10], 25)).toEqual([10, 10])
  })

  it('the 1% low is the FPS of the slowest 1% of frames', () => {
    const times = [...Array<number>(99).fill(10), 50]
    expect(lowFps(times, 0.01)).toBeCloseTo(20, 5) // the single slowest frame: 50 ms
    expect(lowFps(times, 0.05)).toBeCloseTo(1000 / ((50 + 10 * 4) / 5), 5)
  })

  it('with few frames the slowest fraction is at least one frame', () => {
    expect(lowFps([10, 20, 40], 0.001)).toBeCloseTo(25, 5)
    expect(lowFps([], 0.01)).toBeNull()
  })
})

describe('FpsTracker', () => {
  const t0 = 1_000_000

  it('shows average FPS from the last second of frames', () => {
    const tr = new FpsTracker()
    tr.add([{ pid: 1, swapChain: 'a', frametimesMs: Array<number>(300).fill(10) }], t0)
    const s = tr.snapshot(t0 + 100)
    expect(s.fps.value).toBe(100)
    expect(s.pid).toBe(1)
  })

  it('does not give the lows from too few frames, and says how many it has', () => {
    const tr = new FpsTracker()
    tr.add([{ pid: 1, swapChain: 'a', frametimesMs: Array<number>(60).fill(10) }], t0)
    const s = tr.snapshot(t0)
    expect(s.low1.value).toBeNull()
    expect(s.low1.unavailable).toBe('1% low needs 100 frames; 60 so far.')
    expect(s.low1.short).toBe('collecting (60/100)')
    expect(s.low01.unavailable).toMatch(/needs 1000 frames/)
  })

  it('the lows appear once there are enough frames, and the slow frames pull them down', () => {
    const tr = new FpsTracker()
    const times = Array<number>(1000).fill(10)
    for (let i = 0; i < 10; i++) times[i * 100] = 40 // 1% of the frames take 40 ms
    tr.add([{ pid: 1, swapChain: 'a', frametimesMs: times }], t0)
    const s = tr.snapshot(t0)
    expect(s.low1.value).toBe(25)
    expect(s.low01.value).toBe(25) // the single slowest frame is 40 ms
    expect(s.frames).toBe(1000)
  })

  it('picks the process that presents (launcher and overlays present few frames)', () => {
    const tr = new FpsTracker()
    tr.add(
      [
        { pid: 10, swapChain: 'ui', frametimesMs: Array<number>(5).fill(500) },
        { pid: 20, swapChain: 'game', frametimesMs: Array<number>(200).fill(8) }
      ],
      t0
    )
    expect(tr.snapshot(t0).pid).toBe(20)
  })

  it('follows a switch to a new PID (the game restarted) once the new one clearly leads', () => {
    const tr = new FpsTracker()
    tr.add([{ pid: 20, swapChain: 'g', frametimesMs: Array<number>(100).fill(10) }], t0)
    expect(tr.snapshot(t0).pid).toBe(20)
    // The old process goes quiet; the new one presents.
    const later = t0 + 5000
    tr.add([{ pid: 30, swapChain: 'g', frametimesMs: Array<number>(100).fill(10) }], later)
    expect(tr.snapshot(later).pid).toBe(30)
  })

  it('stays with the current process when another one only presents a little more', () => {
    const tr = new FpsTracker()
    tr.add([{ pid: 1, swapChain: 'a', frametimesMs: Array<number>(100).fill(10) }], t0)
    expect(tr.snapshot(t0).pid).toBe(1)
    tr.add([{ pid: 2, swapChain: 'b', frametimesMs: Array<number>(110).fill(10) }], t0 + 100)
    expect(tr.snapshot(t0 + 100).pid).toBe(1)
  })

  it('old frames read as stalled, with the reason, instead of a stale number', () => {
    const tr = new FpsTracker()
    tr.add([{ pid: 1, swapChain: 'a', frametimesMs: Array<number>(100).fill(10) }], t0)
    const s = tr.snapshot(t0 + 10_000)
    expect(s.fps.value).toBeNull()
    expect(s.fps.unavailable).toMatch(/no new frames/)
  })

  it('has the given reason when nothing arrived yet, and clears on reset', () => {
    const tr = new FpsTracker()
    const idle = { short: 'starting capture', long: 'FPS: starting the frame capture.', stage: 'starting' as const }
    expect(tr.snapshot(t0, idle).fps).toEqual({ value: null, unavailable: idle.long, short: idle.short })
    tr.add([{ pid: 1, swapChain: 'a', frametimesMs: [10] }], t0)
    tr.reset()
    expect(tr.snapshot(t0, idle).pid).toBeNull()
  })
})
