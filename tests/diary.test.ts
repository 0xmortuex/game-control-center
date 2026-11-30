import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DiaryService } from '../src/main/diary/service'
import { dataFileSpec, inspectDataFile } from '../src/main/doctor/data-files'
import {
  bestAndWorst,
  boundEntries,
  buildTimeline,
  cleanNote,
  createDefaultDiaryFile,
  DIARY_FILE,
  diaryFileSchema,
  diaryMarkdown,
  diffApplied,
  diffFacts,
  MAX_DIARY_ENTRIES,
  MAX_NOTE_CHARS,
  reconcileEntries,
  weeklyHours,
  type DiaryEntry,
  type DiaryFacts
} from '../src/shared/diary'
import type { SessionRecord } from '../src/shared/sessions'
import { session } from './runcard-fixtures'
import { i18nFor } from '../src/shared/i18n'

const EN = i18nFor('en').t

const FACTS: DiaryFacts = { driver: '32.0.15.6094', refreshHz: 144, powerPlan: 'Balanced', boostPreset: 'Competitive', tweaks: ['Minimum processor state'] }

function entry(over: Partial<DiaryEntry> = {}): DiaryEntry {
  return {
    sessionId: 's-1',
    gameId: 'valorant',
    gameName: 'VALORANT',
    startedAt: '2026-10-12T18:00:00.000Z',
    endedAt: '2026-10-12T19:00:00.000Z',
    durationMs: 3_600_000,
    avgFps: 240,
    low1Fps: 150,
    facts: FACTS,
    note: '',
    tag: null,
    mood: null,
    ...over
  }
}

let dir: string
let sessions: SessionRecord[]
let active: string[]
let savePath: string | null

