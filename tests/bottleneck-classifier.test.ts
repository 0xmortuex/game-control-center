/**
 * Bottleneck coach classifier on synthetic one-second series: every class, mixed and ambiguous
 * runs (must say "unclear", not guess), menu/loading filtering, bounded samples, and a
 * confusion matrix over all cases.
 */
import { describe, expect, it } from 'vitest'
import {
  boundSamples,
  classifyBottleneck,
  MAX_SAMPLES,
  steadyStateSamples,
  verdictSchema,
  type BnContext,
  type BnSample,
  type BottleneckKind
} from '../src/shared/bottleneck'
import { emptyReading } from '../src/shared/throttle' // throttle

// A small deterministic noise source so series are reproducible.
function rng(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return s / 0x100000000
  }
}

interface Shape {
  fps?: number
  cv?: number
  gpu?: number | null
  cpu?: number | null
  maxCore?: number | null
  ramFreePct?: number | null
  commitPct?: number | null
  disk?: number | null
  gpuTemp?: number | null
  cpuTemp?: number | null
  clock?: number | null
  clockMax?: number | null
  ping?: number | null
  /** every n-th second is a stall of this length in ms (p99), with this disk reading */
  stallEvery?: number
  stallMs?: number
  stallDisk?: number
}

/** `sec` one-second samples of the given shape, with +-2 points of noise on loads. */
function series(sec: number, shape: Shape, seed = 1): BnSample[] {
  const r = rng(seed)
  const n = (v: number | null | undefined, lo = 0, hi = 100): number | null => (v === null || v === undefined ? null : Math.min(hi, Math.max(lo, v + (r() - 0.5) * 4)))
  const out: BnSample[] = []
  for (let i = 0; i < sec; i++) {
    const fps = shape.fps ?? 90
    const frames = fps === 0 ? 0 : Math.round(fps)
    const stall = shape.stallEvery !== undefined && i % shape.stallEvery === 0 && i > 0
    const mean = fps === 0 ? null : 1000 / fps
    out.push({
      w: 1,
      frames,
      meanMs: mean,
      p99Ms: mean === null ? null : stall ? (shape.stallMs ?? 120) : mean * 1.3,
      cv: fps === 0 ? null : (shape.cv ?? 0.12),
      cpu: n(shape.cpu),
      maxCore: n(shape.maxCore),
      gpu: n(shape.gpu),
      ramFreePct: shape.ramFreePct === undefined ? 40 : shape.ramFreePct,
      commitPct: shape.commitPct === undefined ? 50 : shape.commitPct,
      disk: stall ? (shape.stallDisk ?? 95) : shape.disk === undefined ? 12 : shape.disk,
      gpuTemp: shape.gpuTemp === undefined ? 66 : shape.gpuTemp,
      cpuTemp: shape.cpuTemp === undefined ? 58 : shape.cpuTemp,
      clockMhz: shape.clock === undefined ? 1900 : shape.clock,
      clockMaxMhz: shape.clockMax === undefined ? 1950 : shape.clockMax,
      ping: shape.ping === undefined ? 18 : shape.ping
    })
  }
  return out
}

const ctx: BnContext = { logicalCores: 16 }
const cat = (...parts: BnSample[][]): BnSample[] => parts.flat()

interface Case {
  name: string
  expected: BottleneckKind
  samples: BnSample[]
  ctx?: BnContext
}

