/**
 * "What changed?" - the regression finder. For ONE game it looks at the sessions before and after
 * each change point (graphics driver, Windows build, the game's own file, power plan, refresh rate,
 * game boost / bypass / overlay switched, an Advanced boost tweak, an Auto-tune decision) and says,
 * with sample sizes and a plain-English confidence, whether play looks different.
 *
 * Pure: no files, no clock, no Electron. The main process gathers the facts (sessions.json, the Black
 * Box, journal.json, autotune.json) and passes them in, so the maths is exact and testable.
 *
 * Honesty rules, all enforced here:
 *  - sessions under 5 minutes, sessions with a clock warning and sessions without frame data are left out;
 *  - fewer than 3 usable sessions on either side is "not enough sessions yet", never a guess;
 *  - the typical value is a MEDIAN and the test is rank based, so one wild session cannot move it;
 *  - when several measures are tested together the bar is raised (Bonferroni), so chance finds less;
 *  - each side stops at the neighbouring change point, so two changes are not blamed on each other;
 *  - the wording says "coincides with", never "caused by".
 */
import type { SessionRecord } from './sessions'
import { KIND_LABEL } from './bottleneck-advice'

// ---- tunables --------------------------------------------------------------------------------------

/** Sessions shorter than this say nothing about performance (loading screens, menus, a crash on start). */
export const MIN_SESSION_MS = 5 * 60_000
/** Fewer usable sessions than this on either side: "not enough sessions yet". */
export const MIN_PER_SIDE = 3
/** At least this many on both sides before the evidence can be called strong. */
export const FIRM_PER_SIDE = 5
/** The most sessions looked at on one side (the ones nearest the change). */
export const MAX_PER_SIDE = 12
/** Frames a summary needs before its spike count means something. */
export const MIN_FRAMES = 100
/** The most change points reported (the newest). */
export const MAX_POINTS = 8
/** The usual 5% bar for calling a difference real, before it is shared out between the measures tested together. */
export const PLAIN_ALPHA = 0.05

// ---- facts and change points -----------------------------------------------------------------------

export const CHANGE_KINDS = ['driver', 'windows', 'game-file', 'power-plan', 'refresh', 'boost', 'bypass', 'overlay', 'advanced', 'autotune'] as const
export type ChangeKind = (typeof CHANGE_KINDS)[number]

export const FACT_SOURCES = ['sessions', 'black-box', 'journal', 'autotune'] as const
export type FactSource = (typeof FACT_SOURCES)[number]

/** One thing that changed, at a moment, as some store recorded it. */
export interface ChangeFact {
  /** ISO time the change was seen (for a driver: the first start of the app, or the game, with it). */
  at: string
  kind: ChangeKind
  /** Plain English, one line. */
  text: string
  source: FactSource
}

export const KIND_TITLE: Readonly<Record<ChangeKind, string>> = {
  driver: 'Graphics driver',
  windows: 'Windows build',
  'game-file': 'Game file',
  'power-plan': 'Power plan',
  refresh: 'Refresh rate',
  boost: 'Game boost',
  bypass: 'Bypass',
  overlay: 'Overlay',
  advanced: 'Advanced boost',
  autotune: 'Auto-tune'
}

// ---- small maths (exported for the tests) ----------------------------------------------------------

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null
  const s = [...values].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 === 1 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2
}

/**
 * Exact two-sided Mann-Whitney (rank-sum) p-value. Ties get the average rank. The count of ways the
 * first group could have drawn its ranks is built with a small table, so there is no normal
 * approximation to be wrong at the tiny sample sizes this page deals with (3..12 per side).
 * Returns null when either side is empty.
 */
