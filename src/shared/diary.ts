/**
 * Play Diary: a private, per-game diary built from what the app already knows about each session,
 * plus what the person adds (a one-line note, a tag, a 1-5 feel) and a few facts read once when
 * the session started (driver, refresh rate, power plan, boost preset).
 *
 * It lives in its OWN file, diary.json, with its own version. It is never written into
 * sessions.json, so the history's 500-session cap never takes a note with it: an entry keeps a
 * compact stub (game, date, length, FPS) of a session that aged out while it has a note, a tag or
 * a feel. Nothing here is sent anywhere; the only way text leaves is a Markdown file the person
 * saves, with paths, addresses and the user name masked.
 */
import { z } from 'zod'
import type { Translate } from './i18n'
import { scrubText } from './runcard'
import type { Applied, SessionRecord } from './sessions'
import { startOfWeek } from './sessions-logic'

export const DIARY_FILE = 'diary.json'
export const DIARY_FILE_VERSION = 1
/** The diary keeps this many entries (notes, tags, feels and start facts); the oldest are dropped. */
export const MAX_DIARY_ENTRIES = 2000
export const MAX_NOTE_CHARS = 280
export const MAX_TAG_CHARS = 24
export const MAX_FACT_TWEAKS = 40

const isoSchema = z.iso.datetime()

/** What was read once when the session started. Every field is null when it could not be read. */
export const diaryFactsSchema = z
  .object({
    driver: z.string().max(40).nullable(),
    refreshHz: z.number().int().min(1).max(1000).nullable(),
    powerPlan: z.string().max(60).nullable(),
    boostPreset: z.string().max(80).nullable(),
    tweaks: z.array(z.string().max(80)).max(MAX_FACT_TWEAKS)
  })
  .strict()
export type DiaryFacts = z.infer<typeof diaryFactsSchema>

export const diaryEntrySchema = z
  .object({
    sessionId: z.string().min(1).max(64),
    gameId: z.string().min(1).max(64),
    gameName: z.string().min(1).max(120),
    startedAt: isoSchema,
    /** null while the session runs (or when it never finished and is not in the history). */
    endedAt: isoSchema.nullable(),
    durationMs: z.number().int().min(0),
    avgFps: z.number().min(0).max(100000).nullable(),
    low1Fps: z.number().min(0).max(100000).nullable(),
    facts: diaryFactsSchema.nullable(),
    note: z.string().max(MAX_NOTE_CHARS),
    tag: z.string().max(MAX_TAG_CHARS).nullable(),
    mood: z.number().int().min(1).max(5).nullable()
  })
  .strict()
export type DiaryEntry = z.infer<typeof diaryEntrySchema>

export const diaryFileSchema = z
  .object({
    version: z.literal(DIARY_FILE_VERSION),
    entries: z.array(diaryEntrySchema).max(MAX_DIARY_ENTRIES)
  })
  .strict()
export type DiaryFile = z.infer<typeof diaryFileSchema>

export function createDefaultDiaryFile(): DiaryFile {
  return { version: DIARY_FILE_VERSION, entries: [] }
}

/** What the Sessions page receives. `entries` is oldest first, as stored. */
export interface DiarySnapshot {
  entries: DiaryEntry[]
  loadError: string | null
  max: number
}

/** What the person types for one session. An empty note, no tag and no feel removes the person's part. */
export const diaryEditSchema = z
  .object({
    sessionId: z.string().min(1).max(64),
    note: z.string().max(MAX_NOTE_CHARS),
    tag: z.string().max(MAX_TAG_CHARS).nullable(),
    mood: z.number().int().min(1).max(5).nullable()
  })
  .strict()
export type DiaryEdit = z.infer<typeof diaryEditSchema>

export const diaryExportRequestSchema = z.object({ gameId: z.string().min(1).max(64).nullable() }).strict()
export type DiaryExportRequest = z.infer<typeof diaryExportRequestSchema>

// ---- entries ---------------------------------------------------------------------------------------

/** True when the person wrote something: such an entry is never dropped for age or for the session leaving the history. */
export function hasUserPart(e: Pick<DiaryEntry, 'note' | 'tag' | 'mood'>): boolean {
  return e.note !== '' || e.tag !== null || e.mood !== null
}

