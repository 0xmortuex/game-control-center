/** Cause attribution: what the verdict names, how sure it sounds, and that it never invents a cause. */
import { describe, expect, it } from 'vitest'
import { LagTracker, analyzeSpike, buildTimeline, type LagSample, type SpikeEvent } from '../src/shared/lag-engine'
import { lagIncidentSchema, type LagIncident } from '../src/shared/lag'
import { run, T0 } from './lag-fixtures'
import { i18nFor } from '../src/shared/i18n'

const I18N_EN = i18nFor('en')

const SPIKE_AT = 40

function hitch(i: number): Partial<LagSample> {
  return i === SPIKE_AT ? { frametimeMs: 160, fps: 60 } : {}
}

/** 60 quiet seconds with `during` applied to seconds 38..42 and a frame-time hitch at second 40. */
function series(during: Partial<LagSample>): LagSample[] {
  return run(0, 60, (i) => (i >= SPIKE_AT - 2 && i <= SPIKE_AT + 2 ? { ...hitch(i), ...during } : hitch(i)))
}

const frameEvent: SpikeEvent = { kind: 'frametime', at: T0 + SPIKE_AT * 1000, value: 160, normal: 7, seconds: 1, fpsLimit: null }

describe('attribution', () => {
  it('disk-bound: a saturated disk with a program writing to it', () => {
    const s = series({
      diskBusy: 100,
      diskQueue: 8,
      procs: [
        { name: 'TiWorker', cpu: 6, ioBps: 90_000_000 },
        { name: 'chrome', cpu: 3, ioBps: 20_000 }
      ]
    })
    const a = analyzeSpike(I18N_EN, s, frameEvent)
    expect(a.verdict).toBe('dominant')
    expect(a.causes[0]?.kind).toBe('disk')
    expect(a.headline).toContain('disk')
    expect(a.suspects[0]).toMatchObject({ name: 'TiWorker', what: 'disk' })
    expect(a.suspects[0]?.share).toBeGreaterThan(90)
    expect(a.suggestion).toMatch(/Windows Update/)
    expect(a.suggestion).toMatch(/pause/i)
  })

  it('CPU hog: one program took a big share of the CPU', () => {
    const s = series({
      cpu: 78,
      cpuMaxCore: 80,
      procs: [
        { name: 'obs64', cpu: 38, ioBps: 1000 },
        { name: 'discord', cpu: 2, ioBps: 1000 }
      ]
    })
    const a = analyzeSpike(I18N_EN, s, frameEvent)
    expect(a.causes[0]?.kind).toBe('cpu-process')
    expect(a.suspects[0]).toMatchObject({ name: 'obs64', what: 'cpu' })
    expect(a.headline).toContain('obs64.exe')
    expect(['dominant', 'probable']).toContain(a.verdict)
    expect(a.suggestion).toContain('obs64.exe')
  })

  it('memory pressure: almost no free memory and a full commit charge', () => {
    const s = series({ memAvailMb: 300, memCommitPct: 96 })
    const a = analyzeSpike(I18N_EN, s, frameEvent)
    expect(a.causes[0]?.kind).toBe('memory')
    expect(a.verdict).toBe('dominant')
    expect(a.suspects).toEqual([])
    expect(a.details.join(' ')).toMatch(/not recorded/)
  })

  it('GPU-bound: the graphics card jumped to 100% and the CPU was fine', () => {
    const s = series({ gpu: 100, cpu: 40, cpuMaxCore: 60 })
    const a = analyzeSpike(I18N_EN, s, frameEvent)
    expect(a.causes[0]?.kind).toBe('gpu-bound')
    expect(a.suggestion).toMatch(/graphics/i)
  })

  it('a GPU that was already full is weak evidence for a hitch', () => {
    const s = run(0, 60, (i) => ({ gpu: 99, ...hitch(i) }))
    const a = analyzeSpike(I18N_EN, s, frameEvent)
    expect(a.verdict).toBe('nothing-obvious')
  })

  it('one core pegged while the GPU is not full is a main-thread limit', () => {
    const s = series({ cpu: 60, cpuMaxCore: 100, gpu: 55 })
    const a = analyzeSpike(I18N_EN, s, frameEvent)
    expect(a.causes[0]?.kind).toBe('cpu-bound')
    expect(a.causes[0]?.text).toMatch(/one CPU core/i)
  })

  it('nothing obvious: the readings did not move, and it says what it looked at', () => {
    const a = analyzeSpike(I18N_EN, series({}), frameEvent)
    expect(a.verdict).toBe('nothing-obvious')
    expect(a.causes).toEqual([])
    expect(a.suspects).toEqual([])
    expect(a.suggestion).toBeNull()
    expect(a.headline).toMatch(/Nothing obvious/)
    expect(a.details.join(' ')).toMatch(/Looked at: CPU, GPU, memory, disk, network, programs/)
  })

  it('nothing obvious and no readings: says nothing was readable, never invents a cause', () => {
    const blind = run(0, 60, (i) => ({ cpu: null, cpuMaxCore: null, gpu: null, memAvailMb: null, memCommitPct: null, diskBusy: null, diskQueue: null, netBytes: null, netSat: null, perfLimit: null, procs: [], ...hitch(i) }))
    const a = analyzeSpike(I18N_EN, blind, frameEvent)
    expect(a.verdict).toBe('nothing-obvious')
    expect(a.details.join(' ')).toMatch(/nothing was readable/)
  })

  it('two competing causes are "probably", with the other one as "coincided"', () => {
    const s = series({ diskBusy: 85, diskQueue: 2, memAvailMb: 700, memCommitPct: 80 })
    const a = analyzeSpike(I18N_EN, s, frameEvent)
    expect(a.verdict).toBe('probable')
    expect(a.headline).toMatch(/Probably/)
    expect(a.details.join(' ')).toMatch(/Coincided with/)
  })

  it('network saturation explains a ping spike but is weighed down for frame spikes', () => {
    const ping: SpikeEvent = { kind: 'ping', at: T0 + SPIKE_AT * 1000, value: 300, normal: 20, seconds: 1, fpsLimit: null }
    const s = series({ netSat: 95, netBytes: 12_000_000 })
    const forPing = analyzeSpike(I18N_EN, s, ping)
    const forFrame = analyzeSpike(I18N_EN, s, frameEvent)
    expect(forPing.causes[0]?.kind).toBe('network')
    expect(forPing.suspects).toEqual([])
    expect(forPing.details.join(' ')).toMatch(/does not say which program/)
    expect(forPing.causes[0]?.score).toBeGreaterThan(forFrame.causes[0]?.score ?? 0)
  })

  it('a heat or power limit is reported when Windows held the CPU back', () => {
    const a = analyzeSpike(I18N_EN, series({ perfLimit: 50 }), frameEvent)
    expect(a.causes[0]?.kind).toBe('throttle')
  })

  it('a program that was already busy before is not blamed', () => {
    const busy = [{ name: 'chrome', cpu: 30, ioBps: 0 }]
    const s = run(0, 60, (i) => ({ procs: busy, ...hitch(i) }))
    const a = analyzeSpike(I18N_EN, s, frameEvent)
    expect(a.causes.find((c) => c.kind === 'cpu-process')).toBeUndefined()
  })
})

