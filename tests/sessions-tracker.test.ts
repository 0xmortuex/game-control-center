/**
 * The session state machine with a fake clock: start, stop, crash recovery, a clock that goes
 * backwards, and two games at once.
 */
import { describe, expect, it } from 'vitest'
import { emptyApplied, sessionSchema, type ActiveSession, type Applied } from '../src/shared/sessions'
import { mergeApplied, recoverSessions, SessionTracker } from '../src/main/sessions/tracker'

const T0 = Date.parse('2026-10-13T18:00:00.000Z')
const MIN = 60_000

function clock(start = T0) {
  let t = start
  let n = 0
  return {
    now: () => t,
    set: (ms: number) => void (t = ms),
    advance: (ms: number) => void (t += ms),
    newId: () => `s-${n++}`
  }
}

const roblox = { gameId: 'roblox', gameName: 'Roblox', exe: 'RobloxPlayerBeta.exe' }
const cs2 = { gameId: 'cs2', gameName: 'Counter-Strike 2', exe: 'cs2.exe' }
const withBypass: Applied = { ...emptyApplied(), bypass: { profileName: 'Roblox', byGame: true } }

describe('session start and stop', () => {
  it('records the start, the duration and a clean restore', () => {
    const c = clock()
    const t = new SessionTracker(c)
    expect(t.start(roblox)).toBe(true)
    c.advance(42 * MIN)
    const rec = t.end('roblox', 'game-exited', [])
    expect(rec).toMatchObject({
      id: 's-0',
      gameId: 'roblox',
      startedAt: '2026-10-13T18:00:00.000Z',
      endedAt: '2026-10-13T18:42:00.000Z',
      durationMs: 42 * MIN,
      restore: 'clean',
      endReason: 'game-exited',
      clockWarning: false,
      problems: []
    })
    expect(sessionSchema.safeParse(rec).success).toBe(true)
    expect(t.list()).toEqual([])
  })

  it('failed restore steps make the record "problems", with the texts kept', () => {
    const c = clock()
    const t = new SessionTracker(c)
    t.start(roblox)
    c.advance(MIN)
    const rec = t.end('roblox', 'game-exited', ['gamma: ramp refused'])
    expect(rec).toMatchObject({ restore: 'problems', problems: ['gamma: ramp refused'] })
  })

  it('starting a game that already has a session changes nothing', () => {
    const c = clock()
    const t = new SessionTracker(c)
    t.start(roblox)
    c.advance(5 * MIN)
    expect(t.start(roblox)).toBe(false)
    c.advance(5 * MIN)
    expect(t.end('roblox', 'game-exited', [])?.durationMs).toBe(10 * MIN)
  })

  it('ending a game with no session returns null', () => {
    expect(new SessionTracker(clock()).end('nope', 'game-exited', [])).toBeNull()
  })

  it('keeps the union of what was seen on, at the start and at the end', () => {
    const c = clock()
    const t = new SessionTracker(c)
    t.start(roblox, withBypass)
    expect(t.noteApplied('roblox', { ...emptyApplied(), boost: true })).toBe(true)
    expect(t.noteApplied('roblox', { ...emptyApplied(), boost: true })).toBe(false)
    const rec = t.end('roblox', 'game-exited', [], { ...emptyApplied(), gamma: 'light', overlay: true })
    expect(rec?.applied).toEqual({ bypass: { profileName: 'Roblox', byGame: true }, boost: true, gamma: 'light', crosshair: false, overlay: true })
  })

  it('mergeApplied keeps the first bypass and gamma seen', () => {
    const a: Applied = { ...emptyApplied(), bypass: { profileName: 'A', byGame: true }, gamma: 'light' }
    const b: Applied = { ...emptyApplied(), bypass: { profileName: 'B', byGame: false }, gamma: 'strong' }
    expect(mergeApplied(a, b)).toMatchObject({ bypass: { profileName: 'A' }, gamma: 'light' })
  })
})

describe('two games at once', () => {
  it('are tracked and closed independently', () => {
    const c = clock()
    const t = new SessionTracker(c)
    t.start(roblox)
    c.advance(10 * MIN)
    t.start(cs2)
    c.advance(5 * MIN)
    const first = t.end('roblox', 'game-exited', [])
    expect(first).toMatchObject({ gameId: 'roblox', durationMs: 15 * MIN })
    expect(t.list().map((s) => s.gameId)).toEqual(['cs2'])
    c.advance(MIN)
    expect(t.end('cs2', 'game-exited', [])).toMatchObject({ gameId: 'cs2', durationMs: 6 * MIN })
  })

  it('the app quitting ends every running game', () => {
    const c = clock()
    const t = new SessionTracker(c)
    t.start(roblox)
    t.start(cs2)
    c.advance(3 * MIN)
    const all = t.endAll('app-quit', ['bypass: gone'])
    expect(all.map((r) => [r.gameId, r.endReason, r.restore])).toEqual([
      ['roblox', 'app-quit', 'problems'],
      ['cs2', 'app-quit', 'problems']
    ])
    expect(t.list()).toEqual([])
  })
})

describe('clock going backwards', () => {
  it('keeps what was seen before the step back and warns, never a negative or invented length', () => {
    const c = clock()
    const t = new SessionTracker(c)
    t.start(roblox)
    c.advance(20 * MIN)
    expect(t.heartbeat()).toBe(true)
    c.set(T0 - 60 * MIN) // the PC clock is set back an hour
    const rec = t.end('roblox', 'game-exited', [])
    expect(rec).toMatchObject({ durationMs: 20 * MIN, clockWarning: true, endedAt: '2026-10-13T18:20:00.000Z' })
    expect(sessionSchema.safeParse(rec).success).toBe(true)
  })

  it('a step back before the first heartbeat gives a zero length with the warning', () => {
    const c = clock()
    const t = new SessionTracker(c)
    t.start(roblox)
    c.set(T0 - MIN)
    expect(t.end('roblox', 'game-exited', [])).toMatchObject({ durationMs: 0, clockWarning: true })
  })

  it('a heartbeat never moves backwards', () => {
    const c = clock()
    const t = new SessionTracker(c)
    t.start(roblox)
    c.advance(10 * MIN)
    t.heartbeat()
    c.set(T0)
    expect(t.heartbeat()).toBe(false)
    expect(t.list()[0]?.lastSeenAt).toBe('2026-10-13T18:10:00.000Z')
  })
})

describe('crash recovery', () => {
  const leftover: ActiveSession[] = [
    { id: 's-9', gameId: 'roblox', gameName: 'Roblox', exe: 'RobloxPlayerBeta.exe', startedAt: '2026-10-13T18:00:00.000Z', lastSeenAt: '2026-10-13T19:30:00.000Z', applied: withBypass }
  ]

  it('closes a left-over session at its last heartbeat, as recovered, with what the start put back', () => {
    const [rec] = recoverSessions(leftover, ['The screen gamma was put back at the next start.'], [])
    expect(rec).toMatchObject({
      endedAt: '2026-10-13T19:30:00.000Z',
      durationMs: 90 * MIN,
      restore: 'recovered',
      endReason: 'recovered',
      notes: ['The screen gamma was put back at the next start.']
    })
    expect(sessionSchema.safeParse(rec).success).toBe(true)
  })

  it('a heartbeat before the start (corrupt file) cannot give a negative length', () => {
    const bad: ActiveSession[] = leftover.map((s) => ({ ...s, lastSeenAt: '2026-10-13T17:00:00.000Z' }))
    expect(recoverSessions(bad, [], [])[0]).toMatchObject({ durationMs: 0, endedAt: '2026-10-13T18:00:00.000Z' })
  })
})