/** Control characters become spaces, runs of space collapse. Throws (never cuts) when it is too long. */
export function cleanNote(t: Translate, text: string): string {
  const cleaned = Array.from(text, (ch) => (ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127 ? ' ' : ch))
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
  if (cleaned.length > MAX_NOTE_CHARS) throw new Error(t('sessions.diary.noteTooLong', { max: MAX_NOTE_CHARS, n: cleaned.length }))
  return cleaned
}

export function cleanTag(t: Translate, tag: string | null): string | null {
  if (tag === null) return null
  const cleaned = tag.replace(/\s+/g, ' ').trim()
  if (cleaned === '') return null
  if (cleaned.length > MAX_TAG_CHARS) throw new Error(t('sessions.diary.tagTooLong', { max: MAX_TAG_CHARS, n: cleaned.length }))
  return cleaned
}

/** Keep at most `max` entries: the oldest ones without anything the person wrote go first, then the oldest of all. */
export function boundEntries(entries: DiaryEntry[], max: number = MAX_DIARY_ENTRIES): DiaryEntry[] {
  if (entries.length <= max) return entries
  const byAge = (a: DiaryEntry, b: DiaryEntry): number => Date.parse(a.startedAt) - Date.parse(b.startedAt)
  let over = entries.length - max
  const drop = new Set<DiaryEntry>()
  for (const e of [...entries].sort(byAge)) {
    if (over === 0) break
    if (!hasUserPart(e)) {
      drop.add(e)
      over--
    }
  }
  for (const e of [...entries].sort(byAge)) {
    if (over === 0) break
    if (!drop.has(e)) {
      drop.add(e)
      over--
    }
  }
  return entries.filter((e) => !drop.has(e))
}

function finite(n: number | null | undefined): number | null {
  return typeof n === 'number' && Number.isFinite(n) ? n : null
}

/**
 * Bring entries in line with the history: a finished session's length and FPS are copied in (so
 * the stub is right when the session ages out), an entry whose session left the history stays only
 * when the person wrote something on it, and the whole is bounded.
 */
export function reconcileEntries(entries: readonly DiaryEntry[], sessions: readonly SessionRecord[], activeIds: ReadonlySet<string>, max: number = MAX_DIARY_ENTRIES): DiaryEntry[] {
  const byId = new Map(sessions.map((s) => [s.id, s]))
  const out: DiaryEntry[] = []
  for (const e of entries) {
    const s = byId.get(e.sessionId)
    if (s) {
      out.push({
        ...e,
        gameName: s.gameName,
        startedAt: s.startedAt,
        endedAt: s.endedAt,
        durationMs: s.durationMs,
        avgFps: finite(s.summary?.avgFps),
        low1Fps: finite(s.summary?.low1Fps)
      })
    } else if (activeIds.has(e.sessionId) || hasUserPart(e)) {
      out.push(e)
    }
  }
  return boundEntries(out, max)
}

// ---- what changed ----------------------------------------------------------------------------------

function changed<T>(label: (a: T | null, b: T | null) => string, a: T | null, b: T | null): string[] {
  // A fact that could not be read on one side cannot be compared: say nothing rather than guess.
  if (a === null || b === null || a === b) return []
  return [label(a, b)]
}

/** Differences between what was read at the start of two sessions, as plain sentences. */
export function diffFacts(t: Translate, prev: DiaryFacts | null, cur: DiaryFacts | null): string[] {
  if (!prev || !cur) return []
  const out: string[] = []
  out.push(...changed((a, b) => t('sessions.diff.driver', { a: String(a), b: String(b) }), prev.driver, cur.driver))
  out.push(...changed((a, b) => t('sessions.diff.refresh', { a: String(a), b: String(b) }), prev.refreshHz, cur.refreshHz))
  out.push(...changed((a, b) => t('sessions.diff.plan', { a: String(a), b: String(b) }), prev.powerPlan, cur.powerPlan))
  if (prev.boostPreset !== cur.boostPreset) {
    out.push(
      prev.boostPreset === null
        ? t('sessions.diff.presetNew', { b: String(cur.boostPreset) })
        : cur.boostPreset === null
          ? t('sessions.diff.presetGone', { a: prev.boostPreset })
          : t('sessions.diff.presetChanged', { a: prev.boostPreset, b: cur.boostPreset })
    )
  }
  const added = cur.tweaks.filter((x) => !prev.tweaks.includes(x))
  const removed = prev.tweaks.filter((x) => !cur.tweaks.includes(x))
  if (added.length > 0) out.push(t('sessions.diff.switchesOn', { list: added.join(', ') }))
  if (removed.length > 0) out.push(t('sessions.diff.switchesOff', { list: removed.join(', ') }))
  return out
}

