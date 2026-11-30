import { describe, expect, it } from 'vitest'
import {
  attribute,
  buildLeaderboard,
  isOwnProcess,
  leaderboardMarkdown,
  LEADERBOARD_MAX_ROWS,
  LEADERBOARD_SESSIONS,
  rowSentence,
  typicalWindow,
  type CulpritRow,
  type CulpritSession,
  type Leaderboard
} from '../src/shared/culprits'
import type { LagCauseKind, LagIncident } from '../src/shared/lag'
import { i18nFor } from '../src/shared/i18n'

const EN = i18nFor('en').t
const PCT = i18nFor('en').fmt.percent

function incident(over: {
  id?: string
  at?: string
  cause?: LagCauseKind
  suspect?: { name: string; what: 'cpu' | 'disk' } | null
  verdict?: LagIncident['verdict']
  causes?: LagIncident['causes']
}): LagIncident {
  const cause = over.cause ?? 'cpu-process'
  const suspect = over.suspect === undefined ? { name: 'TiWorker', what: 'cpu' as const } : over.suspect
  const series = Array.from({ length: 3 }, () => 1)
  return {
    id: over.id ?? 'i',
    at: over.at ?? '2026-03-01T21:00:00.000Z',
    kind: 'frametime',
    value: 80,
    normal: 16,
    seconds: 1,
    verdict: over.verdict ?? 'dominant',
    headline: 'x',
    details: [],
    causes: over.causes ?? [{ kind: cause, score: 0.8, text: 't' }],
    suspects: suspect ? [{ name: suspect.name, what: suspect.what, share: 40 }] : [],
    suggestion: null,
    timeline: { startOffset: -1, frametimeMs: series, fps: series, pingMs: series, cpu: series, gpu: series, disk: series }
  }
}

function row(b: Leaderboard, i = 0): CulpritRow {
  const r = b.rows[i]
  if (!r) throw new Error('no row')
  return r
}

let n = 0
function session(game: string, incs: LagIncident[], day = 1): CulpritSession {
  n += 1
  return { id: `s${n}`, gameName: game, startedAt: `2026-03-${String(day).padStart(2, '0')}T20:00:00.000Z`, incidents: incs }
}

const hourFromIso = (iso: string): number => Number(iso.slice(11, 13))

/** Five sessions with lag events so the board is on. */
function five(make: (i: number) => LagIncident[], game = 'Game A'): CulpritSession[] {
  return Array.from({ length: 5 }, (_, i) => session(game, make(i), i + 1))
}

describe('leaderboard availability', () => {
  it('needs lag events in at least 5 sessions', () => {
    const four = Array.from({ length: 4 }, (_, i) => session('A', [incident({})], i + 1))
    const b = buildLeaderboard(EN, four, hourFromIso)
    expect(b.enough).toBe(false)
    expect(b.rows).toEqual([])
    expect(b.sessionsWithIncidents).toBe(4)
  })

  it('sessions without incidents do not count toward the 5', () => {
    const list = [
      ...Array.from({ length: 4 }, (_, i) => session('A', [incident({})], i + 1)),
      session('A', [], 10),
      { id: 'noinc', gameName: 'A', startedAt: '2026-03-11T20:00:00.000Z' }
    ]
    const b = buildLeaderboard(EN, list, hourFromIso)
    expect(b.enough).toBe(false)
    expect(b.sessions).toBe(6)
    expect(b.sessionsWithIncidents).toBe(4)
  })

  it('turns on at exactly 5 and the shares use all events as the denominator', () => {
    const list = five((i) => (i < 4 ? [incident({ id: `a${i}` })] : [incident({ id: 'x', verdict: 'nothing-obvious', causes: [], suspect: null })]))
    const b = buildLeaderboard(EN, list, hourFromIso)
    expect(b.enough).toBe(true)
    expect(b.incidents).toBe(5)
    expect(b.unexplained).toBe(1)
    expect(b.rows).toHaveLength(1)
    expect(row(b).count).toBe(4)
    expect(row(b).share).toBeCloseTo(0.8)
    expect(row(b).sessions).toBe(4)
  })

  it('only the newest 30 sessions are counted', () => {
    const list = Array.from({ length: 40 }, (_, i) => session('A', [incident({})], (i % 28) + 1)).map((s, i) => ({ ...s, startedAt: new Date(Date.UTC(2026, 0, 1) + i * 86_400_000).toISOString() }))
    const b = buildLeaderboard(EN, list, hourFromIso)
    expect(b.sessions).toBe(LEADERBOARD_SESSIONS)
    expect(b.incidents).toBe(LEADERBOARD_SESSIONS)
  })
})

