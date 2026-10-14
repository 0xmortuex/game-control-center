/**
 * The session state machine. Pure: no files, no timers, no Electron; the clock and the id source
 * are passed in so tests use a fake clock.
 *
 * - One active session per game id; two different games can run at once. Starting a game that
 *   is already active changes nothing.
 * - `lastSeenAt` only ever moves forward (heartbeat), starting at the start time. When a session
 *   ends, its end is the later of "now" and `lastSeenAt`: if the PC clock was set back while the
 *   game ran, the duration is what was seen up to that point and the record carries a clock warning
 *   instead of a negative or invented length.
 * - A session left in the file by a crash is closed at its `lastSeenAt` as "recovered".
 */
import type { LagIncident } from '../../shared/lag' // lag
import { MAX_PROBLEMS, emptyApplied, type ActiveSession, type Applied, type SessionRecord, type SessionSummary } from '../../shared/sessions'

export interface GameRef {
  gameId: string
  gameName: string
  exe: string
}

export interface TrackerDeps {
  /** Milliseconds since the epoch (Date.now). */
  now: () => number
  newId: () => string
}

export function mergeApplied(a: Applied, b: Applied): Applied {
  return {
    bypass: a.bypass ?? b.bypass,
    boost: a.boost || b.boost,
    gamma: a.gamma ?? b.gamma,
    crosshair: a.crosshair || b.crosshair,
    overlay: a.overlay || b.overlay
  }
}

function clip(items: readonly string[]): string[] {
  return items.slice(0, MAX_PROBLEMS).map((t) => (t.length > 300 ? `${t.slice(0, 297)}...` : t))
}

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

export class SessionTracker {
  private readonly active = new Map<string, ActiveSession>()

  constructor(private readonly d: TrackerDeps) {}

  /** Load what the file said was running (after `recover` has dealt with it, normally nothing). */
  load(list: readonly ActiveSession[]): void {
    this.active.clear()
    for (const s of list) this.active.set(s.gameId, s)
  }

  list(): ActiveSession[] {
    return [...this.active.values()]
  }

  has(gameId: string): boolean {
    return this.active.has(gameId)
  }

  /** Start a session. Returns false (and changes nothing) when this game already has one. */
  start(game: GameRef, applied: Applied = emptyApplied()): boolean {
    if (this.active.has(game.gameId)) return false
    const at = iso(this.d.now())
    this.active.set(game.gameId, { id: this.d.newId(), gameId: game.gameId, gameName: game.gameName, exe: game.exe, startedAt: at, lastSeenAt: at, applied })
    return true
  }

  /** Add to what was seen to be on. Returns true when something new was added. */
  noteApplied(gameId: string, applied: Applied): boolean {
    const s = this.active.get(gameId)
    if (!s) return false
    const merged = mergeApplied(s.applied, applied)
    if (JSON.stringify(merged) === JSON.stringify(s.applied)) return false
    this.active.set(gameId, { ...s, applied: merged })
    return true
  }

  /** Move every active session's `lastSeenAt` forward to now (never backwards). Returns true when any moved. */
  heartbeat(): boolean {
    const now = this.d.now()
    let moved = false
    for (const [id, s] of this.active) {
      if (now > Date.parse(s.lastSeenAt)) {
        this.active.set(id, { ...s, lastSeenAt: iso(now) })
        moved = true
      }
    }
    return moved
  }

  /**
   * Close a game's session. `problems` are the restore steps that failed; none = restored cleanly.
   * Returns null when the game had no active session.
   */
  end(gameId: string, reason: 'game-exited' | 'app-quit', problems: readonly string[], applied?: Applied, notes: readonly string[] = [], summary: SessionSummary | null = null, incidents: readonly LagIncident[] = []): SessionRecord | null {
    const s = this.active.get(gameId)
    if (!s) return null
    this.active.delete(gameId)
    const now = this.d.now()
    const start = Date.parse(s.startedAt)
    const seen = Date.parse(s.lastSeenAt)
    const endMs = Math.max(now, seen)
    return {
      id: s.id,
      gameId: s.gameId,
      gameName: s.gameName,
      exe: s.exe,
      startedAt: s.startedAt,
      endedAt: iso(endMs),
      durationMs: Math.max(0, endMs - start),
      applied: applied ? mergeApplied(s.applied, applied) : s.applied,
      restore: problems.length > 0 ? 'problems' : 'clean',
      endReason: reason,
      problems: clip(problems),
      notes: clip(notes),
      clockWarning: now < seen,
      summary,
      ...(incidents.length > 0 ? { incidents: [...incidents] } : {}) // lag
    }
  }

  /** Close every active session (the app is quitting). */
  endAll(reason: 'app-quit', problems: readonly string[], summaryFor?: (exe: string) => SessionSummary | null, incidentsFor?: (gameId: string) => LagIncident[]): SessionRecord[] {
    const out: SessionRecord[] = []
    for (const [id, active] of [...this.active.entries()]) {
      const r = this.end(id, reason, problems, undefined, [], summaryFor?.(active.exe) ?? null, incidentsFor?.(active.gameId) ?? [])
      if (r) out.push(r)
    }
    return out
  }
}

/**
 * Close sessions a crash left behind: ended at their last heartbeat, marked "recovered".
 * `notes` say what the next start put back (gamma, boost); `problems` are restore errors from it.
 */
export function recoverSessions(leftover: readonly ActiveSession[], notes: readonly string[], problems: readonly string[]): SessionRecord[] {
  return leftover.map((s) => {
    const start = Date.parse(s.startedAt)
    const seen = Math.max(Date.parse(s.lastSeenAt), start)
    return {
      id: s.id,
      gameId: s.gameId,
      gameName: s.gameName,
      exe: s.exe,
      startedAt: s.startedAt,
      endedAt: iso(seen),
      durationMs: seen - start,
      applied: s.applied,
      restore: 'recovered',
      endReason: 'recovered',
      problems: clip(problems),
      notes: clip(notes),
      clockWarning: false,
      summary: null
    }
  })
}