/** Differences in what the app had switched on for two runs. */
export function diffApplied(t: Translate, prev: Applied | null, cur: Applied | null): string[] {
  if (!prev || !cur) return []
  const out: string[] = []
  const flag = (a: boolean, b: boolean, what: 'boost' | 'crosshair' | 'overlay'): void => {
    if (a !== b) out.push(t(`sessions.diff.${what}${b ? 'On' : 'Off'}`))
  }
  flag(prev.boost, cur.boost, 'boost')
  flag(prev.crosshair, cur.crosshair, 'crosshair')
  flag(prev.overlay, cur.overlay, 'overlay')
  if (prev.gamma !== cur.gamma) out.push(cur.gamma === null ? t('sessions.diff.gammaGone') : t('sessions.diff.gammaUsed', { b: cur.gamma }))
  const pb = prev.bypass?.profileName ?? null
  const cb = cur.bypass?.profileName ?? null
  if (pb !== cb) out.push(cb === null ? t('sessions.diff.bypassGone') : pb === null ? t('sessions.diff.bypassOn', { b: cb }) : t('sessions.diff.bypassChanged', { a: pb, b: cb }))
  return out
}

// ---- the timeline ----------------------------------------------------------------------------------

export interface DiaryItem {
  sessionId: string
  gameId: string
  gameName: string
  startedAt: string
  endedAt: string | null
  durationMs: number
  avgFps: number | null
  low1Fps: number | null
  facts: DiaryFacts | null
  /** What the app had on; null for a stub (the session left the history). */
  applied: Applied | null
  note: string
  tag: string | null
  mood: number | null
  /** The session is still in sessions.json; false means only the diary's stub remains. */
  inHistory: boolean
  /** What differs from the game's session before this one. */
  changes: string[]
}

/** Every session and stub of the games asked for (or all), oldest first, each with what changed since the one before. */
export function buildTimeline(t: Translate, entries: readonly DiaryEntry[], sessions: readonly SessionRecord[], gameId: string | null = null): DiaryItem[] {
  const items = new Map<string, DiaryItem>()
  for (const e of entries) {
    items.set(e.sessionId, { ...e, applied: null, inHistory: false, changes: [] })
  }
  for (const s of sessions) {
    const e = entries.find((x) => x.sessionId === s.id)
    items.set(s.id, {
      sessionId: s.id,
      gameId: s.gameId,
      gameName: s.gameName,
      startedAt: s.startedAt,
      endedAt: s.endedAt,
      durationMs: s.durationMs,
      avgFps: finite(s.summary?.avgFps),
      low1Fps: finite(s.summary?.low1Fps),
      facts: e?.facts ?? null,
      applied: s.applied,
      note: e?.note ?? '',
      tag: e?.tag ?? null,
      mood: e?.mood ?? null,
      inHistory: true,
      changes: []
    })
  }
  const all = [...items.values()].filter((i) => gameId === null || i.gameId === gameId).sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))
  const lastOfGame = new Map<string, DiaryItem>()
  for (const it of all) {
    const prev = lastOfGame.get(it.gameId)
    if (prev) it.changes = [...diffFacts(t, prev.facts, it.facts), ...diffApplied(t, prev.applied, it.applied)]
    lastOfGame.set(it.gameId, it)
  }
  return all
}

export interface BestWorst {
  best: DiaryItem
  worst: DiaryItem
  /** What differed between the two runs, then the FPS numbers. */
  differed: string[]
}

/** The best and worst run of one game by average FPS, and what differed between them. Null with fewer than two runs that have FPS. */
export function bestAndWorst(t: Translate, items: readonly DiaryItem[]): BestWorst | null {
  const withFps = items.filter((i) => i.avgFps !== null)
  if (withFps.length < 2) return null
  let best = withFps[0] as DiaryItem
  let worst = withFps[0] as DiaryItem
  for (const i of withFps) {
    if ((i.avgFps ?? 0) > (best.avgFps ?? 0)) best = i
    if ((i.avgFps ?? 0) < (worst.avgFps ?? 0)) worst = i
  }
  if (best === worst || best.avgFps === worst.avgFps) return null
  const differed = [...diffFacts(t, worst.facts, best.facts), ...diffApplied(t, worst.applied, best.applied)]
  if (differed.length === 0) differed.push(t('sessions.diff.nothing'))
  return { best, worst, differed }
}

