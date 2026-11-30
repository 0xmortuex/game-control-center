/** Ring buffer bounds and the storage bounds for incidents. */
import { describe, expect, it } from 'vitest'
import { boundIncidentTotal, LagTracker, RingBuffer } from '../src/shared/lag-engine'
import { lagIncidentSchema, MAX_INCIDENTS_PER_SESSION, MAX_TIMELINE_POINTS } from '../src/shared/lag'
import { run } from './lag-fixtures'
import { i18nFor } from '../src/shared/i18n'

const I18N_EN = i18nFor('en')

describe('RingBuffer', () => {
  it('never holds more than its capacity and drops the oldest first', () => {
    const r = new RingBuffer<number>(3)
    for (let i = 1; i <= 10; i++) r.push(i)
    expect(r.length).toBe(3)
    expect(r.toArray()).toEqual([8, 9, 10])
  })

  it('rejects a capacity that is not a positive integer', () => {
    expect(() => new RingBuffer<number>(0)).toThrow(/positive integer/)
    expect(() => new RingBuffer<number>(2.5)).toThrow(/positive integer/)
  })

  it('clear empties it and it keeps working', () => {
    const r = new RingBuffer<number>(2)
    r.push(1)
    r.clear()
    expect(r.length).toBe(0)
    r.push(5)
    expect(r.toArray()).toEqual([5])
  })

  it('the tracker keeps at most 90 seconds however long the game runs', () => {
    const t = new LagTracker({ i18n: I18N_EN,  sensitivity: 'normal', newId: () => 'x' })
    for (const s of run(0, 5000)) t.push(s)
    expect(t.buffered).toBe(90)
  })
})

describe('storage bounds', () => {
  it('a stored timeline has at most MAX_TIMELINE_POINTS points per series', () => {
    const t = new LagTracker({ i18n: I18N_EN,  sensitivity: 'normal', newId: () => 'x' })
    for (const s of run(0, 60, (i) => (i === 40 ? { frametimeMs: 150 } : null))) t.push(s)
    t.flush()
    const inc = t.completed()[0]
    expect(inc).toBeDefined()
    if (!inc) return
    for (const series of [inc.timeline.frametimeMs, inc.timeline.fps, inc.timeline.pingMs, inc.timeline.cpu, inc.timeline.gpu, inc.timeline.disk]) {
      expect(series.length).toBeLessThanOrEqual(MAX_TIMELINE_POINTS)
    }
    expect(lagIncidentSchema.safeParse(inc).success).toBe(true)
    // One incident is small: well under 3 KB.
    expect(JSON.stringify(inc).length).toBeLessThan(3000)
  })

  it('a session never keeps more than the per-session cap', () => {
    const t = new LagTracker({ i18n: I18N_EN,  sensitivity: 'high', newId: () => `i-${Math.random()}` })
    for (const s of run(0, 2000, (i) => (i > 20 && i % 8 === 0 ? { frametimeMs: 150 } : null))) t.push(s)
    t.flush()
    expect(t.completed().length).toBe(MAX_INCIDENTS_PER_SESSION)
    expect(t.events).toBeGreaterThan(MAX_INCIDENTS_PER_SESSION)
  })

  it('the whole history drops the oldest sessions incidents first and leaves the sessions', () => {
    const mk = (id: string, n: number): { id: string; incidents?: number[] } => (n === 0 ? { id } : { id, incidents: Array.from({ length: n }, (_, i) => i) })
    const sessions = [mk('a', 5), mk('b', 0), mk('c', 4), mk('d', 3)]
    const out = boundIncidentTotal(sessions, 8)
    expect(out.map((s) => s.id)).toEqual(['a', 'b', 'c', 'd'])
    expect(out.map((s) => s.incidents?.length ?? 0)).toEqual([1, 0, 4, 3])
    // The newest incidents of the cut session survive.
    expect(out[0]?.incidents).toEqual([4])
  })

  it('under the cap nothing changes', () => {
    const sessions = [{ id: 'a', incidents: [1, 2] }]
    expect(boundIncidentTotal(sessions, 10)).toEqual(sessions)
  })

  it('a session that loses all of its incidents has no incidents field left', () => {
    const out = boundIncidentTotal([{ id: 'a', incidents: [1, 2] }, { id: 'b', incidents: [3] }], 1)
    expect(out[0]).toEqual({ id: 'a' })
    expect(out[1]).toEqual({ id: 'b', incidents: [3] })
  })
})