export function rankSumPValue(a: readonly number[], b: readonly number[]): number | null {
  const n1 = a.length
  const n2 = b.length
  if (n1 === 0 || n2 === 0) return null
  const pooled = [...a.map((v) => ({ v, g: 0 })), ...b.map((v) => ({ v, g: 1 }))].sort((x, y) => x.v - y.v)
  const n = pooled.length
  // Doubled mid-ranks are whole numbers.
  const rank2 = new Array<number>(n).fill(0)
  for (let i = 0; i < n; ) {
    let j = i
    while (j + 1 < n && (pooled[j + 1] as { v: number }).v === (pooled[i] as { v: number }).v) j++
    // ranks i+1 .. j+1 -> average (i + j + 2) / 2, doubled: i + j + 2
    for (let k = i; k <= j; k++) rank2[k] = i + j + 2
    i = j + 1
  }
  let observed = 0
  for (let i = 0; i < n; i++) if ((pooled[i] as { g: number }).g === 0) observed += rank2[i] as number
  // ways[c][s]: ways to choose c items with doubled-rank sum s.
  const total = rank2.reduce((x, y) => x + y, 0)
  const ways: number[][] = Array.from({ length: n1 + 1 }, () => new Array<number>(total + 1).fill(0))
  ;(ways[0] as number[])[0] = 1
  for (let i = 0; i < n; i++) {
    const r = rank2[i] as number
    for (let c = Math.min(n1, i + 1); c >= 1; c--) {
      const from = ways[c - 1] as number[]
      const to = ways[c] as number[]
      for (let s = total; s >= r; s--) {
        const w = from[s - r] as number
        if (w !== 0) to[s] = (to[s] as number) + w
      }
    }
  }
  const row = ways[n1] as number[]
  const mean = (n1 * (n + 1)) // doubled expected rank-sum
  const dev = Math.abs(observed - mean)
  let extreme = 0
  let all = 0
  for (let s = 0; s <= total; s++) {
    const w = row[s] as number
    if (w === 0) continue
    all += w
    if (Math.abs(s - mean) >= dev) extreme += w
  }
  return all === 0 ? null : Math.min(1, extreme / all)
}

// ---- measures --------------------------------------------------------------------------------------

export const METRIC_IDS = ['avgFps', 'low1Fps', 'spikesPerHour', 'lagPerHour', 'throttleShare'] as const
export type MetricId = (typeof METRIC_IDS)[number]

interface MetricDef {
  id: MetricId
  label: string
  unit: string
  higherIsBetter: boolean
  /** A difference smaller than this (in the metric's unit) is never worth mentioning. */
  minAbs: number
  /** ... nor one smaller than this share of the before value. */
  minRel: number
  /** Digits to show. */
  digits: number
}

export const METRICS: readonly MetricDef[] = [
  { id: 'avgFps', label: 'Typical FPS', unit: 'FPS', higherIsBetter: true, minAbs: 1, minRel: 0.03, digits: 0 },
  { id: 'low1Fps', label: '1% low FPS', unit: 'FPS', higherIsBetter: true, minAbs: 1, minRel: 0.05, digits: 0 },
  { id: 'spikesPerHour', label: 'Frame spikes per hour', unit: 'per hour', higherIsBetter: false, minAbs: 5, minRel: 0.25, digits: 0 },
  { id: 'lagPerHour', label: 'Lag events per hour', unit: 'per hour', higherIsBetter: false, minAbs: 0.5, minRel: 0.25, digits: 1 },
  { id: 'throttleShare', label: 'Time throttled', unit: '%', higherIsBetter: false, minAbs: 5, minRel: 0.2, digits: 0 }
]

const HOUR = 3_600_000

/** The value of one measure for one session, or null when the session has none. */
export function metricValue(s: SessionRecord, id: MetricId, lagCounted: boolean): number | null {
  const m = s.summary
  if (!m) return null
  switch (id) {
    case 'avgFps':
      return m.avgFps
    case 'low1Fps':
      return m.low1Fps
    case 'spikesPerHour':
      return m.frames >= MIN_FRAMES && s.durationMs > 0 ? m.spikes / (s.durationMs / HOUR) : null
    case 'lagPerHour':
      return lagCounted && s.durationMs > 0 ? (s.incidents?.length ?? 0) / (s.durationMs / HOUR) : null
    case 'throttleShare': {
      const t = m.throttle
      return t && t.playSec > 0 ? t.share * 100 : null
    }
  }
}

