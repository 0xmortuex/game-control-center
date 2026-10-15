// leaderboard: begin
/**
 * Culprit leaderboard: the lag detective explains one incident at a time; this adds them up across
 * the recent play sessions ("TiWorker.exe ranked first in 7 of 12 lag events, mostly between 20:00
 * and 22:00").
 *
 * Pure (no Node, no Electron), read-only, and built only from what is already stored on each
 * incident: its ranked causes and its suspects (program NAMES only, the game and this app already
 * left out by the reader). Nothing new is stored and sessions.json is not touched.
 *
 * Wording is counting, never causing: "ranked first in", "coincided with". Program names pass the
 * same character allow-list as the lag export; the Markdown goes through the same masking too.
 */
import { culpritKindOf, displayName, suggestionFor, type CulpritProgramKind } from './lag-engine'
import { safeProcessName, safeText } from './lag-export'
import type { LagCauseKind, LagIncident } from './lag'

/** Only the newest this-many finished sessions are counted (the history itself keeps more). */
export const LEADERBOARD_SESSIONS = 30
/** The board needs lag events in at least this many sessions, else it says "not enough data yet". */
export const LEADERBOARD_MIN_SESSIONS = 5
/** Culprits listed. */
export const LEADERBOARD_MAX_ROWS = 5
/** A typical time of day is only named when the culprit has at least this many events. */
export const LEADERBOARD_MIN_FOR_TIME = 3
/** ...and when one two-hour window holds at least this share of them. */
export const LEADERBOARD_TIME_SHARE = 0.6

/** Processes Game Control Center (or its helpers) starts itself: never reported as a culprit. */
const OWN_KEYS = new Set(['game control center', 'gamecontrolcenter', 'electron', 'winws', 'goodbyedpi', 'typeperf', 'powershell', 'pwsh', 'conhost', 'cmd', 'windivert'])

export function isOwnProcess(name: string): boolean {
  const k = name.toLowerCase().replace(/\.exe$/, '')
  return OWN_KEYS.has(k) || k.startsWith('presentmon')
}

/** The pages an advice line may link to. Each already exists; the link only opens it. */
export type CulpritPage = 'boost' | 'tools' | 'network'
export interface CulpritAction {
  page: CulpritPage
  label: string
}

export interface CulpritRow {
  /** Stable key: "program:onedrive" or "cause:disk". */
  key: string
  /** Masked name for display: "OneDrive.exe" or "The disk". */
  label: string
  isProgram: boolean
  /** Lag events where it ranked first. */
  count: number
  /** count / all lag events in the window, 0..1. */
  share: number
  /** Sessions it showed up in. */
  sessions: number
  /** Two-hour window ("20:00" to "22:00") holding most of its events, or null when there are too few or they are spread out. */
  typicalTime: { from: string; to: string } | null
  /** Games it coincided with, most events first (at most 2). */
  games: { name: string; count: number }[]
  suggestion: string
  action: CulpritAction | null
}

export interface Leaderboard {
  enough: boolean
  /** Finished sessions looked at (at most LEADERBOARD_SESSIONS). */
  sessions: number
  sessionsWithIncidents: number
  /** Lag events in those sessions. */
  incidents: number
  /** Events where no program or cause ranked first (nothing obvious, or only this app's own helpers). */
  unexplained: number
  rows: CulpritRow[]
}

export interface CulpritSession {
  id: string
  gameName: string
  startedAt: string
  incidents?: readonly LagIncident[]
}

const CAUSE_NAME: Record<LagCauseKind, string> = {
  disk: 'The disk',
  'cpu-process': 'A busy program',
  'cpu-bound': 'The CPU limit',
  'gpu-bound': 'The graphics card limit',
  memory: 'Memory',
  network: 'The network',
  throttle: 'Heat or power limit'
}

/** What safeProcessName returns for a name that fails the character allow-list. */
const HIDDEN_NAME = '<program>'

interface Attribution {
  key: string
  name: string | null
  cause: LagCauseKind
}

/** Who ranked first for one incident, or null when nothing did. Only stored fields are read. */
export function attribute(inc: LagIncident): Attribution | 'own' | null {
  if (inc.verdict === 'nothing-obvious' || inc.causes.length === 0) return null
  let top = inc.causes[0]
  for (const c of inc.causes) if (!top || c.score > top.score) top = c
  if (!top) return null
  if (top.kind === 'cpu-process' || top.kind === 'disk') {
    const what = top.kind === 'disk' ? 'disk' : 'cpu'
    const s = inc.suspects.find((x) => x.what === what)
    if (s) {
      if (isOwnProcess(s.name)) return 'own'
      return { key: `program:${s.name.toLowerCase().replace(/\.exe$/, '')}`, name: s.name, cause: top.kind }
    }
  }
  return { key: `cause:${top.kind}`, name: null, cause: top.kind }
}

