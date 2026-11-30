/* eslint-disable @typescript-eslint/no-non-null-assertion -- test file: values are known to exist */
/** "What changed?": the statistics, the change points and the words. */
import { describe, expect, it } from 'vitest'
import { emptyApplied, sessionSchema, type SessionContext, type SessionRecord } from '../src/shared/sessions'
import {
  analyseGame,
  confidenceLabel,
  factsFromApplied,
  factsFromSessions,
  median,
  MIN_PER_SIDE,
  MIN_SESSION_MS,
  rankSumPValue,
  type ChangeFact
} from '../src/shared/regression'
import { autotuneFacts, blackBoxFacts, journalFacts } from '../src/shared/regression-facts'
import { buildRegression } from '../src/main/sessions/regression'
import { readSessionContext } from '../src/main/sessions/context'
import { defaultTuneGame, emptyUnit, type AutotuneFile } from '../src/shared/autotune'
import type { PcbbEvent } from '../src/shared/pcbb/types'
import { i18nFor } from '../src/shared/i18n'

const en = i18nFor('en')

const MIN = 60_000
const DAY = 24 * 60 * MIN
const T0 = Date.parse('2026-03-01T18:00:00.000Z')

interface Opts {
  day: number
  fps?: number | null
  low1?: number | null
  minutes?: number
  spikes?: number
  frames?: number
  incidents?: number
  throttle?: number | null
  context?: SessionContext
  boost?: boolean
  gameId?: string
  noSummary?: boolean
  clockWarning?: boolean
  bottleneck?: 'gpu-bound' | 'cpu-wide'
}

let seq = 0
function sess(o: Opts): SessionRecord {
  const minutes = o.minutes ?? 60
  const start = T0 + o.day * DAY
  const incidents = Array.from({ length: o.incidents ?? 0 }, (_, i) => ({
    id: `i-${seq}-${i}`,
    at: new Date(start + i * MIN).toISOString(),
    kind: 'hitch',
    value: 80,
    normal: 16,
    seconds: 1,
    verdict: 'unclear',
    headline: 'x',
    details: [],
    causes: []
  }))
  const summary = o.noSummary
    ? null
    : {
        frames: o.frames ?? 200000,
        avgFps: o.fps === undefined ? 100 : o.fps,
        low1Fps: o.low1 === undefined ? 60 : o.low1,
        low01Fps: null,
        spikes: o.spikes ?? 10,
        maxFrametimeMs: 50,
        avgCpuLoad: null,
        avgGpuLoad: null,
        ...(o.bottleneck
          ? { bottleneck: { v: 1, kind: o.bottleneck, confidence: 0.8, level: 'high', activeSec: 600, totalSec: 700, evidence: {}, secondary: null, inferred: false, missing: [] } }
          : {}),
        ...(o.throttle !== undefined && o.throttle !== null
          ? { throttle: { v: 1, playSec: 600, throttledSec: 0, share: o.throttle, bySec: {}, unreadSec: 0, dominant: null, worst: null } }
          : {})
      }
  return {
    id: `s-${seq++}`,
    gameId: o.gameId ?? 'cs2',
    gameName: 'Counter-Strike 2',
    exe: 'cs2.exe',
    startedAt: new Date(start).toISOString(),
    endedAt: new Date(start + minutes * MIN).toISOString(),
    durationMs: minutes * MIN,
    applied: { ...emptyApplied(), boost: o.boost ?? false },
    restore: 'clean',
    endReason: 'game-exited',
    problems: [],
    notes: [],
    clockWarning: o.clockWarning ?? false,
    summary: summary as unknown as SessionRecord['summary'],
    ...(incidents.length > 0 ? { incidents: incidents as unknown as SessionRecord['incidents'] } : {}),
    ...(o.context ? { context: o.context } : {})
  }
}

const inputOf = (sessions: SessionRecord[], facts: ChangeFact[] = [], extra: Partial<Parameters<typeof analyseGame>[0]> = {}): Parameters<typeof analyseGame>[0] => ({
  gameId: 'cs2',
  sessions,
  facts,
  lagIncidentsTotal: 0,
  lagIncidentsMax: 1000,
  ...extra
})

/** Sessions on days 0..n-1 with fps drawn from `values` (cycled) and a driver context. */
function series(from: number, values: number[], ctx: SessionContext, extra: Partial<Opts> = {}): SessionRecord[] {
  return values.map((fps, i) => sess({ day: from + i, fps, low1: Math.round(fps * 0.6), context: ctx, ...extra }))
}

