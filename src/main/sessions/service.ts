/**
 * Play-session history. Wraps the tracker and sessions.json (own file, own version, atomic writes)
 * and answers the sessions:* IPC channels. The controller reports what happens to a game; this
 * class decides nothing about the games themselves.
 *
 * Nothing here talks to a network. The only way history leaves the file is the CSV export, which
 * writes where the user chose.
 */
import fs from 'node:fs'
import path from 'node:path'
import {
  createDefaultSessionsFile,
  MAX_SESSIONS,
  SESSIONS_FILE_VERSION,
  sessionsFileSchema,
  type ActiveSession,
  type Applied,
  type SessionRecord,
  type SessionSummary,
  type SessionsFile,
  type SessionsSnapshot
} from '../../shared/sessions'
import { sessionsToCsv } from '../../shared/sessions-logic'
import type { GameProfile } from '../../shared/schemas'
import { VersionedStore, type VersionedFileSpec } from '../versioned-store'
import { recoverSessions, SessionTracker } from './tracker'

/** Upgrade steps from older sessions.json versions. */
export const SESSIONS_MIGRATIONS: Record<number, (raw: unknown) => unknown> = {
  /** 1 -> 2: finished sessions gain a frame summary; the old ones have none. */
  1: (raw) => {
    const f = raw as { sessions?: unknown }
    if (!Array.isArray(f.sessions)) return raw
    return { ...(raw as object), version: 2, sessions: f.sessions.map((s: unknown) => ({ ...(s as object), summary: null })) }
  },
  // bottleneck: begin
  /** 2 -> 3: a frame summary may carry a bottleneck verdict; the old ones have none. */
  2: (raw) => {
    const f = raw as { sessions?: unknown }
    if (!Array.isArray(f.sessions)) return raw
    return {
      ...(raw as object),
      version: 3,
      sessions: f.sessions.map((s: unknown) => {
        const rec = s as { summary?: unknown }
        return rec.summary && typeof rec.summary === 'object' ? { ...rec, summary: { ...(rec.summary as object), bottleneck: null } } : rec
      })
    }
  }
  // bottleneck: end
}

export const SESSIONS_SPEC: VersionedFileSpec<SessionsFile> = {
  label: 'sessions.json',
  version: SESSIONS_FILE_VERSION,
  schema: sessionsFileSchema,
  migrations: SESSIONS_MIGRATIONS,
  createDefault: createDefaultSessionsFile
}

export interface SessionsDeps {
  filePath: string
  safeMode: boolean
  now: () => number
  newId: () => string
  /** Tell the page the history changed. */
  emit: (snapshot: SessionsSnapshot) => void
  /** Ask where to save (null = cancelled). Raises in safe mode unless the probe hook is set. */
  chooseExportPath: (defaultName: string) => Promise<string | null>
}

/** How often the heartbeat is written while a game runs: what a crash can lose is at most this. */
export const HEARTBEAT_MS = 60_000

export class SessionsService {
  private readonly store: VersionedStore<SessionsFile>
  private readonly tracker: SessionTracker

  constructor(private readonly d: SessionsDeps) {
    this.store = VersionedStore.open(d.filePath, SESSIONS_SPEC)
    this.tracker = new SessionTracker({ now: d.now, newId: d.newId })
  }

  get loadError(): string | null {
    return this.store.loadError
  }

  snapshot(): SessionsSnapshot {
    const file = this.store.get()
    return {
      sessions: [...file.sessions].reverse(),
      active: this.tracker.list(),
      loadError: this.store.loadError,
      max: MAX_SESSIONS,
      safeMode: this.d.safeMode
    }
  }

  private persist(finished: readonly SessionRecord[] = []): void {
    this.store.update((f) => ({ ...f, sessions: [...f.sessions, ...finished].slice(-MAX_SESSIONS), active: this.tracker.list() }))
    this.d.emit(this.snapshot())
  }

  /**
   * Startup: close what a crash left behind, "recovered at next start". `notes` say what the
   * start itself put back; `problems` are errors from that.
   */
  recoverOnStartup(notes: readonly string[], problems: readonly string[]): SessionRecord[] {
    const leftover: ActiveSession[] = this.store.get().active
    if (leftover.length === 0) return []
    const closed = recoverSessions(leftover, notes, problems)
    this.tracker.load([])
    this.persist(closed)
    return closed
  }

  /** A configured game started. `applied` is what is on right now. */
  gameStarted(game: GameProfile, applied: Applied): void {
    if (!this.tracker.start({ gameId: game.id, gameName: game.name, exe: game.exe }, applied)) return
    this.persist()
  }

  /** What is on changed while the game runs (bypass or boost started later, a hotkey ...). */
  gameApplied(game: GameProfile, applied: Applied): void {
    if (this.tracker.noteApplied(game.id, applied)) this.persist()
  }

  gameExited(game: GameProfile, applied: Applied, problems: readonly string[], summary: SessionSummary | null = null, notes: readonly string[] = []): void {
    this.tracker.noteApplied(game.id, applied)
    const rec = this.tracker.end(game.id, 'game-exited', problems, undefined, notes, summary) // acgate: notes (the gate's lines)
    if (rec) this.persist([rec])
  }

  /** The app is quitting: every running game's session ends here, after everything was restored. */
  shutdown(problems: readonly string[], summaryFor?: (exe: string) => SessionSummary | null): void {
    const closed = this.tracker.endAll('app-quit', problems, summaryFor)
    if (closed.length > 0) this.persist(closed)
  }

  /** Called about once a minute: writes the heartbeat while a game runs. */
  tick(): void {
    if (this.tracker.heartbeat()) this.persist()
  }

  clear(): SessionsSnapshot {
    this.store.update((f) => ({ ...f, sessions: [] }))
    this.d.emit(this.snapshot())
    return this.snapshot()
  }

  resetBroken(): SessionsSnapshot {
    this.store.resetBroken()
    this.d.emit(this.snapshot())
    return this.snapshot()
  }

  /** Write the history (oldest first) as CSV where the user chose. Resolves to the path, or null when cancelled. */
  async exportCsv(): Promise<string | null> {
    const file = this.store.get()
    const target = await this.d.chooseExportPath('game-sessions.csv')
    if (target === null) return null
    const tmp = `${target}.${process.pid}.tmp`
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(tmp, sessionsToCsv(file.sessions), 'utf8')
    fs.renameSync(tmp, target)
    return target
  }
}