describe('incident assembly', () => {
  function track(samples: LagSample[]): { incidents: LagIncident[]; tracker: LagTracker } {
    let n = 0
    const tracker = new LagTracker({ i18n: I18N_EN,  sensitivity: 'normal', newId: () => `i-${n++}` })
    const incidents: LagIncident[] = []
    for (const s of samples) incidents.push(...tracker.push(s))
    return { incidents, tracker }
  }

  it('freezes 10 s before and 5 s after, validates against the stored schema, names the program only', () => {
    const s = series({ diskBusy: 100, diskQueue: 9, procs: [{ name: 'MsMpEng', cpu: 10, ioBps: 70_000_000 }] })
    const { incidents } = track(s)
    expect(incidents).toHaveLength(1)
    const inc = incidents[0] as LagIncident
    expect(() => lagIncidentSchema.parse(inc)).not.toThrow()
    expect(inc.timeline.startOffset).toBe(-10)
    expect(inc.timeline.frametimeMs).toHaveLength(16)
    expect(inc.timeline.frametimeMs[10]).toBe(160)
    expect(inc.timeline.disk[10]).toBe(100)
    expect(inc.suggestion).toMatch(/Defender/)
    expect(JSON.stringify(inc)).not.toMatch(/[A-Za-z]:\\\\/) // no paths
  })

  it('writes the incident only once the 5 s after the event exist', () => {
    const s = series({})
    let n = 0
    const tracker = new LagTracker({ i18n: I18N_EN,  sensitivity: 'normal', newId: () => `i-${n++}` })
    let doneAt = -1
    s.forEach((x, i) => {
      if (tracker.push(x).length > 0 && doneAt < 0) doneAt = i
    })
    expect(doneAt).toBe(SPIKE_AT + 5)
  })

  it('counts the event right away (for the live badge) before the verdict is written', () => {
    const s = series({})
    const tracker = new LagTracker({ i18n: I18N_EN,  sensitivity: 'normal', newId: () => 'x' })
    for (let i = 0; i <= SPIKE_AT; i++) tracker.push(s[i] as LagSample)
    expect(tracker.events).toBe(1)
    expect(tracker.completed()).toHaveLength(0)
    expect(tracker.last.headline).toMatch(/A frame took 160 ms/)
  })

  it('flush completes a pending incident with the seconds that exist (the game ended)', () => {
    const s = series({})
    const tracker = new LagTracker({ i18n: I18N_EN,  sensitivity: 'normal', newId: () => 'x' })
    for (let i = 0; i <= SPIKE_AT + 1; i++) tracker.push(s[i] as LagSample)
    const out = tracker.flush()
    expect(out).toHaveLength(1)
    expect(out[0]?.timeline.frametimeMs.slice(12)).toEqual([null, null, null, null])
  })

  it('stores at most the per-session cap but keeps counting', () => {
    let n = 0
    const tracker = new LagTracker({ i18n: I18N_EN,  sensitivity: 'normal', newId: () => `i-${n++}`, maxIncidents: 3 })
    const s = run(0, 400, (i) => (i > 20 && i % 15 === 0 ? { frametimeMs: 150 } : null))
    for (const x of s) tracker.push(x)
    tracker.flush()
    expect(tracker.completed()).toHaveLength(3)
    expect(tracker.events).toBeGreaterThan(3)
  })

  it('a clock set back finishes what was pending and starts a fresh buffer', () => {
    const before = run(100, 41, (i) => (i === 140 ? { frametimeMs: 160 } : null))
    const after = run(5, 10)
    const tracker = new LagTracker({ i18n: I18N_EN,  sensitivity: 'normal', newId: () => 'x' })
    for (const x of [...before, ...after]) tracker.push(x)
    expect(tracker.completed()).toHaveLength(1)
    expect(tracker.buffered).toBe(10)
  })

  it('the fps-drop length is measured from the readings, not just the detection point', () => {
    const s = run(0, 80, (i) => (i >= 30 && i < 45 ? { fps: 40 } : null))
    const { incidents, tracker } = track(s)
    tracker.flush()
    expect(incidents[0]?.kind).toBe('fps-drop')
    expect(incidents[0]?.seconds).toBeGreaterThanOrEqual(5)
  })
})

describe('timeline', () => {
  it('leaves a missing second as null and rounds values', () => {
    const s = run(0, 30).filter((x) => x.t !== T0 + 18_000)
    const t = buildTimeline(s, T0 + 20_000)
    expect(t.frametimeMs[8]).toBeNull()
    expect(t.frametimeMs[9]).toBe(8.5)
    expect(t.cpu).toHaveLength(16)
  })
})