describe('ranking and ties', () => {
  it('orders by count, then sessions, then name, and caps the rows', () => {
    const names = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf']
    const list = five((i) => names.map((nm, k) => incident({ id: `${i}${k}`, suspect: { name: nm, what: 'cpu' } })))
    const b = buildLeaderboard(EN, list, hourFromIso)
    expect(b.rows).toHaveLength(LEADERBOARD_MAX_ROWS)
    // All tied on count and sessions: alphabetical by key.
    expect(b.rows.map((r) => r.label)).toEqual(['Alpha.exe', 'Bravo.exe', 'Charlie.exe', 'Delta.exe', 'Echo.exe'])
  })

  it('more events beat more sessions; equal events fall back to more sessions', () => {
    const list = [
      session('A', [incident({ suspect: { name: 'Big', what: 'cpu' } }), incident({ suspect: { name: 'Big', what: 'cpu' } })], 1),
      session('A', [incident({ suspect: { name: 'Spread', what: 'cpu' } })], 2),
      session('A', [incident({ suspect: { name: 'Spread', what: 'cpu' } })], 3),
      session('A', [incident({ suspect: { name: 'Zed', what: 'cpu' } })], 4),
      session('A', [incident({ suspect: { name: 'Zed', what: 'cpu' } })], 5)
    ]
    const b = buildLeaderboard(EN, list, hourFromIso)
    // Big has 2 events in 1 session, Spread 2 in 2, Zed 2 in 2: Big loses the session tiebreak.
    expect(b.rows.map((r) => r.label)).toEqual(['Spread.exe', 'Zed.exe', 'Big.exe'])
  })

  it('groups case and .exe spellings of one program', () => {
    const list = five((i) => [incident({ suspect: { name: i % 2 ? 'OneDrive.exe' : 'onedrive', what: 'cpu' } })])
    const b = buildLeaderboard(EN, list, hourFromIso)
    expect(b.rows).toHaveLength(1)
    expect(row(b).count).toBe(5)
  })

  it('a disk cause with a named disk suspect is attributed to that program; without one, to the disk', () => {
    expect(attribute(incident({ cause: 'disk', suspect: { name: 'Steam', what: 'disk' } }))).toMatchObject({ key: 'program:steam' })
    expect(attribute(incident({ cause: 'disk', suspect: null }))).toMatchObject({ key: 'cause:disk', name: null })
    // A cpu suspect does not stand in for a disk cause.
    expect(attribute(incident({ cause: 'disk', suspect: { name: 'Steam', what: 'cpu' } }))).toMatchObject({ key: 'cause:disk' })
  })

  it('uses the highest-scored cause even when it is not first in the list', () => {
    const inc = incident({
      causes: [
        { kind: 'memory', score: 0.3, text: 'm' },
        { kind: 'gpu-bound', score: 0.7, text: 'g' }
      ]
    })
    expect(attribute(inc)).toMatchObject({ key: 'cause:gpu-bound' })
  })
})

describe('own processes', () => {
  it('leaves out programs this app starts and counts them as unexplained', () => {
    for (const nm of ['winws', 'Game Control Center.exe', 'powershell', 'typeperf', 'PresentMon-2.0']) expect(isOwnProcess(nm)).toBe(true)
    expect(isOwnProcess('chrome')).toBe(false)
    const list = five((i) => [incident({ suspect: { name: i < 2 ? 'winws' : 'chrome', what: 'cpu' } })])
    const b = buildLeaderboard(EN, list, hourFromIso)
    expect(b.unexplained).toBe(2)
    expect(b.rows).toHaveLength(1)
    expect(row(b).label).toBe('chrome.exe')
  })
})

describe('time of day', () => {
  it('names the two-hour window holding most events', () => {
    expect(typicalWindow([20, 20, 21, 21, 21, 3])).toEqual({ from: '20:00', to: '22:00' })
  })
  it('wraps past midnight', () => {
    expect(typicalWindow([23, 23, 0, 0, 0])).toEqual({ from: '23:00', to: '01:00' })
  })
  it('says nothing for fewer than 3 events or a spread-out pattern', () => {
    expect(typicalWindow([20, 21])).toBeNull()
    expect(typicalWindow([1, 5, 9, 13, 17, 21])).toBeNull()
  })
  it('ties pick the earliest window', () => {
    // 10:00-12:00 and 14:00-16:00 each hold 2 of 4 (50%): below the 60% bar, so nothing is claimed.
    expect(typicalWindow([10, 11, 14, 15])).toBeNull()
    expect(typicalWindow([10, 11, 11, 11, 14, 15])).toEqual({ from: '10:00', to: '12:00' })
  })
  it('flows into the row', () => {
    const list = five((i) => [incident({ at: `2026-03-0${i + 1}T2${i % 2}:15:00.000Z` })])
    const b = buildLeaderboard(EN, list, hourFromIso)
    expect(row(b).typicalTime).toEqual({ from: '20:00', to: '22:00' })
  })
})