describe('statistics', () => {
  it('takes the median of odd and even counts and nothing for empty', () => {
    expect(median([5, 1, 3])).toBe(3)
    expect(median([1, 2, 3, 4])).toBe(2.5)
    expect(median([])).toBeNull()
  })

  it('gives the exact rank-sum p-value for completely separated groups', () => {
    // 3 v 3 fully separated: 2 of C(6,3)=20 arrangements are as extreme.
    expect(rankSumPValue([1, 2, 3], [4, 5, 6])).toBeCloseTo(0.1, 10)
    expect(rankSumPValue([4, 5, 6], [1, 2, 3])).toBeCloseTo(0.1, 10)
    // 5 v 5 fully separated: 2 / 252.
    expect(rankSumPValue([1, 2, 3, 4, 5], [6, 7, 8, 9, 10])).toBeCloseTo(2 / 252, 10)
  })

  it('gives a large p-value for interleaved groups and 1 for identical ones', () => {
    expect(rankSumPValue([1, 3, 5, 7], [2, 4, 6, 8])!).toBeGreaterThan(0.6)
    expect(rankSumPValue([5, 5, 5], [5, 5, 5])).toBe(1)
  })

  it('refuses an empty side', () => {
    expect(rankSumPValue([], [1, 2])).toBeNull()
  })

  it('is not moved by one wild value (outlier robust)', () => {
    const calm = rankSumPValue([100, 101, 99, 100, 102], [100, 99, 101, 100, 98])!
    const wild = rankSumPValue([100, 101, 99, 100, 5000], [100, 99, 101, 100, 98])!
    expect(calm).toBeGreaterThan(0.3)
    expect(wild).toBeGreaterThan(0.4)
    expect(median([100, 101, 99, 100, 5000])).toBe(100)
  })

  it('controls false alarms: samples from one distribution rarely look different', () => {
    // A fixed pseudo-random stream so the test is exact.
    let x = 12345
    const rnd = (): number => {
      x = (x * 1103515245 + 12345) & 0x7fffffff
      return x / 0x7fffffff
    }
    let hits = 0
    const trials = 200
    for (let t = 0; t < trials; t++) {
      const a = Array.from({ length: 6 }, () => 100 + rnd() * 20)
      const b = Array.from({ length: 6 }, () => 100 + rnd() * 20)
      if ((rankSumPValue(a, b) as number) <= 0.05) hits++
    }
    // Nominal 5%; the exact test is conservative, so well under 10%.
    expect(hits / trials).toBeLessThan(0.1)
  })

  it('finds a real shift: separated distributions give a tiny p', () => {
    const a = [100, 104, 98, 101, 103, 99, 102]
    const b = [80, 83, 78, 82, 79, 81, 84]
    expect(rankSumPValue(a, b)!).toBeLessThan(0.001)
  })
})

describe('change points from sessions', () => {
  it('sees a driver change between two sessions and ignores the first value', () => {
    const list = [
      sess({ day: 0, context: { gpuDriver: '1.0' } }),
      sess({ day: 1, context: { gpuDriver: '1.0' } }),
      sess({ day: 2, context: { gpuDriver: '2.0' } })
    ]
    const facts = factsFromSessions(list, en.t)
    expect(facts).toHaveLength(1)
    expect(facts[0]).toMatchObject({ kind: 'driver', source: 'sessions' })
    expect(facts[0]!.text).toContain('1.0')
    expect(facts[0]!.text).toContain('2.0')
    expect(facts[0]!.at).toBe(list[2]!.startedAt)
  })

  it('does not call a missing value a change', () => {
    const list = [sess({ day: 0, context: { gpuDriver: '1.0' } }), sess({ day: 1, context: { osBuild: '10.0.1' } }), sess({ day: 2, context: { gpuDriver: '1.0' } })]
    expect(factsFromSessions(list, en.t)).toHaveLength(0)
  })

  it('sees Windows build, power plan, refresh rate and the game file', () => {
    const a: SessionContext = { osBuild: '10.0.26100', powerPlan: 'Balanced', refreshHz: 60, exeSize: 100, exeModified: '2026-01-01T00:00:00.000Z' }
    const b: SessionContext = { osBuild: '10.0.26200', powerPlan: 'High performance', refreshHz: 144, exeSize: 120, exeModified: '2026-02-01T00:00:00.000Z' }
    const kinds = factsFromSessions([sess({ day: 0, context: a }), sess({ day: 1, context: b })], en.t).map((f) => f.kind)
    expect(kinds.sort()).toEqual(['game-file', 'power-plan', 'refresh', 'windows'])
  })

  it('counts a boost switch only when it stayed that way on both sides', () => {
    const steady = [
      ...[0, 1, 2].map((d) => sess({ day: d, boost: false })),
      ...[3, 4, 5].map((d) => sess({ day: d, boost: true }))
    ]
    const f = factsFromApplied(steady, en.t)
    expect(f).toHaveLength(1)
    expect(f[0]).toMatchObject({ kind: 'boost' })
    expect(f[0]!.text).toContain('on')
    const flapping = [0, 1, 2, 3, 4, 5].map((d) => sess({ day: d, boost: d % 2 === 0 }))
    expect(factsFromApplied(flapping, en.t)).toHaveLength(0)
  })
})

