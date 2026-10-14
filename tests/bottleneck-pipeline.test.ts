/**
 * Bottleneck coach plumbing: the sessions.json 2 -> 3 migration, the frame collector turning
 * second-by-second readings into a verdict on the summary, the per-core/disk counter sampler,
 * and the nvidia-smi clock columns.
 */
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { FrameCollector, type BnTick } from '../src/main/extras/frames'
import { SESSIONS_SPEC } from '../src/main/sessions/service'
import { parseVersioned } from '../src/main/versioned-store'
import { CoreLoadSampler, maxCoreFromColumns } from '../src/main/overlay/core-counters'
import { parseNvidiaSmi } from '../src/main/overlay/sensors'
import { emptyApplied, sessionSchema } from '../src/shared/sessions'
import type { SpawnFn } from '../src/main/overlay/counters'

const baseSummary = { frames: 1000, avgFps: 144.2, low1Fps: 90.1, low01Fps: null, spikes: 4, maxFrametimeMs: 61.5, avgCpuLoad: 31, avgGpuLoad: 77 }
const rec = {
  id: 's-1',
  gameId: 'cs2',
  gameName: 'Counter-Strike 2',
  exe: 'cs2.exe',
  startedAt: '2026-10-13T18:00:00.000Z',
  endedAt: '2026-10-13T19:00:00.000Z',
  durationMs: 3_600_000,
  applied: emptyApplied(),
  restore: 'clean',
  endReason: 'game-exited',
  problems: [],
  notes: [],
  clockWarning: false
}

describe('sessions.json 3 (bottleneck verdict on the summary)', () => {
  it('upgrades version 2 files: summaries gain bottleneck: null, null summaries stay null', () => {
    const v2 = { version: 2, sessions: [{ ...rec, summary: baseSummary }, { ...rec, id: 's-2', summary: null }], active: [] }
    const { file, migratedFrom } = parseVersioned(SESSIONS_SPEC, v2)
    expect(migratedFrom).toBe(2)
    expect(file.version).toBe(5)
    expect(file.sessions[0]?.summary).toEqual({ ...baseSummary, bottleneck: null, throttle: null })
    expect(file.sessions[1]?.summary).toBeNull()
  })

  it('chains from version 1', () => {
    const v1 = { version: 1, sessions: [rec], active: [] }
    const { file, migratedFrom } = parseVersioned(SESSIONS_SPEC, v1)
    expect(migratedFrom).toBe(1)
    expect(file.version).toBe(5)
    expect(file.sessions[0]?.summary).toBeNull()
  })

  it('a version 3 summary without the key still reads (optional), and an invalid verdict is refused', () => {
    expect(sessionSchema.safeParse({ ...rec, summary: baseSummary }).success).toBe(true)
    expect(sessionSchema.safeParse({ ...rec, summary: { ...baseSummary, bottleneck: { v: 1, kind: 'made-up' } } }).success).toBe(false)
  })
})

describe('FrameCollector -> summary.bottleneck', () => {
  function tick(over: Partial<BnTick>): BnTick {
    return { cpu: 40, maxCore: 60, gpu: 97, ramFreePct: 40, commitPct: 50, disk: 10, gpuTemp: 66, cpuTemp: 58, clockMhz: 1900, clockMaxMhz: 1950, ping: 20, ...over }
  }
  const second = (fps: number): number[] => Array.from({ length: fps }, (_, i) => 1000 / fps + (i % 2 ? 0.4 : -0.4))

  it('records a verdict from seconds of readings, bounded and cleared on take', () => {
    const c = new FrameCollector(16)
    c.begin('Game.exe')
    for (let t = 0; t < 400; t++) {
      const f = second(85)
      c.onFrames('game.exe', [{ pid: 1, swapChain: 'a', frametimesMs: f }])
      c.onSystem(['Game.exe'], tick({}), f)
    }
    const s = c.take('game.exe')
    expect(s?.bottleneck?.kind).toBe('gpu-bound')
    expect(s?.bottleneck?.evidence.gpuAvg).toBeGreaterThan(90)
    expect(c.take('game.exe')).toBeNull()
  })

  it('stays small for a very long session (samples are merged)', () => {
    const c = new FrameCollector(16)
    c.begin('g.exe')
    const f = second(60)
    for (let t = 0; t < 9000; t++) c.onSystem(['g.exe'], tick({}), f)
    c.onFrames('g.exe', [{ pid: 1, swapChain: 'a', frametimesMs: f }])
    const s = c.take('g.exe')
    expect(s?.bottleneck).toBeTruthy()
    expect(JSON.stringify(s).length).toBeLessThan(2000)
  })

  it('a run with readings but under 30 frames has no summary at all', () => {
    const c = new FrameCollector(8)
    c.begin('g.exe')
    c.onSystem(['g.exe'], tick({}), [])
    expect(c.take('g.exe')).toBeNull()
  })
})