describe('games', () => {
  it('lists the two games with most events, ties alphabetical', () => {
    const list = [
      session('Zeta', [incident({}), incident({})], 1),
      session('Alpha', [incident({}), incident({})], 2),
      session('Mid', [incident({})], 3),
      session('Mid', [incident({})], 4),
      session('Mid', [incident({})], 5)
    ]
    const b = buildLeaderboard(EN, list, hourFromIso)
    expect(row(b).games).toEqual([
      { name: 'Mid', count: 3 },
      { name: 'Alpha', count: 2 }
    ])
  })
})

describe('suggestions link only to existing places', () => {
  it('Windows Update gets text advice and no link', () => {
    const b = buildLeaderboard(EN, five(() => [incident({})]), hourFromIso)
    expect(row(b).suggestion).toMatch(/Windows Update/)
    expect(row(b).action).toBeNull()
  })
  it('a sync client points at Game boost and says the person chooses', () => {
    const b = buildLeaderboard(EN, five(() => [incident({ suspect: { name: 'OneDrive', what: 'cpu' } })]), hourFromIso)
    expect(row(b).action).toEqual({ page: 'boost', label: 'Open Game boost' })
    expect(row(b).suggestion).toMatch(/you choose/)
  })
  it('every action page is one of the three existing pages', () => {
    const causes: LagCauseKind[] = ['disk', 'cpu-bound', 'gpu-bound', 'memory', 'network', 'throttle']
    for (const c of causes) {
      const b = buildLeaderboard(EN, five(() => [incident({ cause: c, suspect: null })]), hourFromIso)
      const a = row(b).action
      if (a) expect(['boost', 'tools', 'network']).toContain(a.page)
      expect(row(b).suggestion.length).toBeGreaterThan(10)
    }
  })
})

describe('wording and masking', () => {
  it('counts and says "ranked first", never "caused"', () => {
    const b = buildLeaderboard(EN, five(() => [incident({})]), hourFromIso)
    const s = rowSentence(EN, PCT, row(b), b.incidents)
    expect(s).toBe('TiWorker.exe ranked first in 5 of 5 lag events (100%), in 5 sessions, mostly between 20:00 and 22:00')
    const md = leaderboardMarkdown(EN, PCT, b, '1.2.3')
    expect(md).toMatch(/coincided with the lag, not proof/)
    expect(md).not.toMatch(/\bcaused by\b|\bis the cause\b|\bbecause\b/i)
  })

  it('masks odd program names, paths and URLs in the Markdown', () => {
    const list = five((i) => [incident({ suspect: { name: 'C:\\Users\\fadi\\AppData\\evil;rm.exe', what: 'cpu' }, id: `m${i}` })]).map((s, i) => ({ ...s, gameName: i === 0 ? 'Game at C:\\Users\\fadi\\Games https://x.example/a' : 'G' }))
    const md = leaderboardMarkdown(EN, PCT, buildLeaderboard(EN, list, hourFromIso), null)
    expect(md).not.toMatch(/fadi/)
    expect(md).not.toMatch(/C:\\/)
    expect(md).not.toMatch(/https?:\/\//)
    expect(md).toMatch(/A program \(name hidden\)/)
  })

  it('never puts a path-like program name into a row (label, suggestion), not only into the file', () => {
    const b = buildLeaderboard(EN, five(() => [incident({ suspect: { name: 'C:\\Users\\fadi\\evil;x.exe', what: 'cpu' } })]), hourFromIso)
    const r = row(b)
    expect(JSON.stringify(r)).not.toMatch(/fadi|evil|C:/)
    expect(r.label).toBe('A program (name hidden)')
  })

  it('says not enough data yet when it is off', () => {
    const md = leaderboardMarkdown(EN, PCT, buildLeaderboard(EN, [session('A', [incident({})])], hourFromIso), null)
    expect(md).toMatch(/Not enough data yet/)
    expect(md).not.toMatch(/^1\. /m)
  })

  it('does not change the sessions it reads', () => {
    const list = five(() => [incident({})])
    const before = JSON.stringify(list)
    buildLeaderboard(EN, list, hourFromIso)
    expect(JSON.stringify(list)).toBe(before)
  })
})