// ---- results ---------------------------------------------------------------------------------------

export const CONFIDENCE_LEVELS = ['not-enough', 'noise', 'weak', 'likely', 'strong'] as const
export type Confidence = (typeof CONFIDENCE_LEVELS)[number]

export const CONFIDENCE_LABEL: Readonly<Record<Confidence, string>> = {
  'not-enough': 'Not enough sessions yet',
  noise: 'Probably just normal ups and downs',
  weak: 'A weak hint, could easily be chance',
  likely: 'Likely a real difference',
  strong: 'Strong evidence of a real difference'
}

export interface MetricResult {
  id: MetricId
  label: string
  unit: string
  digits: number
  beforeN: number
  afterN: number
  beforeMedian: number | null
  afterMedian: number | null
  /** after minus before, in the metric's unit; null when there was not enough to say. */
  delta: number | null
  /** Change as a share of before (0.1 = 10% more); null when before is 0 or unknown. */
  deltaRel: number | null
  p: number | null
  confidence: Confidence
  /** Which way it moved when the difference is more than noise: 'worse' / 'better', else 'same'; 'unknown' when not enough. */
  direction: 'worse' | 'better' | 'same' | 'unknown'
}

export interface SideInfo {
  /** Usable sessions counted on this side. */
  sessions: number
  /** First and last start (ISO) of those sessions, or null when none. */
  from: string | null
  to: string | null
  /** The side stopped short because another change point lies there. */
  limitedByChange: boolean
}

export const OVERALL = ['worse', 'better', 'mixed', 'no-clear-change', 'weak-signal', 'not-enough'] as const
export type Overall = (typeof OVERALL)[number]

export interface ChangePointReport {
  id: string
  /** ISO time of the change (the boundary between before and after). */
  at: string
  facts: ChangeFact[]
  before: SideInfo
  after: SideInfo
  metrics: MetricResult[]
  overall: Overall
  /** The plain-English confidence of the headline. */
  label: string
  /** One or two sentences, "coincides with" wording. */
  sentence: string
  /** What mostly limited the game before and after (most common verdict), or null. */
  limit: { before: string | null; after: string | null }
  /** Other changes that happened at the same moment and cannot be told apart from this one. */
  sameMoment: boolean
}

export interface RegressionReport {
  gameId: string
  gameName: string
  sessionsTotal: number
  usable: number
  tooShort: number
  noFrameData: number
  clockWarnings: number
  /** Lag counts of older sessions may have been trimmed to save space; then lag is not compared. */
  lagCounted: boolean
  /** Sessions whose start recorded the PC's facts (driver, Windows, file, power plan, refresh rate). */
  withContext: number
  points: ChangePointReport[]
  /** Plain English when nothing can be said yet, else null. */
  empty: string | null
}

// ---- change point detection ------------------------------------------------------------------------

function dayText(iso: string): string {
  return iso.slice(0, 10)
}

