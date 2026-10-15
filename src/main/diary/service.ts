/**
 * Play Diary service: diary.json (own file, own version, atomic writes) next to the history.
 * It decides nothing about games. Nothing here talks to a network; the only way text leaves is
 * the Markdown file the person chooses to save, masked.
 */
import fs from 'node:fs'
import path from 'node:path'
import {
  boundEntries,
  buildTimeline,
  cleanNote,
  cleanTag,
  createDefaultDiaryFile,
  diaryFileSchema,
  diaryMarkdown,
  DIARY_FILE,
  DIARY_FILE_VERSION,
  hasUserPart,
  MAX_DIARY_ENTRIES,
  reconcileEntries,
  type DiaryEdit,
  type DiaryEntry,
  type DiaryFacts,
  type DiaryFile,
  type DiarySnapshot
} from '../../shared/diary'
import type { SessionRecord } from '../../shared/sessions'
import { VersionedStore, type VersionedFileSpec } from '../versioned-store'

// diary: begin

export const DIARY_SPEC: VersionedFileSpec<DiaryFile> = {
  label: DIARY_FILE,
  version: DIARY_FILE_VERSION,
  schema: diaryFileSchema,
  migrations: {},
  createDefault: createDefaultDiaryFile
}

export interface DiaryDeps {
  filePath: string
  now: () => number
  /** Finished sessions (any order). */
  sessions: () => readonly SessionRecord[]
  /** Ids of sessions that are running now. */
  activeIds: () => readonly string[]
  /** The Doctor's redactor: user name, profile folder, computer name, e-mail, tokens. */
  redact: (text: string) => string
  /** Ask where to save (null = cancelled). Raises in safe mode unless the probe hook is set. */
  chooseExportPath: (defaultName: string) => Promise<string | null>
}

export class DiaryService {
  private readonly store: VersionedStore<DiaryFile>

  constructor(private readonly d: DiaryDeps) {
    this.store = VersionedStore.open(d.filePath, DIARY_SPEC)
  }

  get loadError(): string | null {
    return this.store.loadError
  }

  /** Copies each finished session's numbers in and lets go of stubs nobody wrote on; writes only when something changed. */
  private reconciled(): DiaryFile {
    const file = this.store.get()
    if (this.store.loadError) return file
    const entries = reconcileEntries(file.entries, this.d.sessions(), new Set(this.d.activeIds()))
    if (JSON.stringify(entries) === JSON.stringify(file.entries)) return file
    return this.store.update((f) => ({ ...f, entries }))
  }

  snapshot(): DiarySnapshot {
    return { entries: this.reconciled().entries, loadError: this.store.loadError, max: MAX_DIARY_ENTRIES }
  }

  /** Called once when a session starts: what was read then (driver, refresh rate, power plan, boost preset). */
  recordFacts(session: { sessionId: string; gameId: string; gameName: string; startedAt: string }, facts: DiaryFacts): void {
    this.store.update((f) => {
      const existing = f.entries.find((e) => e.sessionId === session.sessionId)
      if (existing) return { ...f, entries: f.entries.map((e) => (e === existing ? { ...e, facts } : e)) }
      const entry: DiaryEntry = {
        sessionId: session.sessionId,
        gameId: session.gameId,
        gameName: session.gameName,
        startedAt: session.startedAt,
        endedAt: null,
        durationMs: 0,
        avgFps: null,
        low1Fps: null,
        facts,
        note: '',
        tag: null,
        mood: null
      }
      return { ...f, entries: boundEntries([...f.entries, entry]) }
    })
  }

  /** Set the person's note, tag and feel for one session. Raises when the session is neither in the history nor in the diary. */
  set(edit: DiaryEdit): DiarySnapshot {
    const note = cleanNote(edit.note)
    const tag = cleanTag(edit.tag)
    const s = this.d.sessions().find((x) => x.id === edit.sessionId)
    this.store.update((f) => {
      const existing = f.entries.find((e) => e.sessionId === edit.sessionId)
      if (!existing && !s) throw new Error('That session is not in the history any more, so there is nothing to attach a note to.')
      const base: DiaryEntry =
        existing ??
        ({
          sessionId: edit.sessionId,
          gameId: (s as SessionRecord).gameId,
          gameName: (s as SessionRecord).gameName,
          startedAt: (s as SessionRecord).startedAt,
          endedAt: (s as SessionRecord).endedAt,
          durationMs: (s as SessionRecord).durationMs,
          avgFps: s?.summary?.avgFps ?? null,
          low1Fps: s?.summary?.low1Fps ?? null,
          facts: null,
          note: '',
          tag: null,
          mood: null
        } satisfies DiaryEntry)
      const next: DiaryEntry = { ...base, note, tag, mood: edit.mood }
      const rest = f.entries.filter((e) => e.sessionId !== edit.sessionId)
      // Nothing written and no start facts: there is nothing worth a row.
      if (!hasUserPart(next) && next.facts === null) return { ...f, entries: rest }
      return { ...f, entries: boundEntries([...rest, next]) }
    })
    return this.snapshot()
  }

  resetBroken(): DiarySnapshot {
    this.store.resetBroken()
    return this.snapshot()
  }

  /** Markdown for one game (or all), saved where the person chose. The path, or null when cancelled. */
  async exportMarkdown(gameId: string | null): Promise<string | null> {
    const entries = this.snapshot().entries
    const items = buildTimeline(entries, this.d.sessions(), gameId)
    const target = await this.d.chooseExportPath('play-diary.md')
    if (target === null) return null
    const text = diaryMarkdown(items, this.d.redact, this.d.now())
    const tmp = `${target}.${process.pid}.tmp`
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(tmp, text, 'utf8')
    fs.renameSync(tmp, target)
    return target
  }
}

// diary: end
