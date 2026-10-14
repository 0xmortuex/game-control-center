/** The recorder: starts nothing without a game, hands incidents to the session, and its cost is measured and guarded. */
import { describe, expect, it } from 'vitest'
import { LagRecorder, OverheadMeter, type InputReading, type LagInputs, type RunningRef } from '../src/main/lag/recorder'
import { defaultLagSettings, type LagLive, type LagSettings } from '../src/shared/lag'
import { fixtureReading, FIXTURE_PERIOD } from '../src/main/lag/fixture'
import { T0 } from './lag-fixtures'

const GAME: RunningRef = { gameId: 'g1', name: 'Test Game', exe: 'testgame.exe' }

class FakeInputs implements LagInputs {
  starts = 0
  stops = 0
  ticks = 0
  reduced = 0
  n = 0
  /** What one tick of reading "costs", advanced on the fake clock. */
  costMs = 0.2
  constructor(private readonly clock: { perf: number }) {}
  start(): void {
    this.starts++
    this.n = 0
  }
  stop(): void {
    this.stops++
  }
  tick(): void {
    this.ticks++
    this.n++
    this.clock.perf += this.costMs
  }
  read(): InputReading {
    return fixtureReading(this.n)
  }
  reduce(): string {
    this.reduced++
    this.costMs = 0.1
    return 'the per-program list'
  }
}

function setup(over: { running?: RunningRef[]; settings?: LagSettings; budgetMs?: number; cost?: number } = {}) {
  const clock = { now: T0, perf: 0 }
  let running = over.running ?? [GAME]
  let settings = over.settings ?? defaultLagSettings()
  const inputs = new FakeInputs(clock)
  if (over.cost !== undefined) inputs.costMs = over.cost
  const live: LagLive[] = []
  const reports: string[] = []
  let id = 0
  const rec = new LagRecorder({
    now: () => clock.now,
    perf: () => clock.perf,
    newId: () => `i-${id++}`,
    running: () => running,
    settings: () => settings,
    inputs,
    onLive: (l) => live.push(l),
    report: (m) => reports.push(m),
    ...(over.budgetMs === undefined ? {} : { budgetMs: over.budgetMs })
  })
  const tick = (n = 1): void => {
    for (let i = 0; i < n; i++) {
      clock.now += 1000
      rec.tick()
    }
  }
  return {
    rec,
    inputs,
    live,
    reports,
    clock,
    tick,
    setRunning: (r: RunningRef[]) => {
      running = r
    },
    setSettings: (s: LagSettings) => {
      settings = s
    }
  }
}

