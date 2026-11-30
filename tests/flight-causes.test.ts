/**
 * Flight recorder: ranked causes with a confidence, the evidence lines, the caps that stop it from
 * overclaiming, the pre-spike context and that older incidents (no confidence, no context) still load.
 */
import { describe, expect, it } from 'vitest'
import { CONFIDENCE_CAP_CORROBORATED, CONFIDENCE_CAP_NO_BASELINE, CONFIDENCE_CAP_ONE_SIGNAL, LagTracker, analyzeSpike, buildContext, rankWithConfidence, type LagSample, type SpikeEvent } from '../src/shared/lag-engine'
import { MAX_LONG_POINTS, lagIncidentSchema } from '../src/shared/lag'
import { run, T0 } from './lag-fixtures'
import { i18nFor } from '../src/shared/i18n'

const I18N_EN = i18nFor('en')

const SPIKE_AT = 40
const frameEvent: SpikeEvent = { kind: 'frametime', at: T0 + SPIKE_AT * 1000, value: 160, normal: 7, seconds: 1, fpsLimit: null }

function series(during: Partial<LagSample>, before: Partial<LagSample> = {}): LagSample[] {
  return run(0, 60, (i) => {
    const hitch = i === SPIKE_AT ? { frametimeMs: 160, fps: 60 } : {}
    if (i >= SPIKE_AT - 2 && i <= SPIKE_AT + 2) return { ...hitch, ...during }
    return { ...hitch, ...before }
  })
}

describe('ranked causes carry a confidence and evidence', () => {
  it('a saturated disk with a queue and a named writer is corroborated and lists its evidence', () => {
    const a = analyzeSpike(I18N_EN, 
      series({ diskBusy: 100, diskQueue: 4.2, procs: [{ name: 'TiWorker', cpu: 6, ioBps: 90_000_000 }, { name: 'chrome', cpu: 3, ioBps: 20_000 }] }),
      frameEvent
    )
    const top = a.causes[0]
    expect(top?.kind).toBe('disk')
    expect(top?.confidence).toBeGreaterThan(CONFIDENCE_CAP_ONE_SIGNAL)
    expect(top?.confidence).toBeLessThanOrEqual(CONFIDENCE_CAP_CORROBORATED)
    expect(top?.evidence).toEqual(['disk 100% busy', 'disk queue 4.2', "'TiWorker' 90.0 MB/s of disk traffic"])
  })

  it('a program using the CPU names the program and for how many seconds', () => {
    const a = analyzeSpike(I18N_EN, series({ cpu: 78, cpuMaxCore: 80, procs: [{ name: 'TiWorker', cpu: 38, ioBps: 1000 }, { name: 'discord', cpu: 2, ioBps: 1000 }] }), frameEvent)
    const top = a.causes[0]
    expect(top?.kind).toBe('cpu-process')
    expect(top?.evidence?.[0]).toBe("CPU 'TiWorker' 38% for 5 s")
    // the whole CPU also rose by more than 15 points: a second reading agrees
    expect(top?.evidence?.[1]).toMatch(/whole CPU 35% before, 78% during/)
    expect(top?.confidence).toBeGreaterThan(CONFIDENCE_CAP_ONE_SIGNAL)
  })

  it('one reading alone is capped: a card that was already near full is never more than 60% sure', () => {
    // GPU 98% during, 90% before: score 0.45, only the GPU reading moved
    const a = analyzeSpike(I18N_EN, series({ gpu: 98 }, { gpu: 90 }), frameEvent)
    const top = a.causes.find((c) => c.kind === 'gpu-bound')
    expect(top).toBeDefined()
    expect(top?.confidence).toBeLessThanOrEqual(CONFIDENCE_CAP_ONE_SIGNAL)
    expect(top?.evidence?.[0]).toBe('GPU 98% (90% before)')
  })

  it('with no earlier readings to compare against nothing is more than 50% sure', () => {
    const early: SpikeEvent = { ...frameEvent, at: T0 + 2000 }
    const s = run(0, 12, (i) => (i >= 1 && i <= 4 ? { diskBusy: 100, diskQueue: 8, procs: [{ name: 'TiWorker', cpu: 6, ioBps: 90_000_000 }] } : null))
    const a = analyzeSpike(I18N_EN, s, early)
    expect(a.causes[0]?.kind).toBe('disk')
    expect(a.causes[0]?.confidence).toBeLessThanOrEqual(CONFIDENCE_CAP_NO_BASELINE)
  })

  it('mixed causes are ranked by strength, each keeps its own evidence, and the shared weight lowers the top one', () => {
    const during: Partial<LagSample> = {
      diskBusy: 96,
      diskQueue: 3,
      cpu: 90,
      cpuMaxCore: 92,
      procs: [{ name: 'MsMpEng', cpu: 30, ioBps: 60_000_000 }, { name: 'chrome', cpu: 3, ioBps: 20_000 }]
    }
    const mixed = analyzeSpike(I18N_EN, series(during), frameEvent)
    expect(mixed.causes.length).toBeGreaterThanOrEqual(2)
    const scores = mixed.causes.map((c) => c.score)
    expect([...scores].sort((x, y) => y - x)).toEqual(scores)
    const confs = mixed.causes.map((c) => c.confidence ?? -1)
    expect(Math.min(...confs)).toBeGreaterThan(0)
    for (const c of mixed.causes) expect(c.evidence?.length).toBeGreaterThan(0)
    // the same top cause alone is surer than it is among company
    const alone = analyzeSpike(I18N_EN, series({ diskBusy: 96, diskQueue: 3, procs: during.procs as LagSample['procs'] }), frameEvent)
    const aloneDisk = alone.causes.find((c) => c.kind === 'disk')
    const mixedDisk = mixed.causes.find((c) => c.kind === 'disk')
    expect(aloneDisk?.confidence).toBeGreaterThanOrEqual(mixedDisk?.confidence ?? 1)
    expect(mixed.verdict).not.toBe('nothing-obvious')
  })

  it('nothing obvious stays valid: no causes, no invented confidence', () => {
    const a = analyzeSpike(I18N_EN, series({}), frameEvent)
    expect(a.verdict).toBe('nothing-obvious')
    expect(a.causes).toEqual([])
    expect(a.headline).toMatch(/Nothing obvious/)
  })

  it('a falling graphics card clock under load is a heat or power limit with the clock as evidence', () => {
    const a = analyzeSpike(I18N_EN, series({ gpu: 99, gpuClockPct: 70 }, { gpu: 75, gpuClockPct: 100 }), frameEvent)
    const thr = a.causes.find((c) => c.kind === 'throttle')
    expect(thr).toBeDefined()
    expect(thr?.text).toMatch(/clock fell to 70% of its maximum/)
    expect(thr?.evidence?.[0]).toBe('GPU clock 70% of max at GPU 99%')
  })

  it('the clock and the CPU limit together are one throttle cause with two readings behind it', () => {
    const a = analyzeSpike(I18N_EN, series({ gpu: 99, gpuClockPct: 70, perfLimit: 50 }, { gpu: 75, gpuClockPct: 100 }), frameEvent)
    const thr = a.causes.find((c) => c.kind === 'throttle')
    expect(a.causes.filter((c) => c.kind === 'throttle')).toHaveLength(1)
    expect(thr?.evidence).toHaveLength(2)
    // two readings agree, so the higher cap applies; the share of the other causes still keeps it modest
    expect(thr?.confidence).toBeLessThanOrEqual(CONFIDENCE_CAP_CORROBORATED)
    expect(thr?.confidence).toBeGreaterThan(0)
  })

  it('confidence never exceeds the cap, whatever the score', () => {
    const drafts = [
      { kind: 'disk' as const, score: 1, text: 't', signals: 1 },
      { kind: 'memory' as const, score: 1, text: 't', signals: 5 }
    ]
    const withBase = rankWithConfidence([drafts[0] as (typeof drafts)[number]], true)
    expect(withBase[0]?.confidence).toBe(CONFIDENCE_CAP_ONE_SIGNAL)
    expect(rankWithConfidence([drafts[1] as (typeof drafts)[number]], true)[0]?.confidence).toBe(CONFIDENCE_CAP_CORROBORATED)
    expect(rankWithConfidence([drafts[1] as (typeof drafts)[number]], false)[0]?.confidence).toBe(CONFIDENCE_CAP_NO_BASELINE)
  })
})