describe('the analysis', () => {
  const ctxA: SessionContext = { gpuDriver: '31.0.15.4601' }
  const ctxB: SessionContext = { gpuDriver: '32.0.15.6094' }

  it('says "not enough sessions yet" for a short history and does not guess', () => {
    const r = analyseGame(inputOf(series(0, [100, 101, 99, 100], ctxA)))
    expect(r.points).toHaveLength(0)
    expect(r.empty).toContain('Not enough sessions yet')
  })

  it('says it when a change has too few sessions on one side', () => {
    const list = [...series(0, [100, 101, 99, 100, 102, 100], ctxA), ...series(6, [70, 71], ctxB)]
    const r = analyseGame(inputOf(list))
    expect(r.points).toHaveLength(1)
    const p = r.points[0]!
    expect(p.overall).toBe('not-enough')
    expect(p.label).toBe(confidenceLabel('not-enough', en.t))
    expect(p.sentence).toContain('Not enough sessions yet')
    expect(p.metrics.every((m) => m.delta === null && m.p === null)).toBe(true)
    expect(p.after.sessions).toBe(2)
  })

  it('finds a real drop after a driver change and reports sizes and medians', () => {
    const before = [100, 104, 98, 101, 103, 99, 102]
    const after = [80, 83, 78, 82, 79, 81, 84]
    const r = analyseGame(inputOf([...series(0, before, ctxA), ...series(7, after, ctxB)]))
    expect(r.points).toHaveLength(1)
    const p = r.points[0]!
    expect(p.facts[0]).toMatchObject({ kind: 'driver' })
    expect(p.before.sessions).toBe(7)
    expect(p.after.sessions).toBe(7)
    expect(p.overall).toBe('worse')
    const fps = p.metrics.find((m) => m.id === 'avgFps')!
    expect(fps.beforeMedian).toBe(101)
    expect(fps.afterMedian).toBe(81)
    expect(fps.direction).toBe('worse')
    expect(['likely', 'strong']).toContain(fps.confidence)
    expect(p.sentence).toContain('coincides with')
    expect(p.sentence).toContain('before')
  })

  it('calls an improvement an improvement', () => {
    const r = analyseGame(inputOf([...series(0, [80, 83, 78, 82, 79, 81, 84], ctxA), ...series(7, [100, 104, 98, 101, 103, 99, 102], ctxB)]))
    expect(r.points[0]!.overall).toBe('better')
  })

  it('calls ordinary variation noise, even when a change happened', () => {
    const r = analyseGame(inputOf([...series(0, [100, 96, 104, 99, 101, 97], ctxA), ...series(6, [99, 103, 97, 101, 100, 98], ctxB)]))
    const p = r.points[0]!
    expect(p.overall).toBe('no-clear-change')
    expect(p.sentence).toContain('about the same')
  })

  it('does not let one outlier session fake a regression', () => {
    const after = [100, 99, 101, 100, 5, 102] // one broken session
    const r = analyseGame(inputOf([...series(0, [100, 101, 99, 100, 102, 100], ctxA), ...series(6, after, ctxB)]))
    const fps = r.points[0]!.metrics.find((m) => m.id === 'avgFps')!
    expect(fps.afterMedian).toBe(100)
    expect(['noise']).toContain(fps.confidence)
  })

  it('leaves out sessions under 5 minutes, clock warnings and sessions without frame data', () => {
    const real = [...series(0, [100, 101, 99, 100, 102, 100], ctxA), ...series(6, [80, 82, 79, 81, 80, 83], ctxB)]
    const junk = [
      sess({ day: 3.1, minutes: 4, fps: 10, context: ctxA }),
      sess({ day: 3.2, minutes: 120, fps: 10, context: ctxA, clockWarning: true }),
      sess({ day: 3.3, minutes: 60, noSummary: true, context: ctxA }),
      sess({ day: 3.4, minutes: MIN_SESSION_MS / MIN, fps: 100, context: ctxA })
    ]
    const r = analyseGame(inputOf([...real, ...junk]))
    expect(r.tooShort).toBe(1)
    expect(r.clockWarnings).toBe(1)
    expect(r.noFrameData).toBe(1)
    expect(r.usable).toBe(13)
    const p = r.points[0]!
    expect(p.before.sessions).toBe(7)
    expect(p.metrics.find((m) => m.id === 'avgFps')!.beforeMedian).toBe(100)
  })

  it('ignores other games', () => {
    const other = series(0, [10, 10, 10, 10, 10, 10, 10, 10], ctxB, { gameId: 'other' })
    const r = analyseGame(inputOf([...other, ...series(0, [100, 100, 100], ctxA)]))
    expect(r.sessionsTotal).toBe(3)
  })

  it('stops each side at the next change so two changes are not blamed on each other', () => {
    const ctxC: SessionContext = { gpuDriver: '33.0.0.1' }
    const list = [...series(0, [100, 101, 99, 100], ctxA), ...series(4, [80, 81, 79, 80], ctxB), ...series(8, [60, 61, 59, 60], ctxC)]
    const r = analyseGame(inputOf(list))
    expect(r.points).toHaveLength(2)
    // newest first
    const newest = r.points[0]!
    expect(newest.before.sessions).toBe(4)
    expect(newest.metrics.find((m) => m.id === 'avgFps')!.beforeMedian).toBe(80)
    expect(newest.before.limitedByChange).toBe(true)
    const older = r.points[1]!
    expect(older.after.limitedByChange).toBe(true)
    expect(older.metrics.find((m) => m.id === 'avgFps')!.afterMedian).toBe(80)
  })

  it('merges the same change found by the sessions and by the Black Box', () => {
    const list = [...series(0, [100, 101, 99, 100, 102], ctxA), ...series(5, [80, 82, 79, 81, 80], ctxB)]
    const bb: ChangeFact = { at: new Date(T0 + 4.5 * DAY).toISOString(), kind: 'driver', text: 'Graphics driver went from a to b', source: 'black-box' }
    const r = analyseGame(inputOf(list, [bb]))
    expect(r.points).toHaveLength(1)
    expect(r.points[0]!.facts).toHaveLength(1)
  })

  it('uses a Black Box change for history that has no recorded context', () => {
    const list = [...series(0, [100, 101, 99, 100, 102], {}), ...series(5, [80, 82, 79, 81, 80], {})].map((s) => {
      const { context: _c, ...rest } = s
      void _c
      return rest as SessionRecord
    })
    const bb: ChangeFact = { at: new Date(T0 + 4.5 * DAY).toISOString(), kind: 'windows', text: 'Windows build went from a to b', source: 'black-box' }
    const r = analyseGame(inputOf(list, [bb]))
    expect(r.points).toHaveLength(1)
    expect(r.points[0]!.facts[0]).toMatchObject({ kind: 'windows', source: 'black-box' })
    expect(r.points[0]!.overall).toBe('worse')
  })

  it('says two changes at the same moment cannot be told apart', () => {
    const ctx2: SessionContext = { gpuDriver: '2', osBuild: 'B' }
    const list = [...series(0, [100, 101, 99, 100, 102], { gpuDriver: '1', osBuild: 'A' }), ...series(5, [80, 82, 79, 81, 80], ctx2)]
    const r = analyseGame(inputOf(list))
    expect(r.points).toHaveLength(1)
    expect(r.points[0]!.facts.map((f) => f.kind).sort()).toEqual(['driver', 'windows'])
    expect(r.points[0]!.sameMoment).toBe(true)
  })

  it('reports spikes per hour, throttle share and what limited the game', () => {
    const mk = (from: number, n: number, ctx: SessionContext, spikes: number, throttle: number, bn: 'gpu-bound' | 'cpu-wide'): SessionRecord[] =>
      Array.from({ length: n }, (_, i) => sess({ day: from + i, spikes: spikes + (i % 2), throttle: throttle + i * 0.001, bottleneck: bn, context: ctx }))
    const list = [...mk(0, 6, ctxA, 10, 0.02, 'gpu-bound'), ...mk(6, 6, ctxB, 90, 0.4, 'cpu-wide')]
    const p = analyseGame(inputOf(list)).points[0]!
    const spikes = p.metrics.find((m) => m.id === 'spikesPerHour')!
    expect(spikes.afterMedian!).toBeGreaterThan(spikes.beforeMedian! * 5)
    expect(spikes.direction).toBe('worse')
    const th = p.metrics.find((m) => m.id === 'throttleShare')!
    expect(th.direction).toBe('worse')
    expect(p.limit.before).toContain('GPU-bound')
    expect(p.limit.before).toContain('6 of 6')
    expect(p.limit.after).toContain('CPU-bound')
  })

  it('does not compare lag when the history has hit its keeping limit', () => {
    const list = [...series(0, [100, 101, 99, 100, 102, 100], ctxA, { incidents: 0 }), ...series(6, [100, 101, 99, 100, 102, 100], ctxB, { incidents: 5 })]
    const counted = analyseGame(inputOf(list)).points[0]!.metrics.find((m) => m.id === 'lagPerHour')!
    expect(counted.confidence).not.toBe('not-enough')
    const trimmed = analyseGame(inputOf(list, [], { lagIncidentsTotal: 1000, lagIncidentsMax: 1000 }))
    expect(trimmed.lagCounted).toBe(false)
    expect(trimmed.points[0]!.metrics.find((m) => m.id === 'lagPerHour')!.confidence).toBe('not-enough')
  })

  it('raises the bar when several measures are tested: one lucky measure is only a weak hint', () => {
    // 4 v 4 separated has p = 2/70 = 0.029: below 0.05 alone, above the shared-out bar.
    const before = [100, 101, 102, 103]
    const after = [90, 91, 92, 93]
    const list = [...series(0, before, ctxA), ...series(4, after, ctxB)]
    const m = analyseGame(inputOf(list)).points[0]!.metrics
    const fps = m.find((x) => x.id === 'avgFps')!
    expect(fps.p!).toBeCloseTo(2 / 70, 10)
    expect(fps.confidence).toBe('weak')
  })

  it('never uses causal wording', () => {
    const lists = [
      [...series(0, [100, 104, 98, 101, 103, 99, 102], ctxA), ...series(7, [80, 83, 78, 82, 79, 81, 84], ctxB)],
      [...series(0, [80, 83, 78, 82, 79, 81, 84], ctxA), ...series(7, [100, 104, 98, 101, 103, 99, 102], ctxB)],
      [...series(0, [100, 96, 104, 99, 101, 97], ctxA), ...series(6, [99, 103, 97, 101, 100, 98], ctxB)],
      [...series(0, [100, 101, 99, 100, 102, 100], ctxA), ...series(6, [70, 71], ctxB)]
    ]
    for (const l of lists) {
      const r = analyseGame(inputOf(l))
      for (const p of r.points) {
        const words = `${p.sentence} ${p.label}`.toLowerCase()
        expect(words).not.toMatch(/caused|because of|due to|culprit|fault|blame/)
      }
    }
    const worse = analyseGame(inputOf(lists[0]!)).points[0]!
    expect(worse.sentence).toMatch(/coincides with/)
    expect(worse.sentence).toMatch(/not proof of cause/)
  })

  it('says what is missing when nothing changed', () => {
    const r = analyseGame(inputOf(series(0, [100, 100, 100, 100, 100, 100], ctxA)))
    expect(r.points).toHaveLength(0)
    expect(r.empty).toContain('No change was found')
  })

  it('says there are no sessions at all', () => {
    expect(analyseGame(inputOf([])).empty).toContain('No sessions')
  })

  it('needs at least MIN_PER_SIDE', () => {
    expect(MIN_PER_SIDE).toBe(3)
  })
})

