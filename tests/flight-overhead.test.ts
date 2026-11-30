/**
 * Flight recorder overhead: the ranking, evidence and context are computed once per INCIDENT, not
 * per tick, so the per-second cost stays what it was. The recorder's own guard still turns the
 * per-program reading off when a tick is over budget.
 */
import { describe, expect, it } from 'vitest'
import { LagTracker, emptySample } from '../src/shared/lag-engine'
import { LagRecorder, OverheadMeter, type InputReading, type LagInputs } from '../src/main/lag/recorder'
import { run } from './lag-fixtures'
import { i18nFor } from '../src/shared/i18n'

const I18N_EN = i18nFor('en')

describe('per-tick cost', () => {
  it('feeding a quiet second stays far below a millisecond, with the clock reading present', () => {
    const tr = new LagTracker({ i18n: I18N_EN,  sensitivity: 'normal', newId: () => 'x' })
    const samples = run(0, 3000, () => ({ gpuClockPct: 99 }))
    const t0 = performance.now()
    for (const s of samples) tr.push(s)
    const per = (performance.now() - t0) / samples.length
    expect(per).toBeLessThan(0.5)
  })

  it('the one-off cost of explaining an incident (ranking, evidence, context) is small', () => {
    const tr = new LagTracker({ i18n: I18N_EN,  sensitivity: 'normal', newId: () => `i${Math.random()}` })
    const samples = run(0, 400, (i) => (i % 40 === 20 ? { frametimeMs: 180, fps: 50, diskBusy: 100, diskQueue: 5, procs: [{ name: 'TiWorker', cpu: 30, ioBps: 70_000_000 }] } : { gpuClockPct: 97 }))
    const t0 = performance.now()
    let found = 0
    for (const s of samples) found += tr.push(s).length
    const total = performance.now() - t0
    expect(found).toBeGreaterThan(5)
    expect(total / samples.length).toBeLessThan(1)
  })
})

describe('the overhead guard still bites', () => {
  it('a reader that costs 12 ms a second gets its per-program reading turned off', () => {
    let clock = 0
    let perfNow = 0
    let reduced = 0
    const inputs: LagInputs = {
      start: () => undefined,
      stop: () => undefined,
      tick: () => undefined,
      read: (): InputReading => {
        perfNow += 12 // the reading itself is slow
        const { t: _t, ...rest } = emptySample(0)
        void _t
        return { ...rest, gpuClockPct: 99 }
      },
      reduce: () => {
        reduced++
        return 'the per-program list'
      }
    }
    const reports: string[] = []
    const rec = new LagRecorder({
      now: () => (clock += 1000),
      perf: () => perfNow,
      newId: () => 'i',
      running: () => [{ gameId: 'g', name: 'G', exe: 'g.exe' }],
      settings: () => ({ enabled: true, sensitivity: 'normal' }),
      inputs,
      meter: new OverheadMeter(),
      onLive: () => undefined,
      report: (m) => reports.push(m)
    })
    for (let i = 0; i < 40; i++) rec.tick()
    expect(reduced).toBe(1)
    expect(reports.join(' ')).toMatch(/over its 8 ms budget/)
  })
})