describe('per-core and disk counters', () => {
  const H = '\\\\PC\\Processor Information'
  const paths = [`${H}(0,0)\\% Processor Utility`, `${H}(0,1)\\% Processor Utility`, `${H}(0,_Total)\\% Processor Utility`, `${H}(_Total)\\% Processor Utility`, '\\\\PC\\PhysicalDisk(_Total)\\% Disk Time']

  it('takes the busiest logical processor and ignores totals', () => {
    const r = maxCoreFromColumns(paths, [30, 91.6, 60, 60, 140], true)
    expect(r).toEqual({ maxCore: 92, cores: 2, disk: 100 })
  })

  it('a missing core value is not zero', () => {
    expect(maxCoreFromColumns(paths, [null, null, 60, 60, null], true)).toEqual({ maxCore: null, cores: 2, disk: null })
  })

  function fake(): { spawnFn: SpawnFn; calls: string[][]; line: (s: string) => void } {
    const out = new PassThrough()
    const calls: string[][] = []
    const child = Object.assign(new EventEmitter(), { stdout: out, stderr: new PassThrough(), kill: () => true }) as unknown as ChildProcess
    return { spawnFn: (_f, a) => (calls.push(a), child), calls, line: (s) => out.write(`${s}\n`) }
  }

  it('streams the core and disk counters in one process and reads both', async () => {
    const f = fake()
    let now = 1000
    const s = new CoreLoadSampler({ localPath: (e) => `L:${e}`, now: () => now, spawnFn: f.spawnFn, exe: 'typeperf.exe' })
    s.start()
    // throttle: the CPU frequency counters ride on the same process, after the disk column
    expect(f.calls[0]).toEqual([
      'L:\\Processor Information(*)\\% Processor Utility',
      'L:\\PhysicalDisk(_Total)\\% Disk Time',
      'L:\\Processor Information(_Total)\\% Processor Performance',
      'L:\\Processor Information(_Total)\\% of Maximum Frequency',
      'L:\\Processor Information(_Total)\\% Performance Limit',
      '-si',
      '1'
    ])
    f.line(`"(PDH-CSV 4.0)",${paths.map((p) => `"${p}"`).join(',')}`)
    f.line('"t","30","91","60","60","42"')
    await new Promise((r) => setTimeout(r, 20))
    expect(s.readMaxCore()).toBe(91)
    expect(s.readDisk()).toBe(42)
    now += 10_000
    expect(s.readMaxCore()).toBeNull() // stale
  })

  // throttle: begin
  it('reads the CPU frequency columns appended after the disk column, and the cores still work', async () => {
    const f = fake()
    const s = new CoreLoadSampler({ localPath: (e) => e, now: () => 1000, spawnFn: f.spawnFn, exe: 'typeperf.exe' })
    s.start()
    const T = '\\\\PC\\Processor Information(_Total)'
    const all = [...paths, `${T}\\% Processor Performance`, `${T}\\% of Maximum Frequency`, `${T}\\% Performance Limit`]
    f.line(`"(PDH-CSV 4.0)",${all.map((p) => `"${p}"`).join(',')}`)
    f.line('"t","30","91","60","60","42","155","72","90"')
    await new Promise((r) => setTimeout(r, 20))
    expect(s.readMaxCore()).toBe(91)
    expect(s.readDisk()).toBe(42)
    expect(s.readFreq()).toEqual({ perfPct: 155, freqPct: 72, limitPct: 90 })
  })
  // throttle: end

  it('runs without the disk column when it cannot be resolved, and says why', () => {
    const f = fake()
    const s = new CoreLoadSampler({
      localPath: (e) => {
        if (e.includes('PhysicalDisk')) throw new Error('PDH 0xC0000BB8')
        return e
      },
      now: () => 0,
      spawnFn: f.spawnFn,
      exe: 'typeperf.exe'
    })
    s.start()
    expect(f.calls[0]).toHaveLength(6) // core + 3 frequency counters + -si 1 (throttle)
    expect(s.diskWhy).toMatch(/disk counter could not be resolved/)
  })

  it('an unresolvable core counter is a failure, not a guess', () => {
    const s = new CoreLoadSampler({
      localPath: () => {
        throw new Error('nope')
      },
      now: () => 0
    })
    s.start()
    expect(s.failure).toMatch(/per-core CPU counter could not be resolved/)
    expect(s.readMaxCore()).toBeNull()
  })
})

describe('nvidia-smi clocks', () => {
  it('reads the clock columns when present and leaves the old two-column form unchanged', () => {
    expect(parseNvidiaSmi('97, 66, 1380, 1950')).toEqual({ load: 97, temp: 66, clock: 1380, clockMax: 1950 })
    expect(parseNvidiaSmi('97, 66, [N/A], [N/A]')).toEqual({ load: 97, temp: 66, clock: null, clockMax: null })
    expect(parseNvidiaSmi('45, 48')).toEqual({ load: 45, temp: 48 })
  })
})