/** What the session-recorded facts say changed between consecutive sessions of one game. */
export function factsFromSessions(sessions: readonly SessionRecord[]): ChangeFact[] {
  const out: ChangeFact[] = []
  const ordered = [...sessions].sort((a, b) => a.startedAt.localeCompare(b.startedAt))
  let driver: string | undefined
  let build: string | undefined
  let plan: string | undefined
  let hz: number | undefined
  let stamp: { size: number; modified: string } | undefined
  for (const s of ordered) {
    const c = s.context
    if (!c) continue
    if (c.gpuDriver !== undefined) {
      if (driver !== undefined && driver !== c.gpuDriver) out.push({ at: s.startedAt, kind: 'driver', text: `Graphics driver went from ${driver} to ${c.gpuDriver}`, source: 'sessions' })
      driver = c.gpuDriver
    }
    if (c.osBuild !== undefined) {
      if (build !== undefined && build !== c.osBuild) out.push({ at: s.startedAt, kind: 'windows', text: `Windows build went from ${build} to ${c.osBuild}`, source: 'sessions' })
      build = c.osBuild
    }
    if (c.powerPlan !== undefined) {
      if (plan !== undefined && plan !== c.powerPlan) out.push({ at: s.startedAt, kind: 'power-plan', text: `Power plan went from "${plan}" to "${c.powerPlan}"`, source: 'sessions' })
      plan = c.powerPlan
    }
    if (c.refreshHz !== undefined) {
      if (hz !== undefined && hz !== c.refreshHz) out.push({ at: s.startedAt, kind: 'refresh', text: `Screen refresh rate went from ${hz} Hz to ${c.refreshHz} Hz`, source: 'sessions' })
      hz = c.refreshHz
    }
    if (c.exeSize !== undefined && c.exeModified !== undefined) {
      if (stamp !== undefined && (stamp.size !== c.exeSize || stamp.modified !== c.exeModified)) {
        out.push({ at: s.startedAt, kind: 'game-file', text: `The game's program file changed (now dated ${dayText(c.exeModified)}), so it was probably updated or reinstalled`, source: 'sessions' })
      }
      stamp = { size: c.exeSize, modified: c.exeModified }
    }
  }
  return out
}

interface FlagDef {
  kind: ChangeKind
  on: (s: SessionRecord) => boolean
  onText: string
  offText: string
}

const FLAGS: readonly FlagDef[] = [
  { kind: 'boost', on: (s) => s.applied.boost, onText: 'Game boost became switched on for this game', offText: 'Game boost stopped being switched on for this game' },
  { kind: 'bypass', on: (s) => s.applied.bypass !== null, onText: 'A bypass profile began running with this game', offText: 'The bypass stopped running with this game' },
  { kind: 'overlay', on: (s) => s.applied.overlay, onText: 'The overlay became switched on for this game', offText: 'The overlay stopped being switched on for this game' }
]

/**
 * A switch counts as a change only when it STAYED that way: the run before and the run after must
 * each be at least MIN_PER_SIDE sessions, so a boost that is on one game and off the next is not
 * a hundred change points.
 */
export function factsFromApplied(sessions: readonly SessionRecord[]): ChangeFact[] {
  const out: ChangeFact[] = []
  const ordered = [...sessions].sort((a, b) => a.startedAt.localeCompare(b.startedAt))
  for (const f of FLAGS) {
    const runs: { value: boolean; start: number; length: number }[] = []
    ordered.forEach((s, i) => {
      const v = f.on(s)
      const last = runs[runs.length - 1]
      if (last && last.value === v) last.length += 1
      else runs.push({ value: v, start: i, length: 1 })
    })
    for (let r = 1; r < runs.length; r++) {
      const prev = runs[r - 1] as { length: number }
      const run = runs[r] as { value: boolean; start: number; length: number }
      if (prev.length < MIN_PER_SIDE || run.length < MIN_PER_SIDE) continue
      out.push({ at: (ordered[run.start] as SessionRecord).startedAt, kind: f.kind, text: run.value ? f.onText : f.offText, source: 'sessions' })
    }
  }
  return out
}

// ---- the analysis ----------------------------------------------------------------------------------

export interface RegressionInput {
  gameId: string
  /** The whole history (any order); other games are ignored. */
  sessions: readonly SessionRecord[]
  /** Facts from the Black Box, journal.json and autotune.json (the session facts are derived here). */
  facts: readonly ChangeFact[]
  /** Total lag incidents in the whole history; at the keeping limit the old sessions lost theirs. */
  lagIncidentsTotal: number
  /** The most incidents the history keeps (MAX_INCIDENTS_TOTAL). */
  lagIncidentsMax: number
}

function usableSession(s: SessionRecord): boolean {
  return !s.clockWarning && s.durationMs >= MIN_SESSION_MS && s.summary !== null && s.summary.frames > 0
}