/** Hour of day (0-23, local time) of an incident. Tests pass their own. */
export type HourOf = (iso: string) => number

function localHour(iso: string): number {
  return new Date(iso).getHours()
}

function clock(h: number): string {
  return `${String(((h % 24) + 24) % 24).padStart(2, '0')}:00`
}

/** The two-hour window with most events, if there are enough events and it holds enough of them. */
export function typicalWindow(hours: readonly number[]): { from: string; to: string } | null {
  if (hours.length < LEADERBOARD_MIN_FOR_TIME) return null
  const at = (arr: readonly number[], i: number): number => arr[i] ?? 0
  const per = new Array<number>(24).fill(0)
  for (const h of hours) {
    const i = ((h % 24) + 24) % 24
    per[i] = at(per, i) + 1
  }
  let bestStart = 0
  let best = -1
  for (let s = 0; s < 24; s++) {
    const c = at(per, s) + at(per, (s + 1) % 24)
    if (c > best) {
      best = c
      bestStart = s
    }
  }
  if (best / hours.length < LEADERBOARD_TIME_SHARE) return null
  return { from: clock(bestStart), to: clock(bestStart + 2) }
}

/** Kinds that are Windows' own jobs or scheduled work: text advice only (move the job), no Game boost link. */
const TEXT_ONLY = new Set<CulpritProgramKind>(['update', 'defender', 'index', 'backup'])
const BOOST: CulpritAction = { page: 'boost', label: 'Open Game boost' }

function programAdvice(name: string): { suggestion: string; action: CulpritAction | null } {
  const kind = culpritKindOf(name)
  const known = suggestionFor(name)
  if (kind !== null) {
    if (TEXT_ONLY.has(kind)) return { suggestion: known ?? '', action: null }
    return { suggestion: `${known ?? ''} Game boost can also close or freeze it while the game runs (you choose; nothing is done for you).`.trim(), action: BOOST }
  }
  const who = name === HIDDEN_NAME ? 'A program whose name cannot be shown' : displayName(name)
  return {
    suggestion: `${who} was often the busiest program: close it while gaming if you do not need it. Game boost can also close or freeze it while the game runs (you choose; nothing is done for you).`,
    action: { page: 'boost', label: 'Open Game boost' }
  }
}

function causeAdvice(kind: LagCauseKind): { suggestion: string; action: CulpritAction | null } {
  switch (kind) {
    case 'disk':
      return { suggestion: 'Pause downloads and big file copies while you play. The Space viewer in Tools shows what fills the drive; a game on an SSD removes most disk stalls.', action: { page: 'tools', label: 'Open Tools' } }
    case 'memory':
      return { suggestion: 'Memory was nearly full: close other programs (browsers especially) before playing. The Memory tool in Tools shows what holds it.', action: { page: 'tools', label: 'Open Tools' } }
    case 'network':
      return { suggestion: 'The connection was nearly full: pause downloads, streams and cloud backups on this PC and other devices, or use a cable. The Network page shows the line quality.', action: { page: 'network', label: 'Open Network' } }
    case 'cpu-bound':
    case 'gpu-bound':
      return { suggestion: 'Open one of these sessions below and read "Why is my game limited?" for what to lower in the game.', action: null }
    case 'throttle':
      return { suggestion: 'Open one of these sessions below and read "Throttling": it shows whether heat or a power limit held the PC back.', action: null }
    case 'cpu-process':
      return { suggestion: 'A program used a lot of the CPU, but its name was not readable at the time. Open one of these sessions below to see the ranked causes.', action: null }
  }
}

interface Acc {
  key: string
  name: string | null
  cause: LagCauseKind
  count: number
  sessions: Set<string>
  hours: number[]
  games: Map<string, number>
}

