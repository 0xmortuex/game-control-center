/**
 * Pure maths for the Sessions page: filters, per-game totals (this week, this month, longest) and
 * the CSV export. No clock of its own: `now` is always passed in so tests are exact.
 *
 * "This week" is the calendar week from Monday 00:00 local time and "this month" the calendar
 * month from the 1st 00:00 local time. A session that crosses a boundary counts only the part
 * that lies inside the range.
 */
import type { Translate } from './i18n'
import type { Applied, SessionRecord } from './sessions'

export function startOfWeek(now: number): number {
  const d = new Date(now)
  const sinceMonday = (d.getDay() + 6) % 7
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - sinceMonday).getTime()
}

export function startOfMonth(now: number): number {
  const d = new Date(now)
  return new Date(d.getFullYear(), d.getMonth(), 1).getTime()
}

/** How many milliseconds of the session lie inside [from, to). A session with a clock warning has no reliable times and counts its (zero) duration only. */
export function overlapMs(s: SessionRecord, from: number, to: number): number {
  if (s.clockWarning) return 0
  const a = Date.parse(s.startedAt)
  const b = Date.parse(s.endedAt)
  return Math.max(0, Math.min(b, to) - Math.max(a, from))
}

export interface SessionFilter {
  /** Game id, or null/undefined for every game. */
  gameId?: string | null
  /** Only sessions that ended at or after this time (ms since epoch). */
  since?: number | null
  /** 'problems' = restore was not clean (problems or recovered). */
  restore?: 'all' | 'clean' | 'problems'
  /** Needs one of these to have been on. */
  has?: 'bypass' | 'boost' | 'gamma' | 'crosshair' | 'overlay' | null
}

export function appliedHas(a: Applied, what: NonNullable<SessionFilter['has']>): boolean {
  switch (what) {
    case 'bypass':
      return a.bypass !== null
    case 'boost':
      return a.boost
    case 'gamma':
      return a.gamma !== null
    case 'crosshair':
      return a.crosshair
    case 'overlay':
      return a.overlay
  }
}

export function filterSessions(sessions: readonly SessionRecord[], f: SessionFilter): SessionRecord[] {
  return sessions.filter((s) => {
    if (f.gameId && s.gameId !== f.gameId) return false
    if (f.since !== null && f.since !== undefined && Date.parse(s.endedAt) < f.since) return false
    if (f.restore === 'clean' && s.restore !== 'clean') return false
    if (f.restore === 'problems' && s.restore === 'clean') return false
    if (f.has && !appliedHas(s.applied, f.has)) return false
    return true
  })
}

export interface GameTotals {
  gameId: string
  /** The name on the newest session of this game. */
  gameName: string
  sessions: number
  totalMs: number
  weekMs: number
  monthMs: number
  longestMs: number
  lastPlayedAt: string
}

/** One row per game, most played (all time in the history) first; ties by name. */
export function gameTotals(sessions: readonly SessionRecord[], now: number): GameTotals[] {
  const week = startOfWeek(now)
  const month = startOfMonth(now)
  const byGame = new Map<string, GameTotals>()
  for (const s of sessions) {
    let t = byGame.get(s.gameId)
    if (!t) {
      t = { gameId: s.gameId, gameName: s.gameName, sessions: 0, totalMs: 0, weekMs: 0, monthMs: 0, longestMs: 0, lastPlayedAt: s.endedAt }
      byGame.set(s.gameId, t)
    }
    t.sessions += 1
    t.totalMs += s.durationMs
    // Finished sessions have ended by now; no upper bound, so a caller's `now` that is a few seconds old cannot drop one.
    t.weekMs += overlapMs(s, week, Number.POSITIVE_INFINITY)
    t.monthMs += overlapMs(s, month, Number.POSITIVE_INFINITY)
    t.longestMs = Math.max(t.longestMs, s.durationMs)
    if (Date.parse(s.endedAt) >= Date.parse(t.lastPlayedAt)) {
      t.lastPlayedAt = s.endedAt
      t.gameName = s.gameName
    }
  }
  return [...byGame.values()].sort((a, b) => b.totalMs - a.totalMs || a.gameName.localeCompare(b.gameName))
}

export function longestSession(sessions: readonly SessionRecord[]): SessionRecord | null {
  let best: SessionRecord | null = null
  for (const s of sessions) if (best === null || s.durationMs > best.durationMs) best = s
  return best
}

