/** Aggregation, filters and the CSV export of the Sessions page. */
import { describe, expect, it } from 'vitest'
import type { SessionRecord } from '../src/shared/sessions'
import { emptyApplied } from '../src/shared/sessions'
import { i18nFor } from '../src/shared/i18n'

const EN = i18nFor('en').t
import {
  appliedParts,
  csvCell,
  CSV_HEADER,
  filterSessions,
  formatDuration,
  gameTotals,
  longestSession,
  overlapMs,
  sessionsToCsv,
  startOfMonth,
  startOfWeek
} from '../src/shared/sessions-logic'

const MIN = 60_000
/** Local-time constructor so the week/month maths do not depend on the machine's zone. */
const local = (y: number, mo: number, d: number, h = 0, mi = 0): number => new Date(y, mo - 1, d, h, mi).getTime()

function rec(over: Partial<SessionRecord> & { start: number; minutes: number }): SessionRecord {
  const { start, minutes, ...rest } = over
  return {
    id: `s-${start}`,
    gameId: 'roblox',
    gameName: 'Roblox',
    exe: 'RobloxPlayerBeta.exe',
    startedAt: new Date(start).toISOString(),
    endedAt: new Date(start + minutes * MIN).toISOString(),
    durationMs: minutes * MIN,
    applied: emptyApplied(),
    restore: 'clean',
    endReason: 'game-exited',
    problems: [],
    notes: [],
    clockWarning: false,
    summary: null,
    ...rest
  }
}

describe('week and month boundaries', () => {
  it('the week starts on Monday 00:00 local time', () => {
    // 2026-10-13 is a Tuesday.
    expect(startOfWeek(local(2026, 10, 13, 15, 30))).toBe(local(2026, 10, 12))
    expect(startOfWeek(local(2026, 10, 12, 0, 0))).toBe(local(2026, 10, 12))
    // Sunday belongs to the week that began the Monday before.
    expect(startOfWeek(local(2026, 10, 18, 23, 59))).toBe(local(2026, 10, 12))
  })

  it('the month starts on the 1st 00:00 local time', () => {
    expect(startOfMonth(local(2026, 10, 31, 23, 0))).toBe(local(2026, 10, 1))
  })
})

describe('overlap', () => {
  it('counts only the part of a session inside the range', () => {
    const s = rec({ start: local(2026, 10, 11, 23, 0), minutes: 120 }) // Sunday 23:00 to Monday 01:00
    expect(overlapMs(s, local(2026, 10, 12), local(2026, 10, 19))).toBe(60 * MIN)
  })

  it('a session with a clock warning counts nothing in a range', () => {
    expect(overlapMs(rec({ start: local(2026, 10, 13, 10), minutes: 30, clockWarning: true }), 0, Number.MAX_SAFE_INTEGER)).toBe(0)
  })
})

describe('per-game totals', () => {
  const now = local(2026, 10, 14, 12, 0) // Wednesday
  const sessions: SessionRecord[] = [
    rec({ start: local(2026, 10, 13, 20), minutes: 60 }), // this week
    rec({ start: local(2026, 10, 12, 9), minutes: 30 }), // this week (Monday)
    rec({ start: local(2026, 10, 9, 20), minutes: 200 }), // last week, this month
    rec({ start: local(2026, 9, 28, 20), minutes: 500, gameId: 'cs2', gameName: 'Counter-Strike 2' }), // last month
    rec({ start: local(2026, 10, 13, 8), minutes: 45, gameId: 'cs2', gameName: 'Counter-Strike 2' })
  ]

  it('sums this week, this month, the longest and the count per game', () => {
    const totals = gameTotals(sessions, now)
    const roblox = totals.find((t) => t.gameId === 'roblox')
    const cs2 = totals.find((t) => t.gameId === 'cs2')
    expect(roblox).toMatchObject({ sessions: 3, weekMs: 90 * MIN, monthMs: 290 * MIN, totalMs: 290 * MIN, longestMs: 200 * MIN })
    expect(cs2).toMatchObject({ sessions: 2, weekMs: 45 * MIN, monthMs: 45 * MIN, totalMs: 545 * MIN, longestMs: 500 * MIN })
  })

  it('lists the most played game first', () => {
    expect(gameTotals(sessions, now).map((t) => t.gameId)).toEqual(['cs2', 'roblox'])
  })

  it('a session that ended after a slightly old "now" is still counted (the page ticks every 30 s)', () => {
    const s = rec({ start: local(2026, 10, 14, 11), minutes: 120 }) // ends 13:00, "now" is 12:00
    expect(gameTotals([s], now)[0]?.weekMs).toBe(120 * MIN)
  })

  it('finds the longest session overall', () => {
    expect(longestSession(sessions)?.durationMs).toBe(500 * MIN)
    expect(longestSession([])).toBeNull()
  })
})