function cases(): Case[] {
  const out: Case[] = []
  for (let v = 0; v < 3; v++) {
    const d = v * 2
    const seed = 10 + v
    out.push({ name: `gpu-bound #${v}`, expected: 'gpu-bound', samples: series(480, { gpu: 96 + d / 2, cpu: 38 + d, maxCore: 58 + d * 3, fps: 85 + d }, seed) })
    out.push({ name: `cpu-main #${v}`, expected: 'cpu-main-thread', samples: series(480, { gpu: 52 + d * 4, cpu: 26 + d, maxCore: 97, fps: 92 + d }, seed) })
    out.push({
      name: `cpu-main inferred (no per-core) #${v}`,
      expected: 'cpu-main-thread',
      samples: series(480, { gpu: 50 + d * 4, cpu: 9 + d / 2, maxCore: null, fps: 88 + d }, seed)
    })
    out.push({ name: `cpu-wide #${v}`, expected: 'cpu-wide', samples: series(480, { gpu: 58 + d * 3, cpu: 93 + d / 2, maxCore: 99, fps: 70 + d }, seed) })
    out.push({ name: `memory #${v}`, expected: 'memory-pressure', samples: series(480, { gpu: 70, cpu: 50, maxCore: 60, ramFreePct: 3 + d, commitPct: 96, fps: 64 + d, cv: 0.5 }, seed) })
    out.push({ name: `frame-cap #${v}`, expected: 'frame-cap', samples: series(480, { fps: [60, 144, 120][v] as number, cv: 0.02, gpu: 55, cpu: 30, maxCore: 50 }, seed) })
    out.push({ name: `thermal #${v}`, expected: 'thermal', samples: series(480, { gpu: 99, cpu: 40, maxCore: 60, gpuTemp: 84 + d, clock: 1350 + d * 20, clockMax: 1950, fps: 70 }, seed) })
    // throttle: the driver's reported reasons decide, with no hot reading at all
    out.push({
      name: `thermal by reported reason #${v}`,
      expected: 'thermal',
      samples: series(480, { gpu: 99, cpu: 40, maxCore: 60, gpuTemp: 70, clock: 1500 + d * 20, clockMax: 1950, fps: 70 }, seed).map((s) => ({
        ...s,
        thr: { ...emptyReading(), gpuVendor: 'nvidia' as const, gpuReasons: [0x20, 0x40, 0x4][v] as number, gpuReasonsKnown: 0xff }
      }))
    })
    // throttle: idle power saving at low load is not a limit
    out.push({
      name: `idle power saving #${v}`,
      expected: 'unclear',
      samples: series(480, { gpu: 60, cpu: 30, maxCore: 50, gpuTemp: 60, clock: 500, clockMax: 1950, fps: 55 + d * 3, cv: 0.3 }, seed).map((s) => ({
        ...s,
        thr: { ...emptyReading(), gpuVendor: 'nvidia' as const, gpuReasons: 0x1, gpuReasonsKnown: 0xff }
      }))
    })
    out.push({
      name: `disk-stalls #${v}`,
      expected: 'disk-stalls',
      samples: series(480, { gpu: 70, cpu: 40, maxCore: 55, fps: 90, stallEvery: 12 - v, stallMs: 130 + d * 10, stallDisk: 95, disk: 12 }, seed)
    })
    out.push({ name: `network #${v}`, expected: 'network', samples: series(480, { gpu: 50, cpu: 30, maxCore: 40, fps: 90, ping: 130 + d * 10 }, seed) })
    out.push({
      name: `mixed gpu/cpu halves #${v}`,
      expected: 'unclear',
      samples: cat(series(240, { gpu: 97, cpu: 40, maxCore: 60, fps: 80 }, seed), series(240, { gpu: 50, cpu: 25, maxCore: 98, fps: 80 }, seed + 1))
    })
    out.push({ name: `ambiguous mid loads #${v}`, expected: 'unclear', samples: series(480, { gpu: 70 + d, cpu: 50, maxCore: 62, fps: 77 + v, cv: 0.2 }, seed) })
    out.push({ name: `both saturated #${v}`, expected: 'unclear', samples: series(480, { gpu: 98, cpu: 95, maxCore: 99, fps: 60 + v * 7, cv: 0.2 }, seed) })
  }
  out.push({ name: 'only a menu', expected: 'unclear', samples: series(400, { fps: 60, cv: 0.02, gpu: 8, cpu: 6, maxCore: 15 }) })
  out.push({ name: 'too short', expected: 'unclear', samples: series(40, { gpu: 97, cpu: 40, maxCore: 60, fps: 85 }) })
  out.push({
    name: 'loading then gpu-bound',
    expected: 'gpu-bound',
    samples: cat(series(90, { fps: 0, gpu: 4, cpu: 12, maxCore: 30 }), series(300, { gpu: 97, cpu: 40, maxCore: 60, fps: 85 }))
  })
  out.push({
    name: 'capped menu then gpu-bound',
    expected: 'gpu-bound',
    samples: cat(series(120, { fps: 60, cv: 0.02, gpu: 10, cpu: 8, maxCore: 20 }), series(300, { gpu: 97, cpu: 40, maxCore: 60, fps: 85 }))
  })
  out.push({
    name: 'gpu-bound with a bad connection stays gpu-bound',
    expected: 'gpu-bound',
    samples: series(480, { gpu: 97, cpu: 40, maxCore: 60, fps: 85, ping: 160 })
  })
  out.push({
    name: 'no gpu or cpu data at all',
    expected: 'unclear',
    samples: series(480, { gpu: null, cpu: null, maxCore: null, fps: 85, cv: 0.2, disk: null, gpuTemp: null, cpuTemp: null, clock: null, clockMax: null, ping: null })
  })
  return out
}