function modeLimit(sessions: readonly SessionRecord[]): string | null {
  const counts = new Map<string, number>()
  let n = 0
  for (const s of sessions) {
    const b = s.summary?.bottleneck
    if (!b || b.kind === 'unclear') continue
    counts.set(b.kind, (counts.get(b.kind) ?? 0) + 1)
    n += 1
  }
  if (n === 0) return null
  let best: string | null = null
  let bestN = 0
  for (const [k, c] of counts) {
    if (c > bestN) {
      best = k
      bestN = c
    }
  }
  if (best === null) return null
  const label = (KIND_LABEL as Record<string, string>)[best] ?? best
  return `${label} (${bestN} of ${n})`
}

function evaluateMetric(def: MetricDef, before: readonly SessionRecord[], after: readonly SessionRecord[], lagCounted: boolean, tests: number): MetricResult {
  const pick = (list: readonly SessionRecord[]): number[] => {
    const out: number[] = []
    for (const s of list) {
      const v = metricValue(s, def.id, lagCounted)
      if (v !== null && Number.isFinite(v)) out.push(v)
    }
    return out
  }
  const a = pick(before)
  const b = pick(after)
  const base: MetricResult = {
    id: def.id,
    label: def.label,
    unit: def.unit,
    digits: def.digits,
    beforeN: a.length,
    afterN: b.length,
    beforeMedian: median(a),
    afterMedian: median(b),
    delta: null,
    deltaRel: null,
    p: null,
    confidence: 'not-enough',
    direction: 'unknown'
  }
  if (a.length < MIN_PER_SIDE || b.length < MIN_PER_SIDE) return base
  const mb = base.beforeMedian as number
  const ma = base.afterMedian as number
  const delta = ma - mb
  const rel = mb !== 0 ? delta / Math.abs(mb) : null
  const p = rankSumPValue(a, b)
  const practical = Math.abs(delta) >= def.minAbs && (rel === null || Math.abs(rel) >= def.minRel)
  // Several measures are tested at once: the bar for "likely" is shared out between them.
  const alpha = PLAIN_ALPHA / Math.max(1, tests)
  let confidence: Confidence
  if (!practical || p === null) confidence = 'noise'
  else if (p <= alpha / 5 && a.length >= FIRM_PER_SIDE && b.length >= FIRM_PER_SIDE) confidence = 'strong'
  else if (p <= alpha) confidence = 'likely'
  else if (p <= 0.2) confidence = 'weak'
  else confidence = 'noise'
  const worse = def.higherIsBetter ? delta < 0 : delta > 0
  return { ...base, delta, deltaRel: rel, p, confidence, direction: confidence === 'noise' ? 'same' : worse ? 'worse' : 'better' }
}

function enough(a: readonly SessionRecord[], b: readonly SessionRecord[], def: MetricDef, lagCounted: boolean): boolean {
  const n = (l: readonly SessionRecord[]): number => l.filter((s) => metricValue(s, def.id, lagCounted) !== null).length
  return n(a) >= MIN_PER_SIDE && n(b) >= MIN_PER_SIDE
}

const OVERALL_LABEL: Record<Overall, Confidence> = {
  worse: 'likely',
  better: 'likely',
  mixed: 'weak',
  'no-clear-change': 'noise',
  'weak-signal': 'weak',
  'not-enough': 'not-enough'
}

function overallOf(metrics: readonly MetricResult[]): { overall: Overall; label: string } {
  const live = metrics.filter((m) => m.confidence !== 'not-enough')
  if (live.length === 0) return { overall: 'not-enough', label: CONFIDENCE_LABEL['not-enough'] }
  const solid = live.filter((m) => m.confidence === 'likely' || m.confidence === 'strong')
  const worse = solid.filter((m) => m.direction === 'worse')
  const better = solid.filter((m) => m.direction === 'better')
  if (worse.length > 0 && better.length > 0) return { overall: 'mixed', label: 'Some things got worse and some got better' }
  if (worse.length > 0) return { overall: 'worse', label: worse.some((m) => m.confidence === 'strong') ? CONFIDENCE_LABEL.strong : CONFIDENCE_LABEL.likely }
  if (better.length > 0) return { overall: 'better', label: better.some((m) => m.confidence === 'strong') ? CONFIDENCE_LABEL.strong : CONFIDENCE_LABEL.likely }
  if (live.some((m) => m.confidence === 'weak')) return { overall: 'weak-signal', label: CONFIDENCE_LABEL.weak }
  return { overall: 'no-clear-change', label: CONFIDENCE_LABEL[OVERALL_LABEL['no-clear-change']] }
}