describe('filters', () => {
  const a = rec({ start: local(2026, 10, 13, 20), minutes: 60, applied: { ...emptyApplied(), bypass: { profileName: 'Roblox', byGame: true } } })
  const b = rec({ start: local(2026, 10, 1, 20), minutes: 30, gameId: 'cs2', gameName: 'CS2', restore: 'problems', problems: ['gamma: refused'] })
  const c = rec({ start: local(2026, 9, 1, 20), minutes: 30, restore: 'recovered', applied: { ...emptyApplied(), boost: true } })
  const all = [a, b, c]

  it('by game', () => expect(filterSessions(all, { gameId: 'cs2' })).toEqual([b]))
  it('by period (ended at or after)', () => expect(filterSessions(all, { since: local(2026, 10, 2) })).toEqual([a]))
  it('by restore state', () => {
    expect(filterSessions(all, { restore: 'clean' })).toEqual([a])
    expect(filterSessions(all, { restore: 'problems' })).toEqual([b, c])
  })
  it('by what was on', () => {
    expect(filterSessions(all, { has: 'bypass' })).toEqual([a])
    expect(filterSessions(all, { has: 'boost' })).toEqual([c])
    expect(filterSessions(all, { has: 'gamma' })).toEqual([])
  })
  it('filters combine', () => expect(filterSessions(all, { gameId: 'roblox', restore: 'problems' })).toEqual([c]))
})

describe('text helpers', () => {
  it('formats durations', () => {
    expect(formatDuration(45_000)).toBe('45 s')
    expect(formatDuration(7 * MIN)).toBe('7 min')
    expect(formatDuration(125 * MIN)).toBe('2 h 05 min')
    expect(formatDuration(-5)).toBe('0 s')
  })

  it('lists what was applied in words', () => {
    expect(appliedParts(EN, { bypass: { profileName: 'Roblox', byGame: true }, boost: true, gamma: 'strong', crosshair: false, overlay: true })).toEqual([
      'Bypass: Roblox (started for this game)',
      'Game boost',
      'Gamma light: strong',
      'Overlay'
    ])
    expect(appliedParts(EN, emptyApplied())).toEqual([])
  })
})

describe('CSV export', () => {
  it('quotes cells with a comma, a quote or a line break, doubling quotes', () => {
    expect(csvCell('plain')).toBe('plain')
    expect(csvCell('a,b')).toBe('"a,b"')
    expect(csvCell('say "hi"')).toBe('"say ""hi"""')
    expect(csvCell('two\nlines')).toBe('"two\nlines"')
    expect(csvCell('cr\rhere')).toBe('"cr\rhere"')
    expect(csvCell(42)).toBe('42')
  })

  it('stops a name from being read as a spreadsheet formula', () => {
    expect(csvCell('=HYPERLINK("http://x","y")')).toBe(`"'=HYPERLINK(""http://x"",""y"")"`)
    expect(csvCell('+1')).toBe("'+1")
    expect(csvCell('-2')).toBe("'-2")
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)")
    expect(csvCell('\tTAB')).toBe("'\tTAB")
    expect(csvCell('a=b')).toBe('a=b')
  })

  it('writes a BOM, a header row and one CRLF-ended row per session, oldest first as given', () => {
    const s = rec({
      start: Date.parse('2026-10-13T18:00:00.000Z'),
      minutes: 61,
      gameName: 'Game, "Deluxe"',
      applied: { bypass: { profileName: 'Roblox', byGame: true }, boost: true, gamma: 'light', crosshair: false, overlay: false },
      restore: 'problems',
      problems: ['gamma: refused', 'bypass: timeout'],
      notes: ['n1']
    })
    const csv = sessionsToCsv([s])
    expect(csv.startsWith('﻿')).toBe(true)
    const lines = csv.slice(1).split('\r\n')
    expect(lines[0]).toBe(CSV_HEADER.map((h) => csvCell(h)).join(','))
    expect(lines[1]).toBe(
      '"Game, ""Deluxe""",RobloxPlayerBeta.exe,2026-10-13T18:00:00.000Z,2026-10-13T19:01:00.000Z,3660,Roblox,yes,light,no,no,restore had problems,game exited,gamma: refused | bypass: timeout,n1,no,,,,,,,'
    )
    expect(lines[2]).toBe('')
  })

  it('an empty history is just the header', () => {
    expect(sessionsToCsv([]).slice(1).split('\r\n')).toHaveLength(2)
  })
})
