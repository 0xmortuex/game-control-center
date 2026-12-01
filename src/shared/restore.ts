/**
 * System restore points: the change journal and what the History tab shows.
 *
 * The journal (journal.json) is ONE timeline of everything the app changed on this PC. Each
 * feature keeps its own restore path as the source of truth; the journal only records what was
 * changed, what it was before, and how it ended. No runtime code beyond schemas, constants and
 * pure helpers, so the renderer bundle stays free of Node modules.
 */
import { z } from 'zod'
import type { Translate } from './i18n'

export const JOURNAL_FILE = 'journal.json'
export const JOURNAL_FILE_VERSION = 1
export const JOURNAL_MAX_ENTRIES = 2000
export const JOURNAL_MAX_BYTES = 2 * 1024 * 1024

export const JOURNAL_SOURCES = ['boost', 'boost2', 'startup', 'display', 'dns', 'gamma', 'mic', 'overlay', 'scene', 'mixer'] as const
export type JournalSource = (typeof JOURNAL_SOURCES)[number]

export const JOURNAL_SOURCE_LABELS: Record<JournalSource, string> = {
  boost: 'Boost',
  boost2: 'Advanced boost',
  startup: 'Start-up apps',
  display: 'Refresh rate',
  dns: 'DNS',
  gamma: 'Screen colours',
  mic: 'Microphone',
  overlay: 'Overlay',
  scene: 'Scene',
  mixer: 'App volumes'
}

/** pending = written before the change; the app may have stopped before it knew how it went. */
export const JOURNAL_STATUSES = ['pending', 'applied', 'restored', 'failed', 'persistent'] as const
export type JournalStatus = (typeof JOURNAL_STATUSES)[number]

export const REVERSIBLE_VALUES = ['yes', 'no', 'partly'] as const
export type Reversible = (typeof REVERSIBLE_VALUES)[number]

export const journalEntrySchema = z.object({
  id: z.string().min(1).max(80),
  at: z.string(),
  source: z.enum(JOURNAL_SOURCES),
  /** Plain English, one line. */
  what: z.string().max(400),
  /** The thing changed: a registry key, a setting name, a program. */
  target: z.string().max(400),
  /** The value before, in words; "absent" when there was none. */
  before: z.string().max(400),
  after: z.string().max(400),
  reversible: z.enum(REVERSIBLE_VALUES),
  /** True when the change is meant to stay until the owner takes it back (not tied to a game). */
  persistent: z.boolean().default(false),
  sessionId: z.string().max(80).optional(),
  gameName: z.string().max(120).optional(),
  status: z.enum(JOURNAL_STATUSES),
  /** When the status last changed to restored / failed. */
  settledAt: z.string().optional(),
  /** What went wrong, or something worth saying about how it ended. */
  note: z.string().max(600).optional(),
  /** Which step failed: the change itself or taking it back. */
  failedAt: z.enum(['apply', 'restore']).optional(),
  /** Small owner-specific record the owner needs to undo this one entry (never read by the journal). */
  ref: z.record(z.string(), z.unknown()).optional()
})
export type JournalEntry = z.infer<typeof journalEntrySchema>

export const journalFileSchema = z.object({
  version: z.literal(JOURNAL_FILE_VERSION),
  entries: z.array(journalEntrySchema),
  /** How many old, settled entries were dropped to keep the file small. */
  compacted: z.number().int().min(0).default(0)
})
export type JournalFile = z.infer<typeof journalFileSchema>

// ---- what the page gets -------------------------------------------------------------------

export interface RestoreSnapshot {
  /** Newest first. */
  entries: JournalEntry[]
  compacted: number
  /** The journal file could not be read; changes are refused until it is moved aside. */
  problem: string | null
  safeMode: boolean
}

/** before / now / after for one entry. `now` is null when it could not be read. */
export interface ThreeWay {
  before: string
  now: string | null
  after: string
  /** `now` equals `after`: the change is still as the app made it. */
  stillApplied: boolean
  /** `now` equals `before`: it is already as it was. */
  alreadyBack: boolean
  /** Why `now` is unknown, when it is. */
  readProblem?: string
}