describe('facts from the other stores', () => {
  const event = (changes: unknown): PcbbEvent => ({ v: 1, id: 'e1', t: '2026-03-05T10:00:00.000Z', src: 'gcc', kind: 'system.update', data: { changes } })

  it('reads driver and Windows changes from Black Box system.update lines and skips the app version', () => {
    const f = blackBoxFacts([
      event([
        { field: 'gpuDriver', from: '1', to: '2' },
        { field: 'osBuild', from: 'A', to: 'B' },
        { field: 'appVersion', from: '0.1', to: '0.2' }
      ]),
      { ...event([]), kind: 'note' }
    ])
    expect(f.map((x) => x.kind).sort()).toEqual(['driver', 'windows'])
    expect(f[0]!.at).toBe('2026-03-05T10:00:00.000Z')
    expect(f[0]!.text).toContain('noticed when the app started')
  })

  it('reads Advanced boost and refresh-rate entries that were meant to stay, for this game only', () => {
    const e = (over: Record<string, unknown>) => ({
      id: 'j', at: '2026-03-02T00:00:00.000Z', source: 'boost2', what: 'Turned off fullscreen optimizations', target: 't', before: 'a', after: 'b', reversible: 'yes', persistent: true, status: 'persistent', ...over
    })
    const rows = [e({}), e({ id: 'k', source: 'display', what: 'Set 144 Hz' }), e({ id: 'l', gameName: 'Other' }), e({ id: 'm', status: 'restored', persistent: false }), e({ id: 'n', source: 'dns' })]
    const f = journalFacts(rows as never, 'Counter-Strike 2')
    expect(f.map((x) => x.kind).sort()).toEqual(['advanced', 'refresh'])
  })

  it('reads a tweak Auto-tune decided to keep', () => {
    const g = defaultTuneGame('cs2')
    g.units['power.minProcessor'] = { ...emptyUnit(), status: 'kept', decidedAt: '2026-03-03T12:00:00.000Z' }
    g.units['game.ecoQosOff'] = { ...emptyUnit(), status: 'dropped', decidedAt: '2026-03-03T12:00:00.000Z' }
    const file: AutotuneFile = { version: 1, paused: false, games: { cs2: g } }
    const f = autotuneFacts(file, 'cs2')
    expect(f).toHaveLength(1)
    expect(f[0]).toMatchObject({ kind: 'autotune', at: '2026-03-03T12:00:00.000Z' })
    expect(autotuneFacts(file, 'nope')).toHaveLength(0)
  })

  it('buildRegression joins every store', () => {
    const ctx: SessionContext = {}
    const list = [...series(0, [100, 101, 99, 100, 102], ctx), ...series(5, [80, 82, 79, 81, 80], ctx)]
    const r = buildRegression(
      {
        sessions: () => [...list].reverse(),
        blackBoxEvents: () => [{ ...event([{ field: 'gpuDriver', from: '1', to: '2' }]), t: new Date(T0 + 4.5 * DAY).toISOString() }],
        journal: () => [],
        autotune: () => ({ version: 1, paused: false, games: {} })
      },
      'cs2'
    )
    expect(r.gameName).toBe('Counter-Strike 2')
    expect(r.points).toHaveLength(1)
    expect(r.points[0]!.overall).toBe('worse')
  })
})