describe('classifier', () => {
  const all = cases()

  it('classifies every synthetic case as expected', () => {
    const wrong: string[] = []
    for (const c of all) {
      const v = classifyBottleneck(c.samples, c.ctx ?? ctx)
      expect(v).not.toBeNull()
      if (v?.kind !== c.expected) wrong.push(`${c.name}: expected ${c.expected}, got ${v?.kind} (conf ${v?.confidence})`)
    }
    expect(wrong).toEqual([])
  })

  it('prints the confusion matrix (expected rows x predicted columns)', () => {
    const kinds: BottleneckKind[] = ['gpu-bound', 'cpu-main-thread', 'cpu-wide', 'memory-pressure', 'frame-cap', 'thermal', 'disk-stalls', 'network', 'unclear']
    const m = new Map<string, number>()
    for (const c of all) {
      const v = classifyBottleneck(c.samples, ctx)
      const k = `${c.expected}|${v?.kind}`
      m.set(k, (m.get(k) ?? 0) + 1)
    }
    const rows = kinds.map((e) => Object.fromEntries([['expected', e], ...kinds.map((p) => [p, m.get(`${e}|${p}`) ?? 0])]))
    console.log(`CONFUSION MATRIX (rows = expected)\n${JSON.stringify(rows, null, 0).replace(/\},\{/g, '},\n{')}`)
    const off = [...m.entries()].filter(([k]) => k.split('|')[0] !== k.split('|')[1]).length
    expect(off).toBe(0)
  })

  it('gives the numbers that led there and a schema-valid verdict', () => {
    const v = classifyBottleneck(series(480, { gpu: 97, cpu: 40, maxCore: 61, fps: 85 }), ctx)
    expect(v?.kind).toBe('gpu-bound')
    expect(v?.level).toBe('high')
    expect(v?.evidence.gpuAvg).toBeGreaterThan(94)
    expect(v?.evidence.gpuHighSec).toBeGreaterThan(400)
    expect(v?.evidence.maxCoreP95).toBeLessThan(70)
    expect(verdictSchema.safeParse(v).success).toBe(true)
  })

  it('a mixed run is unclear and names the stronger side as secondary only when it was close', () => {
    const v = classifyBottleneck(
      cat(series(260, { gpu: 97, cpu: 40, maxCore: 60, fps: 80 }), series(220, { gpu: 50, cpu: 25, maxCore: 98, fps: 80 }, 5)),
      ctx
    )
    expect(v?.kind).toBe('unclear')
    expect(v?.secondary).toBe('gpu-bound')
  })

  it('infers one busy thread from the total and says so, with capped confidence', () => {
    const v = classifyBottleneck(series(480, { gpu: 50, cpu: 9, maxCore: null, fps: 88 }), ctx)
    expect(v?.kind).toBe('cpu-main-thread')
    expect(v?.inferred).toBe(true)
    expect(v?.confidence).toBeLessThanOrEqual(0.6)
    expect(v?.missing).toContain('cpu-core')
  })

  it('does not call a GPU-bound run on a high GPU with a busy core (balanced)', () => {
    const v = classifyBottleneck(series(480, { gpu: 98, cpu: 60, maxCore: 97, fps: 75 }), ctx)
    expect(v?.kind).toBe('unclear')
  })

  it('reports what was missing instead of guessing', () => {
    const v = classifyBottleneck(series(480, { gpu: null, cpu: 60, maxCore: null, fps: 80, cv: 0.3, clock: null, clockMax: null, disk: null, ping: null }), ctx)
    expect(v?.missing).toEqual(expect.arrayContaining(['gpu-load', 'cpu-core', 'disk', 'clocks', 'ping']))
  })

  it('a hot GPU without a readable clock is not called thermal', () => {
    const v = classifyBottleneck(series(480, { gpu: 99, cpu: 40, maxCore: 60, gpuTemp: 88, clock: null, clockMax: null, fps: 70 }), ctx)
    expect(v?.kind).toBe('gpu-bound')
    expect(v?.missing).toContain('clocks')
  })

  it('a clear majority wins with medium confidence; a near-even split is unclear', () => {
    const mostly = classifyBottleneck(cat(series(360, { gpu: 97, cpu: 40, maxCore: 60, fps: 80 }), series(120, { gpu: 50, cpu: 25, maxCore: 98, fps: 80 }, 3)), ctx)
    expect(mostly?.kind).toBe('gpu-bound')
    expect(mostly?.level).not.toBe('high')
    expect(mostly?.secondary).toBe('cpu-main-thread')
    const even = classifyBottleneck(cat(series(270, { gpu: 97, cpu: 40, maxCore: 60, fps: 80 }), series(210, { gpu: 50, cpu: 25, maxCore: 98, fps: 80 }, 3)), ctx)
    expect(even?.kind).toBe('unclear')
  })

  it('a very noisy but GPU-saturated run with high frame-time variance loses confidence', () => {
    const v = classifyBottleneck(series(480, { gpu: 97, cpu: 40, maxCore: 60, fps: 80, cv: 0.6 }), ctx)
    expect(v?.kind).toBe('gpu-bound')
    expect(v?.confidence).toBeLessThan(0.9)
  })

  it('a flat 60 FPS with the GPU saturated is GPU-bound, not a frame cap', () => {
    const v = classifyBottleneck(series(480, { gpu: 97, cpu: 40, maxCore: 60, fps: 60, cv: 0.02 }), ctx)
    expect(v?.kind).toBe('gpu-bound')
  })

  it('returns null for no samples', () => {
    expect(classifyBottleneck([], ctx)).toBeNull()
  })
})