export function buildLeaderboard(all: readonly CulpritSession[], hourOf: HourOf = localHour): Leaderboard {
  const window = [...all].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt)).slice(0, LEADERBOARD_SESSIONS)
  const withInc = window.filter((s) => (s.incidents?.length ?? 0) > 0)
  const incidents = withInc.reduce((n, s) => n + (s.incidents?.length ?? 0), 0)
  const base: Leaderboard = { enough: false, sessions: window.length, sessionsWithIncidents: withInc.length, incidents, unexplained: 0, rows: [] }
  if (withInc.length < LEADERBOARD_MIN_SESSIONS) return base

  const accs = new Map<string, Acc>()
  let unexplained = 0
  for (const s of withInc) {
    for (const inc of s.incidents ?? []) {
      const who = attribute(inc)
      if (who === null || who === 'own') {
        unexplained += 1
        continue
      }
      let a = accs.get(who.key)
      if (!a) {
        a = { key: who.key, name: who.name, cause: who.cause, count: 0, sessions: new Set(), hours: [], games: new Map() }
        accs.set(who.key, a)
      }
      a.count += 1
      a.sessions.add(s.id)
      const h = hourOf(inc.at)
      if (Number.isFinite(h)) a.hours.push(h)
      a.games.set(s.gameName, (a.games.get(s.gameName) ?? 0) + 1)
    }
  }

  const rows: CulpritRow[] = [...accs.values()]
    .sort((x, y) => y.count - x.count || y.sessions.size - x.sessions.size || x.key.localeCompare(y.key))
    .slice(0, LEADERBOARD_MAX_ROWS)
    .map((a, idx) => {
      const isProgram = a.name !== null
      const safeName = a.name !== null ? safeProcessName(a.name) : null
      // Advice text is built from the masked name only, so a path-like program name never reaches the screen or the file.
      const advice = safeName !== null ? programAdvice(safeName) : causeAdvice(a.cause)
      const games = [...a.games.entries()]
        .sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))
        .slice(0, 2)
        .map(([name, count]) => ({ name: safeText(name), count }))
      return {
        key: safeName === HIDDEN_NAME ? `program:hidden-${idx}` : a.key,
        label: safeName === null ? CAUSE_NAME[a.cause] : safeName === HIDDEN_NAME ? 'A program (name hidden)' : displayName(safeName),
        isProgram,
        count: a.count,
        share: incidents === 0 ? 0 : a.count / incidents,
        sessions: a.sessions.size,
        typicalTime: typicalWindow(a.hours),
        games,
        suggestion: advice.suggestion,
        action: advice.action
      }
    })
  return { enough: true, sessions: window.length, sessionsWithIncidents: withInc.length, incidents, unexplained, rows }
}

export const NOT_ENOUGH_TEXT = `Not enough data yet: this needs lag events in at least ${LEADERBOARD_MIN_SESSIONS} sessions.`

function eventsWord(n: number): string {
  return n === 1 ? 'lag event' : 'lag events'
}

/** "ranked first in 7 of 12 lag events (58%), in 3 sessions, mostly between 20:00 and 22:00". */
export function rowSentence(r: CulpritRow, total: number): string {
  const parts = [`${r.label} ranked first in ${r.count} of ${total} ${eventsWord(total)} (${Math.round(r.share * 100)}%), in ${r.sessions} ${r.sessions === 1 ? 'session' : 'sessions'}`]
  if (r.typicalTime) parts.push(`mostly between ${r.typicalTime.from} and ${r.typicalTime.to}`)
  return parts.join(', ')
}

export function gamesSentence(r: CulpritRow): string | null {
  if (r.games.length === 0) return null
  return `Coincided most with: ${r.games.map((g) => `${g.name} (${g.count})`).join(', ')}`
}

export function summarySentence(b: Leaderboard): string {
  return `Over your last ${b.sessions} ${b.sessions === 1 ? 'session' : 'sessions'}, ${b.sessionsWithIncidents} had lag events (${b.incidents} in all).`
}

export const COUNTS_ONLY_NOTE =
  'These are counts of what ranked first when a lag event was explained. They show what coincided with the lag, not proof of what caused it. ' +
  'Programs this app starts itself are left out.'

/** Markdown for saving. Free text goes through safeText; the main process also runs the Doctor's redactor over it. */
export function leaderboardMarkdown(b: Leaderboard, appVersion: string | null): string {
  const lines: string[] = ['# Lag culprit leaderboard', '']
  if (appVersion) lines.push(`Game Control Center: ${safeText(appVersion)}`, '')
  lines.push(summarySentence(b), '')
  if (!b.enough) {
    lines.push(NOT_ENOUGH_TEXT, '')
  } else {
    if (b.rows.length === 0) lines.push('No program or cause ranked first in any of them.', '')
    b.rows.forEach((r, i) => {
      lines.push(`${i + 1}. ${safeText(rowSentence(r, b.incidents))}`)
      const g = gamesSentence(r)
      if (g) lines.push(`   - ${safeText(g)}`)
      lines.push(`   - Suggestion: ${safeText(r.suggestion)}`)
    })
    lines.push('')
    if (b.unexplained > 0) lines.push(`${b.unexplained} ${eventsWord(b.unexplained)} had no program or cause that ranked first.`, '')
  }
  lines.push(COUNTS_ONLY_NOTE, '')
  return lines.join('\n')
}
// leaderboard: end