function fmt(v: number, digits: number): string {
  return v.toFixed(digits)
}

function join(parts: readonly string[]): string {
  if (parts.length <= 1) return parts.join('')
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`
}

/** The words for one change point. Never says "caused"; the change is only what it coincides with. */
export function sentenceFor(facts: readonly ChangeFact[], metrics: readonly MetricResult[], overall: Overall, before: SideInfo, after: SideInfo): string {
  const what = join(facts.map((f) => f.text.charAt(0).toLowerCase() + f.text.slice(1)))
  const sizes = `${before.sessions} ${before.sessions === 1 ? 'session' : 'sessions'} before, ${after.sessions} after`
  if (overall === 'not-enough') {
    const need = before.sessions < MIN_PER_SIDE ? 'before' : after.sessions < MIN_PER_SIDE ? 'after' : 'with frame data'
    return `Not enough sessions yet to say anything about when ${what}: at least ${MIN_PER_SIDE} play sessions of 5 minutes or more are needed ${need === 'with frame data' ? 'with frame data on both sides' : `on the "${need}" side`} (${sizes}).`
  }
  const moved = metrics.filter((m) => (m.confidence === 'likely' || m.confidence === 'strong' || (overall === 'weak-signal' && m.confidence === 'weak')) && m.delta !== null)
  const lines = moved.map((m) => {
    const a = fmt(m.beforeMedian as number, m.digits)
    const b = fmt(m.afterMedian as number, m.digits)
    const unit = m.unit === '%' ? '%' : ` ${m.unit}`
    return `${m.label.charAt(0).toLowerCase()}${m.label.slice(1)} went from ${a}${unit} to ${b}${unit}`
  })
  const lead = `When ${what}`
  if (overall === 'no-clear-change') return `${lead}, play looks about the same: no measure moved by more than normal session-to-session variation (${sizes}).`
  if (overall === 'mixed') return `${lead} coincides with a mixed picture: ${join(lines)} (${sizes}). This is a coincidence in time, not proof of cause.`
  const verb = overall === 'weak-signal' ? 'a weak hint only' : overall === 'worse' ? 'play looking worse' : 'play looking better'
  return `${lead} coincides with ${verb}: ${join(lines)} (${sizes}). This is a coincidence in time, not proof of cause.`
}

/** Decide the change points and measure each. */
export function analyseGame(input: RegressionInput): RegressionReport {
  const mine = input.sessions.filter((s) => s.gameId === input.gameId).sort((a, b) => a.startedAt.localeCompare(b.startedAt))
  const gameName = mine.length > 0 ? (mine[mine.length - 1] as SessionRecord).gameName : input.gameId
  const clockWarnings = mine.filter((s) => s.clockWarning).length
  const tooShort = mine.filter((s) => !s.clockWarning && s.durationMs < MIN_SESSION_MS).length
  const long = mine.filter((s) => !s.clockWarning && s.durationMs >= MIN_SESSION_MS)
  const noFrameData = long.filter((s) => s.summary === null || s.summary.frames === 0).length
  const usable = mine.filter(usableSession)
  const lagCounted = input.lagIncidentsTotal < input.lagIncidentsMax
  const withContext = mine.filter((s) => s.context !== undefined).length

  const report: RegressionReport = {
    gameId: input.gameId,
    gameName,
    sessionsTotal: mine.length,
    usable: usable.length,
    tooShort,
    noFrameData,
    clockWarnings,
    lagCounted,
    withContext,
    points: [],
    empty: null
  }
  if (mine.length === 0) {
    report.empty = 'No sessions of this game are in the history yet.'
    return report
  }
  if (usable.length < MIN_PER_SIDE * 2) {
    report.empty = `Not enough sessions yet: this needs at least ${MIN_PER_SIDE} play sessions of 5 minutes or more with frame data before a change and ${MIN_PER_SIDE} after it, so at least ${MIN_PER_SIDE * 2} in all. There ${usable.length === 1 ? 'is 1' : `are ${usable.length}`} so far.`
    return report
  }

  // All facts, then each fact is placed between two usable sessions.
  const all: ChangeFact[] = [...factsFromSessions(mine), ...factsFromApplied(usable), ...input.facts]
  const startMs = usable.map((s) => Date.parse(s.startedAt))
  const placed = new Map<number, ChangeFact[]>()
  for (const f of all) {
    const t = Date.parse(f.at)
    if (Number.isNaN(t)) continue
    let idx = 0
    while (idx < startMs.length && (startMs[idx] as number) < t) idx++
    // A change before the first session or after the last one has nothing to compare against.
    if (idx === 0 || idx === usable.length) continue
    const list = placed.get(idx) ?? []
    // The same kind found by two stores (the Black Box and the sessions) is one fact.
    if (!list.some((x) => x.kind === f.kind && (f.kind !== 'advanced' && f.kind !== 'autotune' ? true : x.text === f.text))) list.push(f)
    placed.set(idx, list)
  }
  const indexes = [...placed.keys()].sort((a, b) => a - b)
  const points: ChangePointReport[] = []
  indexes.forEach((idx, k) => {
    const prev = k > 0 ? (indexes[k - 1] as number) : 0
    const next = k < indexes.length - 1 ? (indexes[k + 1] as number) : usable.length
    const beforeAll = usable.slice(prev, idx)
    const afterAll = usable.slice(idx, next)
    const before = beforeAll.slice(-MAX_PER_SIDE)
    const after = afterAll.slice(0, MAX_PER_SIDE)
    const defsWithData = METRICS.filter((d) => enough(before, after, d, lagCounted))
    const metrics = METRICS.map((d) => evaluateMetric(d, before, after, lagCounted, defsWithData.length))
    const { overall, label } = overallOf(metrics)
    const facts = (placed.get(idx) as ChangeFact[]).slice().sort((a, b) => a.at.localeCompare(b.at))
    const beforeSide: SideInfo = {
      sessions: before.length,
      from: before.length > 0 ? (before[0] as SessionRecord).startedAt : null,
      to: before.length > 0 ? (before[before.length - 1] as SessionRecord).startedAt : null,
      limitedByChange: k > 0
    }
    const afterSide: SideInfo = {
      sessions: after.length,
      from: after.length > 0 ? (after[0] as SessionRecord).startedAt : null,
      to: after.length > 0 ? (after[after.length - 1] as SessionRecord).startedAt : null,
      limitedByChange: k < indexes.length - 1
    }
    points.push({
      id: `cp-${idx}-${(usable[idx] as SessionRecord).id}`,
      at: (usable[idx] as SessionRecord).startedAt,
      facts,
      before: beforeSide,
      after: afterSide,
      metrics,
      overall,
      label,
      sentence: sentenceFor(facts, metrics, overall, beforeSide, afterSide),
      limit: { before: modeLimit(before), after: modeLimit(after) },
      sameMoment: facts.length > 1 && new Set(facts.map((f) => f.kind)).size > 1
    })
  })
  report.points = points.reverse().slice(0, MAX_POINTS)
  if (report.points.length === 0) {
    report.empty = 'No change was found between your sessions of this game: the driver, Windows build, game file, power plan, refresh rate and your switches look the same throughout. Changes are noticed from now on, one read each time the game starts.'
  }
  return report
}