function svc(): DiaryService {
  return new DiaryService({
    filePath: path.join(dir, DIARY_FILE),
    now: () => Date.parse('2026-10-14T10:00:00Z'),
    sessions: () => sessions,
    activeIds: () => active,
    redact: (t) => t.replace(/Bob/g, '<user>'),
    chooseExportPath: () => Promise.resolve(savePath)
  })
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-diary-test-'))
  sessions = [session()]
  active = []
  savePath = null
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

describe('diary.json format', () => {
  it('accepts the default and a full entry', () => {
    expect(diaryFileSchema.safeParse(createDefaultDiaryFile()).success).toBe(true)
    expect(diaryFileSchema.safeParse({ version: 1, entries: [entry({ note: 'new driver', tag: 'driver', mood: 4 })] }).success).toBe(true)
  })

  it('refuses a feel outside 1-5, a note over 280, an unknown field and a wrong version', () => {
    expect(diaryFileSchema.safeParse({ version: 1, entries: [entry({ mood: 6 })] }).success).toBe(false)
    expect(diaryFileSchema.safeParse({ version: 1, entries: [entry({ note: 'x'.repeat(281) })] }).success).toBe(false)
    expect(diaryFileSchema.safeParse({ version: 1, entries: [{ ...entry(), path: 'C:\\x' }] }).success).toBe(false)
    expect(diaryFileSchema.safeParse({ version: 2, entries: [] }).success).toBe(false)
  })

  it('refuses more than 2000 entries', () => {
    const many = Array.from({ length: MAX_DIARY_ENTRIES + 1 }, (_, i) => entry({ sessionId: `s-${i}` }))
    expect(diaryFileSchema.safeParse({ version: 1, entries: many }).success).toBe(false)
  })

  it('a file written by a newer app is refused and not overwritten', () => {
    fs.writeFileSync(path.join(dir, DIARY_FILE), JSON.stringify({ version: 9, entries: [] }))
    const s = svc()
    expect(s.loadError).toMatch(/newer version/)
    expect(() => s.set({ sessionId: 's-1', note: 'x', tag: null, mood: null })).toThrow(/newer version/)
    expect(JSON.parse(fs.readFileSync(path.join(dir, DIARY_FILE), 'utf8')).version).toBe(9)
  })

  it('is listed in the Doctor and a bad file is reported', () => {
    const spec = dataFileSpec(DIARY_FILE)
    expect(spec).toBeDefined()
    const s = svc()
    s.set({ sessionId: 's-1', note: 'hello', tag: null, mood: null })
    const ok = inspectDataFile(spec as NonNullable<typeof spec>, fs.readFileSync(path.join(dir, DIARY_FILE), 'utf8'))
    expect(ok.state).toBe('ok')
    const bad = inspectDataFile(spec as NonNullable<typeof spec>, JSON.stringify({ version: 1, entries: [{ nope: 1 }] }))
    expect(bad.state).toBe('invalid')
  })
})

describe('notes', () => {
  it('stores a note, tag and feel and never writes sessions.json', () => {
    const s = svc()
    const snap = s.set({ sessionId: 's-1', note: '  changed DLSS   to quality ', tag: ' dlss ', mood: 5 })
    expect(snap.entries[0]).toMatchObject({ sessionId: 's-1', note: 'changed DLSS to quality', tag: 'dlss', mood: 5, durationMs: 3_600_000, avgFps: 240.5 })
    expect(fs.readdirSync(dir)).toEqual([DIARY_FILE])
  })

  it('raises for a note over 280 characters and for a session nobody knows', () => {
    const s = svc()
    expect(() => cleanNote(EN, 'x'.repeat(MAX_NOTE_CHARS + 1))).toThrow(/at most 280/)
    expect(() => s.set({ sessionId: 's-1', note: 'x'.repeat(281), tag: null, mood: null })).toThrow(/at most 280/)
    expect(() => s.set({ sessionId: 'ghost', note: 'hi', tag: null, mood: null })).toThrow(/not in the history/)
  })

  it('an emptied entry without start facts is removed; one with facts keeps them', () => {
    const s = svc()
    s.set({ sessionId: 's-1', note: 'hi', tag: null, mood: null })
    expect(s.set({ sessionId: 's-1', note: '', tag: null, mood: null }).entries).toHaveLength(0)
    s.recordFacts({ sessionId: 's-1', gameId: 'valorant', gameName: 'VALORANT', startedAt: '2026-10-12T18:00:00.000Z' }, FACTS)
    s.set({ sessionId: 's-1', note: 'hi', tag: null, mood: null })
    const e = s.set({ sessionId: 's-1', note: '', tag: null, mood: null }).entries
    expect(e).toHaveLength(1)
    expect(e[0]?.facts).toEqual(FACTS)
  })

  it('bounds the file: the oldest entries without a note go first', () => {
    const list = [
      entry({ sessionId: 'old-note', startedAt: '2026-01-01T00:00:00.000Z', note: 'keep me' }),
      entry({ sessionId: 'old-plain', startedAt: '2026-01-02T00:00:00.000Z' }),
      entry({ sessionId: 'new-plain', startedAt: '2026-01-03T00:00:00.000Z' })
    ]
    expect(boundEntries(list, 2).map((e) => e.sessionId)).toEqual(['old-note', 'new-plain'])
    expect(boundEntries(list, 1).map((e) => e.sessionId)).toEqual(['old-note'])
  })
})

describe('aging out of the 500-session history', () => {
  it('a noted session keeps a compact stub with game, date, duration and the note', () => {
    const s = svc()
    s.set({ sessionId: 's-1', note: 'new GPU driver', tag: null, mood: 3 })
    sessions = [] // the history cap dropped it
    const snap = s.snapshot()
    expect(snap.entries).toHaveLength(1)
    expect(snap.entries[0]).toMatchObject({ gameName: 'VALORANT', startedAt: '2026-10-12T18:00:00.000Z', durationMs: 3_600_000, note: 'new GPU driver' })
    const t = buildTimeline(EN, snap.entries, sessions, 'valorant')
    expect(t[0]).toMatchObject({ inHistory: false, note: 'new GPU driver', applied: null })
  })

  it('an aged-out session nobody wrote on leaves no stub, a running one stays', () => {
    const e1 = entry({ sessionId: 'gone' })
    const e2 = entry({ sessionId: 'running', endedAt: null, durationMs: 0, avgFps: null })
    const out = reconcileEntries([e1, e2], [], new Set(['running']))
    expect(out.map((e) => e.sessionId)).toEqual(['running'])
  })
})

describe('what changed since last time', () => {
  it('names each fact that differs and says nothing about one that could not be read', () => {
    const lines = diffFacts(EN, FACTS, { ...FACTS, driver: '32.0.15.7000', refreshHz: 165, powerPlan: null, boostPreset: 'Minimal', tweaks: ['Minimum processor state', 'Timer resolution'] })
    expect(lines).toContain('Graphics driver changed from 32.0.15.6094 to 32.0.15.7000.')
    expect(lines).toContain('Display refresh rate changed from 144 Hz to 165 Hz.')
    expect(lines).toContain('Boost preset changed from "Competitive" to "Minimal".')
    expect(lines).toContain('Boost switches turned on: Timer resolution.')
    expect(lines.some((l) => l.startsWith('Power plan'))).toBe(false)
    expect(diffFacts(EN, FACTS, FACTS)).toEqual([])
    expect(diffFacts(EN, null, FACTS)).toEqual([])
  })

  it('names what the app switched on differently', () => {
    const a = session().applied
    expect(diffApplied(EN, a, { ...a, boost: false, gamma: null })).toEqual(['Game boost was turned off.', 'The screen gamma preset was no longer used.'])
  })

  it('the timeline puts the lines on the later session of the same game only', () => {
    const s1 = session({ id: 'a', startedAt: '2026-10-10T10:00:00.000Z', endedAt: '2026-10-10T11:00:00.000Z' })
    const s2 = session({ id: 'b', startedAt: '2026-10-11T10:00:00.000Z', endedAt: '2026-10-11T11:00:00.000Z' })
    const other = session({ id: 'c', gameId: 'cs2', gameName: 'CS2', startedAt: '2026-10-11T12:00:00.000Z', endedAt: '2026-10-11T13:00:00.000Z' })
    const entries = [entry({ sessionId: 'a' }), entry({ sessionId: 'b', facts: { ...FACTS, driver: '99' } }), entry({ sessionId: 'c', gameId: 'cs2', facts: { ...FACTS, driver: '77' } })]
    const t = buildTimeline(EN, entries, [s1, s2, other])
    expect(t.map((i) => i.changes.length)).toEqual([0, 1, 0])
    expect(t[1]?.changes[0]).toMatch(/driver changed from 32\.0\.15\.6094 to 99/)
  })
})

describe('best, worst and weekly hours', () => {
  it('finds the best and worst by average FPS and what differed', () => {
    const mk = (id: string, day: number, fpsAvg: number, driver: string, over: Partial<SessionRecord> = {}): SessionRecord =>
      session({ id, startedAt: `2026-10-${day}T10:00:00.000Z`, endedAt: `2026-10-${day}T11:00:00.000Z`, summary: { ...(session().summary as NonNullable<SessionRecord['summary']>), avgFps: fpsAvg }, ...over })
    const ss = [mk('a', 10, 100, 'v1'), mk('b', 11, 200, 'v2'), mk('c', 12, 150, 'v2')]
    const entries = [entry({ sessionId: 'a', facts: { ...FACTS, driver: 'v1' } }), entry({ sessionId: 'b', facts: { ...FACTS, driver: 'v2' } }), entry({ sessionId: 'c', facts: { ...FACTS, driver: 'v2' } })]
    const bw = bestAndWorst(EN, buildTimeline(EN, entries, ss, 'valorant'))
    expect(bw?.best.sessionId).toBe('b')
    expect(bw?.worst.sessionId).toBe('a')
    expect(bw?.differed).toEqual(['Graphics driver changed from v1 to v2.'])
  })

  it('needs two runs with FPS', () => {
    expect(bestAndWorst(EN, buildTimeline(EN, [], [session()], 'valorant'))).toBeNull()
  })

  it('sums hours into the last weeks, oldest first', () => {
    const items = buildTimeline(EN, [], [session({ startedAt: '2026-10-12T18:00:00.000Z', durationMs: 5_400_000 })], 'valorant')
    const w = weeklyHours(items, Date.parse('2026-10-14T10:00:00Z'), 4)
    expect(w).toHaveLength(4)
    expect(w.reduce((s, x) => s + x.hours, 0)).toBe(1.5)
    expect(w[3]?.hours).toBe(1.5)
  })
})

describe('Markdown export', () => {
  it('masks the user name, paths and addresses and carries no program path', async () => {
    sessions = [session({ exe: 'C:\\Games\\secret-launcher.exe' })]
    const s = svc()
    s.set({ sessionId: 's-1', note: 'Bob moved saves to C:\\Users\\Bob\\Saves, mail bob@example.com', tag: 'D:\\x', mood: 2 })
    savePath = path.join(dir, 'out', 'diary.md')
    const p = await s.exportMarkdown(null)
    expect(p).toBe(savePath)
    const text = fs.readFileSync(savePath, 'utf8')
    expect(text).toContain('# Play diary')
    expect(text).toContain('## VALORANT')
    expect(text).not.toMatch(/Bob|bob@|C:\\|D:\\|secret-launcher/)
    expect(text).toContain('felt poor (2/5)')
  })

  it('cancelled save writes nothing', async () => {
    expect(await svc().exportMarkdown(null)).toBeNull()
  })

  it('pure builder escapes markup and lists changes', () => {
    const items = buildTimeline(EN, [entry({ note: '**bold** <b>' })], [], 'valorant')
    const md = diaryMarkdown(EN, items, (t) => t, Date.parse('2026-10-14T10:00:00Z'))
    expect(md).toContain('\\*\\*bold\\*\\*')
  })
})