export interface WeekHours {
  /** Local Monday 00:00 as a time stamp. */
  weekStart: number
  hours: number
}

/** Hours played per week for the last `weeks` weeks ending with the one holding `now`, oldest first. */
export function weeklyHours(items: readonly DiaryItem[], now: number, weeks = 8): WeekHours[] {
  const thisWeek = startOfWeek(now)
  const out: WeekHours[] = []
  for (let i = weeks - 1; i >= 0; i--) {
    const d = new Date(thisWeek)
    d.setDate(d.getDate() - 7 * i)
    out.push({ weekStart: d.getTime(), hours: 0 })
  }
  for (const it of items) {
    const w = startOfWeek(Date.parse(it.startedAt))
    const slot = out.find((x) => x.weekStart === w)
    if (slot) slot.hours += it.durationMs / 3_600_000
  }
  return out.map((w) => ({ ...w, hours: Math.round(w.hours * 10) / 10 }))
}

// ---- Markdown export -------------------------------------------------------------------------------

function mdText(text: string, redact: (t: string) => string): string {
  return scrubText(redact(text)).text.replace(/[|*_`<>[\]]/g, (c) => `\\${c}`)
}

function mdDuration(t: Translate, ms: number): string {
  const m = Math.round(ms / 60000)
  return m < 60 ? t('sessions.md.min', { m }) : t('sessions.md.hMin', { h: Math.floor(m / 60), m: m % 60 })
}

const MOODS = [1, 2, 3, 4, 5] as const
function moodText(t: Translate, mood: number): string {
  const m = MOODS.find((x) => x === mood)
  return m === undefined ? String(mood) : t(`sessions.md.mood.${m}`)
}

/**
 * The diary as Markdown. No paths, no program names and no file names are included; everything
 * the person typed (and every name) goes through the redactor and the path/address scrubber.
 */
export function diaryMarkdown(t: Translate, items: readonly DiaryItem[], redact: (text: string) => string, now: number): string {
  const lines: string[] = [`# ${t('sessions.md.title')}`, '', t('sessions.md.written', { date: new Date(now).toISOString().slice(0, 10) }), '']
  const games = [...new Set(items.map((i) => i.gameId))]
  if (items.length === 0) lines.push(t('sessions.md.noSessions'), '')
  for (const g of games) {
    const mine = items.filter((i) => i.gameId === g)
    const name = mdText(mine[mine.length - 1]?.gameName ?? t('sessions.md.game'), redact)
    const total = mine.reduce((s, i) => s + i.durationMs, 0)
    lines.push(`## ${name}`, '', t('sessions.md.sessions', { count: mine.length, dur: mdDuration(t, total) }), '')
    const bw = bestAndWorst(t, mine)
    if (bw) {
      lines.push(
        t('sessions.md.bestWorst', { bestDay: bw.best.startedAt.slice(0, 10), bestFps: Math.round(bw.best.avgFps ?? 0), worstDay: bw.worst.startedAt.slice(0, 10), worstFps: Math.round(bw.worst.avgFps ?? 0) }),
        ''
      )
      lines.push(t('sessions.md.differed'), '')
      for (const d of bw.differed) lines.push(`- ${mdText(d, redact)}`)
      lines.push('')
    }
    for (const it of [...mine].reverse()) {
      const bits = [mdDuration(t, it.durationMs)]
      if (it.avgFps !== null) bits.push(t('sessions.md.fpsAvg', { n: Math.round(it.avgFps) }))
      if (it.low1Fps !== null) bits.push(t('sessions.md.fpsLow', { n: Math.round(it.low1Fps) }))
      if (it.mood !== null) bits.push(t('sessions.md.felt', { mood: moodText(t, it.mood), n: it.mood }))
      if (it.tag !== null) bits.push(t('sessions.md.tag', { tag: mdText(it.tag, redact) }))
      lines.push(`### ${it.startedAt.slice(0, 10)}`, '', bits.join(', '), '')
      if (it.note !== '') lines.push(`> ${mdText(it.note, redact)}`, '')
      for (const c of it.changes) lines.push(`- ${t('sessions.md.changed', { change: mdText(c, redact) })}`)
      if (it.changes.length > 0) lines.push('')
    }
  }
  return lines.join('\n')
}