describe('the start-of-game read', () => {
  const base = {
    osBuild: () => '10.0.26100',
    gpuDriver: () => '32.0.15.6094',
    refreshHz: () => 144,
    powerPlan: async () => 'Balanced',
    exePath: async () => 'C:\\Games\\cs2.exe',
    statFile: () => ({ size: 1234, mtimeMs: Date.parse('2026-02-01T00:00:00.000Z') })
  }

  it('records every fact that could be read and the result is a valid session record', async () => {
    const ctx = await readSessionContext(base, () => undefined)
    expect(ctx).toEqual({
      osBuild: '10.0.26100',
      gpuDriver: '32.0.15.6094',
      refreshHz: 144,
      powerPlan: 'Balanced',
      exeSize: 1234,
      exeModified: '2026-02-01T00:00:00.000Z'
    })
    const rec = { ...sess({ day: 0 }), context: ctx }
    expect(sessionSchema.safeParse(rec).success).toBe(true)
    // An older record (no context) still loads.
    expect(sessionSchema.safeParse(sess({ day: 1 })).success).toBe(true)
  })

  it('reports a failed read and leaves only that field out', async () => {
    const problems: string[] = []
    const ctx = await readSessionContext(
      {
        ...base,
        powerPlan: async () => {
          throw new Error('powercfg failed')
        }
      },
      (m) => problems.push(m)
    )
    expect(ctx.powerPlan).toBeUndefined()
    expect(ctx.refreshHz).toBe(144)
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('power plan')
    expect(problems[0]).toContain('powercfg failed')
  })

  it('does not invent a driver or a file when none is known', async () => {
    const ctx = await readSessionContext({ ...base, gpuDriver: () => null, exePath: async () => null }, () => undefined)
    expect(ctx.gpuDriver).toBeUndefined()
    expect(ctx.exeSize).toBeUndefined()
  })
})