export const UNDO_RESULTS = ['restored', 'already-back', 'refused', 'failed', 'cannot', 'not-active'] as const
export type UndoResultKind = (typeof UNDO_RESULTS)[number]

export interface UndoOutcome {
  entryId: string
  result: UndoResultKind
  /** Plain reason for anything but restored. */
  reason: string | null
  state: ThreeWay | null
}

export interface UndoBatchResult {
  outcomes: UndoOutcome[]
  restored: number
  skipped: number
  failed: number
  snapshot: RestoreSnapshot
}

export type PutBackVerdict = 'will-restore' | 'already-back' | 'changed-since' | 'cannot-undo' | 'unreadable'

export interface PutBackItem {
  entryId: string
  what: string
  source: JournalSource
  verdict: PutBackVerdict
  reason: string
  state: ThreeWay | null
}

export interface PutBackPreview {
  items: PutBackItem[]
  willRestore: number
  cannot: number
  changedSince: number
}

// ---- pure helpers shared by the page and the tests --------------------------------------------

export function isUndoable(e: JournalEntry): boolean {
  if (e.status === 'applied' || e.status === 'persistent') return true
  return e.status === 'failed' && e.failedAt === 'restore'
}

/** "Still in effect" in the sense of the timeline: the change was made and has not been put back. */
export function isStillOn(e: JournalEntry): boolean {
  return isUndoable(e)
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const pad = (n: number): string => String(n).padStart(2, '0')

/** Local calendar day, "2026-10-13". */
export function dayKeyOf(iso: string): string {
  const d = new Date(iso)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

export function clockOf(iso: string): string {
  const d = new Date(iso)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function weekdayClock(iso: string): string {
  const d = new Date(iso)
  return `${DAYS[d.getDay()] as string} ${clockOf(iso)}`
}

/** "Tue 21:03" in the page's language. (weekdayClock stays English for the places that are not translated yet.) */
export function weekdayClockText(iso: string, t: Translate): string {
  return t('doctor.history.weekdayClock', { day: t(`doctor.history.day.${new Date(iso).getDay() as 0 | 1 | 2 | 3 | 4 | 5 | 6}`), time: clockOf(iso) })
}

export interface StatusCounts {
  restored: number
  applied: number
  persistent: number
  failedRestore: number
  failedApply: number
  pending: number
}

export function countStatuses(entries: readonly JournalEntry[]): StatusCounts {
  const c: StatusCounts = { restored: 0, applied: 0, persistent: 0, failedRestore: 0, failedApply: 0, pending: 0 }
  for (const e of entries) {
    if (e.status === 'restored') c.restored++
    else if (e.status === 'applied') c.applied++
    else if (e.status === 'persistent') c.persistent++
    else if (e.status === 'pending') c.pending++
    else if (e.failedAt === 'restore') c.failedRestore++
    else c.failedApply++
  }
  return c
}

export interface TimelineGroup {
  /** The game session id, or `manual:<day>` for changes made by hand. */
  key: string
  sessionId: string | null
  gameName: string | null
  /** Oldest entry in the group. */
  startedAt: string
  /** Entries oldest first. */
  entries: JournalEntry[]
  counts: StatusCounts
  /** "Tue 21:03 Arc Raiders: 6 changes, all restored at 21:58" */
  summary: string
}

export interface TimelineDay {
  dayKey: string
  groups: TimelineGroup[]
  counts: StatusCounts
  /** Ids in the day that can still be undone. */
  undoable: string[]
}

export function describeGroup(g: Pick<TimelineGroup, 'startedAt' | 'gameName' | 'entries' | 'counts'>, t: Translate): string {
  const c = g.counts
  const total = g.entries.length
  const when = weekdayClockText(g.startedAt, t)
  const changes = t('doctor.history.changes', { count: total })
  const head = g.gameName ? t('doctor.history.groupGame', { when, game: g.gameName, changes }) : t('doctor.history.groupManual', { when, changes })
  if (c.restored === total) {
    const last = g.entries.reduce<string>((m, e) => ((e.settledAt ?? e.at) > m ? (e.settledAt ?? e.at) : m), g.startedAt)
    return t('doctor.history.allRestored', { head, time: clockOf(last) })
  }
  const parts: string[] = []
  if (c.restored > 0) parts.push(t('doctor.history.nRestored', { count: c.restored }))
  if (c.applied > 0) parts.push(t('doctor.history.nApplied', { count: c.applied }))
  if (c.persistent > 0) parts.push(t('doctor.history.nPersistent', { count: c.persistent }))
  if (c.failedRestore > 0) parts.push(t('doctor.history.nFailedRestore', { count: c.failedRestore }))
  if (c.failedApply > 0) parts.push(t('doctor.history.nFailedApply', { count: c.failedApply }))
  if (c.pending > 0) parts.push(t('doctor.history.nPending', { count: c.pending }))
  return t('doctor.history.groupParts', { head, parts: parts.join(', ') })
}

/** Days newest first; inside a day, groups newest first; inside a group, entries oldest first. */
export function buildTimeline(entries: readonly JournalEntry[], t: Translate): TimelineDay[] {
  const byGroup = new Map<string, JournalEntry[]>()
  for (const e of entries) {
    const key = e.sessionId ? `s:${e.sessionId}` : `manual:${dayKeyOf(e.at)}`
    const list = byGroup.get(key)
    if (list) list.push(e)
    else byGroup.set(key, [e])
  }
  const days = new Map<string, TimelineGroup[]>()
  for (const [key, list] of byGroup) {
    list.sort((a, b) => a.at.localeCompare(b.at))
    const first = list[0] as JournalEntry
    const group: TimelineGroup = {
      key,
      sessionId: first.sessionId ?? null,
      gameName: first.sessionId ? (first.gameName ?? null) : null,
      startedAt: first.at,
      entries: list,
      counts: countStatuses(list),
      summary: ''
    }
    group.summary = describeGroup(group, t)
    const day = dayKeyOf(first.at)
    const arr = days.get(day)
    if (arr) arr.push(group)
    else days.set(day, [group])
  }
  return [...days.entries()]
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([dayKey, groups]) => {
      groups.sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      const all = groups.flatMap((g) => g.entries)
      return { dayKey, groups, counts: countStatuses(all), undoable: all.filter(isUndoable).map((e) => e.id) }
    })
}

/** Text lines for the diagnostics report (the caller masks them). */
export function journalReportLines(entries: readonly JournalEntry[], compacted: number, t: Translate): string[] {
  const lines: string[] = []
  const c = countStatuses(entries)
  lines.push(
    t('doctor.history.reportCounts', {
      changes: t('doctor.history.nRecorded', { count: entries.length }),
      applied: c.applied,
      persistent: c.persistent,
      restored: c.restored,
      failedRestore: c.failedRestore,
      failedApply: c.failedApply,
      pending: c.pending
    })
  )
  if (compacted > 0) lines.push(t('doctor.history.dropped', { count: compacted }))
  for (const e of [...entries].sort((a, b) => a.at.localeCompare(b.at))) {
    // Status, source and failure codes stay as they are stored: they are what a support person searches for.
    const head = `${e.at} [${e.status}${e.failedAt ? ` at ${e.failedAt}` : ''}] ${t(`doctor.source.${e.source}`)}: ${e.what}`
    lines.push(e.sessionId ? t('doctor.history.reportDuring', { line: head, game: e.gameName ?? t('doctor.history.aGame') }) : head)
    lines.push(`    ${e.target}: ${e.before} -> ${e.after} (undo: ${e.reversible})`)
    if (e.note) lines.push(`    ${e.note}`)
  }
  return lines
}
