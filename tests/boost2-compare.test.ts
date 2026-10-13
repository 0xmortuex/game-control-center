import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { BLOCK_SECONDS, BOOST_COMPARE_FILE, compareFileSchema, type CompareRun } from '../src/shared/boost2'
import { CompareRecorder, MIN_BLOCKS, buildRun, compareRuns, mean, tCritical95, variance, welchDiff, type Reading } from '../src/main/boost2/compare'
import { AdvancedBoostService, readingFromMetrics } from '../src/main/boost2/service'
import { FakeSystem } from './boost2-fakes'

/** Deterministic pseudo-noise so the tests do not flake. */
function noise(seed: number): () => number {
  let s = seed
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296
    return s / 4294967296 - 0.5
  }
}

function run(id: string, boostOn: boolean, meanFps: number, seconds: number, spread: number, seed: number, withFps = true): CompareRun {
  const rnd = noise(seed)
  const readings: Reading[] = []
  for (let i = 0; i < seconds; i++) {
    const f = meanFps + rnd() * spread
    readings.push({ fpsAvg: withFps ? f : null, fps1Low: withFps ? f * 0.7 : null, fps01Low: withFps ? f * 0.5 : null, cpuLoad: 40 + rnd() * 4, gpuLoad: 90 + rnd() * 2 })
  }
  return buildRun({ runId: id, gameId: 'g', gameName: 'G', seconds, boostOn, applied: boostOn ? ['power.minProcessor'] : [] }, '2026-01-01T00:00:00.000Z', readings)
}

describe('statistics', () => {
  it('mean, variance, t table, Welch interval', () => {
    expect(mean([1, 2, 3])).toBe(2)
    expect(variance([1, 2, 3])).toBe(1)
    expect(tCritical95(1)).toBeCloseTo(12.706)
    expect(tCritical95(1000)).toBe(1.96)
    const w = welchDiff([10, 11, 9, 10, 10, 11], [20, 21, 19, 20, 20, 21])
    expect(w.diff).toBeCloseTo(10)
    expect(w.ci[0]).toBeGreaterThan(8)
    expect(w.ci[1]).toBeLessThan(12)
    expect(welchDiff([5, 5, 5], [7, 7, 7])).toEqual({ diff: 2, ci: [2, 2] })
  })

  it('blocks are BLOCK_SECONDS long and partial blocks are dropped', () => {
    const r = run('a', false, 100, BLOCK_SECONDS * 3 + 4, 0, 1)
    expect(r.blocks.fpsAvg).toHaveLength(3)
    expect(r.counts.fpsAvg).toBe(BLOCK_SECONDS * 3 + 4)
  })
})

describe('comparison: never claims more than the numbers support', () => {
  const secs = BLOCK_SECONDS * MIN_BLOCKS * 2

  it('a clear improvement is reported with numbers, sizes and an interval', () => {
    const res = compareRuns('g', [run('a1', false, 100, secs, 6, 1), run('a2', false, 100, secs, 6, 2), run('b1', true, 112, secs, 6, 3), run('b2', true, 112, secs, 6, 4)])
    const m = res.metrics.find((x) => x.metric === 'fpsAvg')
    expect(m?.verdict).toBe('better')
    expect(m?.diff).toBeGreaterThan(8)
    expect(m?.ci95?.[0]).toBeGreaterThan(0)
    expect(m?.a.blocks).toBeGreaterThanOrEqual(MIN_BLOCKS)
    expect(m?.text).toMatch(/boost off \d+ blocks \(\d+ s\), boost on \d+ blocks/)
    expect(res.caveat).toMatch(/noise/)
  })

  it('a difference inside the noise is "no clear difference"', () => {
    const res = compareRuns('g', [run('a', false, 100, secs, 30, 11), run('b', true, 101, secs, 30, 12)])
    expect(res.metrics.find((x) => x.metric === 'fpsAvg')?.verdict).toBe('no-clear-difference')
    expect(res.metrics.find((x) => x.metric === 'fpsAvg')?.text).toMatch(/No clear difference/)
  })

  it('a tiny but statistically visible change under 2% is not called better', () => {
    const res = compareRuns('g', [run('a', false, 200, secs * 4, 0.5, 21), run('b', true, 202, secs * 4, 0.5, 22)])
    expect(res.metrics.find((x) => x.metric === 'fpsAvg')?.verdict).toBe('no-clear-difference')
  })

  it('a loss is reported as worse', () => {
    const res = compareRuns('g', [run('a', false, 120, secs, 5, 31), run('b', true, 100, secs, 5, 32)])
    expect(res.metrics.find((x) => x.metric === 'fpsAvg')?.verdict).toBe('worse')
  })

  it('too little data gives no verdict', () => {
    const res = compareRuns('g', [run('a', false, 100, 25, 2, 41), run('b', true, 150, 25, 2, 42)])
    const m = res.metrics.find((x) => x.metric === 'fpsAvg')
    expect(m?.verdict).toBe('not-enough-data')
    expect(m?.diff).toBeNull()
    expect(m?.text).toMatch(/not enough data/i)
  })

  it('runs without any FPS source say so instead of inventing numbers', () => {
    const res = compareRuns('g', [run('a', false, 0, secs, 0, 51, false), run('b', true, 0, secs, 0, 52, false)])
    const m = res.metrics.find((x) => x.metric === 'fpsAvg')
    expect(m?.verdict).toBe('no-data')
    expect(m?.text).toMatch(/no FPS source/i)
    // CPU load is still compared, as information only
    expect(res.metrics.find((x) => x.metric === 'cpuLoad')?.text).toMatch(/information only/)
  })

  it('only the chosen game\'s runs count and arms are counted', () => {
    const other = { ...run('x', true, 500, secs, 1, 61), gameId: 'other' }
    const res = compareRuns('g', [run('a', false, 100, secs, 5, 1), other])
    expect(res.runsA).toBe(1)
    expect(res.runsB).toBe(0)
  })
})