describe('menu and loading filtering', () => {
  it('drops the warm-up, zero-frame seconds and low-load menu seconds', () => {
    const s = cat(
      series(20, { gpu: 97, cpu: 40, maxCore: 60 }), // warm-up
      series(10, { fps: 0 }), // loading
      series(15, { fps: 60, gpu: 5, cpu: 5, maxCore: 10 }), // menu
      series(30, { gpu: 97, cpu: 40, maxCore: 60 })
    )
    expect(steadyStateSamples(s)).toHaveLength(30)
  })

  it('keeps seconds with no readings at all when frames flow (nothing to call a menu by)', () => {
    const s = series(100, { gpu: null, cpu: null, maxCore: null, fps: 80 })
    expect(steadyStateSamples(s).length).toBe(80)
  })
})

describe('bounded samples', () => {
  it('merges neighbours past the limit and keeps spikes and peaks', () => {
    const s = series(MAX_SAMPLES + 400, { gpu: 90, cpu: 40, maxCore: 60 })
    ;(s[10] as BnSample).p99Ms = 500
    const b = boundSamples(s)
    expect(b.length).toBeLessThanOrEqual(MAX_SAMPLES)
    expect(b.reduce((a, x) => a + x.w, 0)).toBe(s.length)
    expect(Math.max(...b.map((x) => x.p99Ms ?? 0))).toBe(500)
  })
})