/** "2 h 05 min", "7 min", "45 s" ("2 sa 05 dk" in Turkish). */
export function durationText(t: Translate, ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) return t('sessions.dur.hMin', { h, mm: String(m).padStart(2, '0') })
  if (m > 0) return t('sessions.dur.min', { m })
  return t('sessions.dur.s', { s })
}

/** English only: "2 h 05 min", "7 min", "45 s". Kept for callers outside the sessions area until they are translated; use durationText. */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) return `${h} h ${String(m).padStart(2, '0')} min`
  if (m > 0) return `${m} min`
  return `${s} s`
}

/** One sentence per applied item, for the "what was on" detail and the CSV. */
export function appliedParts(t: Translate, a: Applied): string[] {
  const out: string[] = []
  if (a.bypass) out.push(a.bypass.byGame ? t('sessions.applied.bypassByGame', { profile: a.bypass.profileName }) : t('sessions.applied.bypass', { profile: a.bypass.profileName }))
  if (a.boost) out.push(t('sessions.applied.boost'))
  if (a.gamma) out.push(t('sessions.applied.gamma', { level: a.gamma }))
  if (a.crosshair) out.push(t('sessions.applied.crosshair'))
  if (a.overlay) out.push(t('sessions.applied.overlay'))
  return out
}

/** Short names for a list row: "Bypass, Boost". */
export function appliedShort(t: Translate, a: Applied): string[] {
  const out: string[] = []
  if (a.bypass) out.push(t('sessions.short.bypass'))
  if (a.boost) out.push(t('sessions.short.boost'))
  if (a.gamma) out.push(t('sessions.short.gamma'))
  if (a.crosshair) out.push(t('sessions.short.crosshair'))
  if (a.overlay) out.push(t('sessions.short.overlay'))
  return out
}

// ---- CSV -------------------------------------------------------------------------------------

/**
 * One CSV cell. Quoted when it holds a comma, quote, CR or LF (quotes doubled). A cell that a
 * spreadsheet would read as a formula (starts with = + - @, a tab or a CR) gets a leading
 * apostrophe so a game or profile name can never run as one.
 */
export function csvCell(value: string | number | boolean): string {
  let text = String(value)
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

export const CSV_HEADER = [
  'Game',
  'Program',
  'Started',
  'Ended',
  'Duration (seconds)',
  'Bypass',
  'Boost',
  'Gamma light',
  'Crosshair',
  'Overlay',
  'Restore',
  'Ended because',
  'Problems',
  'Notes',
  'Clock changed',
  'Average FPS',
  '1% low FPS',
  '0.1% low FPS',
  'Frame spikes',
  'Longest frame (ms)',
  'Average CPU load (%)',
  'Average GPU load (%)'
] as const

const RESTORE_TEXT = { clean: 'restored cleanly', problems: 'restore had problems', recovered: 'recovered at next start' } as const
const REASON_TEXT = { 'game-exited': 'game exited', 'app-quit': 'app was quit', recovered: 'app ended unexpectedly' } as const

/** The frame summary columns; empty cells when the session has no frame data. */
function summaryCells(s: SessionRecord): (string | number)[] {
  const m = s.summary
  if (!m) return ['', '', '', '', '', '', '']
  const num = (v: number | null, digits = 0): string | number => (v === null ? '' : Number(v.toFixed(digits)))
  return [num(m.avgFps), num(m.low1Fps), num(m.low01Fps), m.spikes, num(m.maxFrametimeMs, 1), num(m.avgCpuLoad), num(m.avgGpuLoad)]
}

const CSV_BOM = String.fromCharCode(0xfeff)

/** UTF-8 byte-order mark first so Excel reads accented game names correctly; CRLF line ends. */
export function sessionsToCsv(sessions: readonly SessionRecord[]): string {
  const rows: string[] = [CSV_HEADER.map(csvCell).join(',')]
  for (const s of sessions) {
    rows.push(
      [
        s.gameName,
        s.exe,
        s.startedAt,
        s.endedAt,
        Math.round(s.durationMs / 1000),
        s.applied.bypass ? s.applied.bypass.profileName : '',
        s.applied.boost ? 'yes' : 'no',
        s.applied.gamma ?? '',
        s.applied.crosshair ? 'yes' : 'no',
        s.applied.overlay ? 'yes' : 'no',
        RESTORE_TEXT[s.restore],
        REASON_TEXT[s.endReason],
        s.problems.join(' | '),
        s.notes.join(' | '),
        s.clockWarning ? 'yes' : 'no',
        ...summaryCells(s)
      ]
        .map(csvCell)
        .join(',')
    )
  }
  return `${CSV_BOM}${rows.join('\r\n')}\r\n`
}