describe('recorder', () => {
  const r: Reading = { fpsAvg: 90, fps1Low: 60, fps01Low: 40, cpuLoad: 30, gpuLoad: 70 }

  it('finishes after the target time and keeps one reading per second', () => {
    let t = 0
    const rec = new CompareRecorder(() => t)
    rec.start({ runId: 'r1', gameId: 'g', gameName: 'G', seconds: 30, boostOn: false, applied: [] })
    let result
    for (let i = 0; i < 40 && !result; i++) {
      t += 1000
      const p = rec.push(r, false)
      if (p.state === 'finished') result = p.run
      rec.push(r, false) // a duplicate within the same second is ignored
    }
    expect(result?.boostOn).toBe(false)
    expect(result?.seconds).toBeGreaterThanOrEqual(28)
    expect(result?.seconds).toBeLessThanOrEqual(30)
    expect(rec.active).toBe(false)
  })

  it('throws the run away when the boost state changes mid-measurement', () => {
    let t = 0
    const rec = new CompareRecorder(() => t)
    rec.start({ runId: 'r', gameId: 'g', gameName: 'G', seconds: 60, boostOn: false, applied: [] })
    t += 1000
    expect(rec.push(r, false).state).toBe('recording')
    t += 1000
    const p = rec.push(r, true)
    expect(p.state).toBe('discarded')
    expect(rec.active).toBe(false)
  })

  it('stop with no readings keeps nothing', () => {
    const rec = new CompareRecorder(() => 0)
    rec.start({ runId: 'r', gameId: 'g', gameName: 'G', seconds: 60, boostOn: false, applied: [] })
    expect(rec.stop()).toBeNull()
  })
})

describe('metrics mapping and the stored file', () => {
  it('maps the overlay metrics (fps, fpsLow1, fpsLow01 as { value }) and keeps missing readings null', () => {
    const none = { value: null }
    const base = { fps: { value: 77 }, fpsLow1: none, fpsLow01: none, sensors: { cpuLoad: { value: 12 }, gpuLoad: { value: null } } }
    expect(readingFromMetrics(base)).toEqual({ fpsAvg: 77, fps1Low: null, fps01Low: null, cpuLoad: 12, gpuLoad: null })
    expect(readingFromMetrics({ ...base, fps: { value: 80 }, fpsLow1: { value: 55 }, fpsLow01: { value: 40 } })).toMatchObject({ fpsAvg: 80, fps1Low: 55, fps01Low: 40 })
  })

  it('the service records a run from metrics and stores it with a schema and version', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-boost2-cmp-'))
    try {
      const sys = new FakeSystem()
      sys.addProc({ pid: 200, name: 'Shooter.exe' })
      let now = new Date('2026-01-01T10:00:00Z').getTime()
      const svc = new AdvancedBoostService({
        dataDir: dir,
        ops: sys.ops(),
        reader: sys.reader(),
        games: () => [{ id: 'shooter', name: 'Shooter', exe: 'Shooter.exe' }],
        ownPids: new Set(),
        runningPids: () => [200],
        helperConnected: () => true,
        changed: () => undefined,
        now: () => new Date(now)
      })
      svc.startCompare('shooter', 30)
      for (let i = 0; i < 40; i++) {
        now += 1000
        svc.onMetrics({ fps: { value: 100 + (i % 3) }, fpsLow1: { value: null }, fpsLow01: { value: null }, sensors: { cpuLoad: { value: 30 }, gpuLoad: { value: 80 } } })
      }
      const snap = svc.compareSnapshot('shooter')
      expect(snap.recording.recording).toBe(false)
      expect(snap.runs).toHaveLength(1)
      expect(snap.runs[0]?.boostOn).toBe(false)
      const file = JSON.parse(fs.readFileSync(path.join(dir, BOOST_COMPARE_FILE), 'utf8')) as unknown
      expect(compareFileSchema.safeParse(file).success).toBe(true)
      expect((file as { version: number }).version).toBe(1)
      svc.deleteRun(snap.runs[0]?.id ?? 'missing')
      expect(svc.compareSnapshot('shooter').runs).toHaveLength(0)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('a start without the game running is refused', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-boost2-cmp-'))
    try {
      const sys = new FakeSystem()
      const svc = new AdvancedBoostService({ dataDir: dir, ops: sys.ops(), reader: sys.reader(), games: () => [{ id: 'shooter', name: 'Shooter', exe: 'Shooter.exe' }], ownPids: new Set(), runningPids: () => [], helperConnected: () => true, changed: () => undefined })
      expect(() => svc.startCompare('shooter', 60)).toThrow(/not running/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