describe('pre-spike context is bounded and optional', () => {
  function full(): LagSample[] {
    return run(0, 100, (i) => ({ gpuClockPct: i >= 90 ? 80 : 100, perfLimit: 100, frametimeMs: i === 95 ? 300 : 8.5 }))
  }

  it('keeps one long frame time per 3 s (at most MAX_LONG_POINTS) and the clock on the timeline seconds', () => {
    const at = T0 + 95 * 1000
    const c = buildContext(full().slice(-90), at)
    expect(c).toBeDefined()
    expect(c?.frametimeLongMs.length).toBeLessThanOrEqual(MAX_LONG_POINTS)
    expect(Math.max(...((c?.frametimeLongMs ?? []).filter((v) => v !== null) as number[]))).toBe(300)
    expect(c?.gpuClockPct).toHaveLength(16)
    expect(c?.longStartOffset).toBeLessThanOrEqual(0)
  })

  it('a tracker incident carries it, validates, and stays small', () => {
    const tr = new LagTracker({ i18n: I18N_EN,  sensitivity: 'normal', newId: () => 'inc-1', windowSeconds: 90 })
    const samples = run(0, 120, (i) => (i === 100 ? { frametimeMs: 200, fps: 40, diskBusy: 100, diskQueue: 6, procs: [{ name: 'TiWorker', cpu: 5, ioBps: 80_000_000 }] } : { gpuClockPct: 99 }))
    const out = samples.flatMap((s) => tr.push(s))
    const inc = out[0]
    expect(inc).toBeDefined()
    expect(lagIncidentSchema.safeParse(inc).success).toBe(true)
    expect(inc?.context?.frametimeLongMs.length).toBeLessThanOrEqual(MAX_LONG_POINTS)
    expect(JSON.stringify(inc).length).toBeLessThan(4500)
  })

  it('an incident stored before this feature (no confidence, no evidence, no context) still loads', () => {
    const old = {
      id: 'l-1',
      at: '2026-10-14T20:00:40.000Z',
      kind: 'frametime',
      value: 160,
      normal: 7,
      seconds: 1,
      verdict: 'dominant',
      headline: 'A frame took 160 ms. The disk was 100% busy; that is the most likely reason.',
      details: [],
      causes: [{ kind: 'disk', score: 0.9, text: 'The disk was 100% busy' }],
      suspects: [{ name: 'TiWorker', what: 'disk', share: 98 }],
      suggestion: null,
      timeline: { startOffset: -10, frametimeMs: [8], fps: [140], pingMs: [20], cpu: [30], gpu: [70], disk: [4] }
    }
    const parsed = lagIncidentSchema.safeParse(old)
    expect(parsed.success).toBe(true)
  })
})