describe('lag recorder', () => {
  it('reads nothing and starts nothing while no game runs', () => {
    const s = setup({ running: [] })
    s.tick(30)
    expect(s.inputs.starts).toBe(0)
    expect(s.inputs.ticks).toBe(0)
  })

  it('starts the readers with the first game and stops them with the last', () => {
    const s = setup()
    s.tick(3)
    expect(s.inputs.starts).toBe(1)
    expect(s.inputs.ticks).toBe(3)
    s.setRunning([])
    s.tick(1)
    expect(s.inputs.stops).toBe(1)
  })

  it('finds the scripted disk stall, counts it live and hands it over when the session ends', () => {
    const s = setup()
    s.tick(40)
    const livePoint = s.live.at(-1)
    expect(livePoint?.games[0]?.events).toBe(1)
    const incidents = s.rec.incidentsFor('g1')
    expect(incidents).toHaveLength(1)
    expect(incidents[0]?.causes[0]?.kind).toBe('disk')
    expect(incidents[0]?.suspects[0]?.name).toBe('TiWorker')
    // Taken: the recorder forgot the run and released the readers.
    expect(s.rec.incidentsFor('g1')).toEqual([])
    expect(s.inputs.stops).toBe(1)
  })

  it('the whole scripted cycle yields a disk, a ping, an fps-drop and a nothing-obvious incident', () => {
    const s = setup()
    s.tick(FIXTURE_PERIOD)
    const incidents = s.rec.incidentsFor('g1')
    expect(incidents.map((i) => i.kind)).toEqual(['frametime', 'ping', 'fps-drop', 'frametime'])
    expect(incidents.map((i) => i.verdict)).toEqual(['dominant', 'dominant', 'dominant', 'nothing-obvious'])
    expect(incidents[1]?.causes[0]?.kind).toBe('network')
    expect(incidents[2]?.suspects[0]?.name).toBe('obs64')
  })

  it('completes a pending incident when the session ends right after the event', () => {
    const s = setup()
    s.tick(21)
    const incidents = s.rec.incidentsFor('g1')
    expect(incidents).toHaveLength(1)
  })

  it('does nothing when switched off, but keeps what it already found until the session takes it', () => {
    const s = setup()
    s.tick(25)
    expect(s.live.at(-1)?.games[0]?.events).toBe(1)
    s.setSettings({ enabled: false, sensitivity: 'normal' })
    const before = s.inputs.ticks
    s.tick(70)
    expect(s.inputs.ticks).toBe(before)
    expect(s.rec.incidentsFor('g1').length).toBe(1)
  })

  it('a thrown reading is reported and the next tick still runs', () => {
    const s = setup()
    s.tick(2)
    const orig = s.inputs.read.bind(s.inputs)
    let first = true
    s.inputs.read = (): InputReading => {
      if (first) {
        first = false
        throw new Error('counter exploded')
      }
      return orig()
    }
    s.tick(2)
    expect(s.reports.join(' ')).toMatch(/counter exploded/)
    expect(s.inputs.ticks).toBe(4)
  })

  it('forgets a run whose session never came for it', () => {
    const s = setup()
    s.tick(5)
    s.setRunning([])
    s.tick(80)
    expect(s.rec.incidentsFor('g1')).toEqual([])
  })

  it('switching sensitivity applies to the running game', () => {
    const s = setup()
    s.tick(3)
    s.setSettings({ enabled: true, sensitivity: 'high' })
    s.tick(1)
    expect(s.live.at(-1)?.sensitivity).toBe('high')
  })
})

describe('overhead', () => {
  it('measures the cost of every tick against the fake clock budget', () => {
    const s = setup({ cost: 0.4 })
    s.tick(60)
    const st = s.rec.overhead.stats()
    expect(st).not.toBeNull()
    expect(st?.avg).toBeCloseTo(0.4, 5)
    expect(st?.max).toBeCloseTo(0.4, 5)
    // The default design budget: well under 1 ms of this app's time per second.
    expect(st?.avg ?? 99).toBeLessThan(1)
    expect(s.live.at(-1)?.overheadMs?.avg).toBeCloseTo(0.4, 2)
    expect(s.inputs.reduced).toBe(0)
  })

  it('when the average cost is over budget it turns the per-program reading off and says so', () => {
    const s = setup({ cost: 12, budgetMs: 8 })
    s.tick(35)
    expect(s.inputs.reduced).toBe(1)
    expect(s.reports.join(' ')).toMatch(/over its 8 ms budget/)
    expect(s.reports.join(' ')).toMatch(/turned off the per-program list/)
    expect(s.live.at(-1)?.problem).toMatch(/turned off/)
    // Said once, not every tick.
    s.tick(40)
    expect(s.reports.filter((r) => /budget/.test(r))).toHaveLength(1)
  })

  it('the meter keeps a rolling window and the worst value', () => {
    const m = new OverheadMeter(3)
    for (const v of [1, 2, 3, 10, 2]) m.add(v)
    expect(m.count).toBe(3)
    expect(m.stats()).toEqual({ avg: 5, max: 10 })
    m.add(Number.NaN)
    m.add(-1)
    expect(m.count).toBe(3)
  })

  it('has no stats before the first reading', () => {
    expect(new OverheadMeter().stats()).toBeNull()
  })
})
