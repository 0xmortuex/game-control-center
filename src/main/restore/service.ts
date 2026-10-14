/**
 * The unifying layer: reads the journal, and undoes entries THROUGH the feature that made the
 * change (its own restore function), never by writing registry values itself. An undo is refused
 * with a plain reason when the value now is no longer what the app set, unless the person chose
 * "restore anyway" for that entry.
 */
import {
  isUndoable,
  journalReportLines,
  type JournalEntry,
  type JournalSource,
  type PutBackItem,
  type PutBackPreview,
  type RestoreSnapshot,
  type ThreeWay,
  type UndoBatchResult,
  type UndoOutcome
} from '../../shared/restore'
import type { ChangeJournal } from './journal'

/** What one feature gives the restore layer. All of it goes through the feature's own code. */
export interface RestoreOwner {
  source: JournalSource
  /**
   * The value now, worded exactly like the entry's before / after. null when it cannot be read.
   * May raise; the reason is shown.
   */
  current(entry: JournalEntry): Promise<string | null>
  /**
   * Does the feature's own restore record still list this change? null when the feature keeps no
   * record. Used at start-up to settle entries whose outcome was never written.
   */
  hasRecord?(entry: JournalEntry): Promise<boolean | null>
  /** Put it back with the feature's own restore function. Raises with a plain reason when it cannot. */
  undo(entry: JournalEntry): Promise<void>
}

export interface RestoreServiceDeps {
  journal: ChangeJournal
  now: () => Date
  safeMode: boolean
  log: (line: string) => void
}

const msg = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export class RestoreService {
  private readonly owners = new Map<JournalSource, RestoreOwner>()
  /** Games running now, oldest first: the last one is the session new changes belong to. */
  private readonly sessions: { gameId: string; sessionId: string; gameName: string }[] = []
  private seq = 0
  private busy = false

  constructor(private readonly d: RestoreServiceDeps) {}

  register(owner: RestoreOwner): void {
    this.owners.set(owner.source, owner)
  }

  // ---- the session a change belongs to ---------------------------------------------------------------

  gameStarted(game: { id: string; name: string }): void {
    const sessionId = `g-${this.d.now().getTime().toString(36)}-${(this.seq++).toString(36)}`
    this.sessions.push({ gameId: game.id, sessionId, gameName: game.name })
  }

  gameExited(game: { id: string }): void {
    const i = this.sessions.findIndex((s) => s.gameId === game.id)
    if (i >= 0) this.sessions.splice(i, 1)
  }

  context(): { sessionId: string; gameName: string } | null {
    const s = this.sessions[this.sessions.length - 1]
    return s ? { sessionId: s.sessionId, gameName: s.gameName } : null
  }

  // ---- reading ------------------------------------------------------------------------------------------

  snapshot(): RestoreSnapshot {
    const f = this.d.journal.file
    return { entries: [...f.entries].reverse(), compacted: f.compacted, problem: this.d.journal.loadError, safeMode: this.d.safeMode }
  }

  /** The three values for one entry. Reads the live value through the owner. */
  async inspect(entryId: string): Promise<ThreeWay> {
    const e = this.entry(entryId)
    return this.threeWay(e)
  }

  private entry(id: string): JournalEntry {
    const e = this.d.journal.find(id)
    if (!e) throw new Error('That change is not in the history any more.')
    return e
  }

  private async threeWay(e: JournalEntry): Promise<ThreeWay> {
    const owner = this.owners.get(e.source)
    let now: string | null = null
    let readProblem: string | undefined
    if (!owner) readProblem = `${e.source} is not available in this run, so its current value cannot be read.`
    else {
      try {
        now = await owner.current(e)
        if (now === null) readProblem = 'The current value could not be read.'
      } catch (err) {
        readProblem = msg(err)
      }
    }
    return {
      before: e.before,
      now,
      after: e.after,
      stillApplied: now !== null && now === e.after,
      alreadyBack: now !== null && now === e.before,
      ...(readProblem ? { readProblem } : {})
    }
  }

  // ---- undo ----------------------------------------------------------------------------------------------

  /** Undo one entry. `force` = "restore anyway" although the value is no longer what the app set. */
  async undoOne(entryId: string, opts: { force: boolean } = { force: false }): Promise<UndoOutcome> {
    const e = this.entry(entryId)
    if (!isUndoable(e)) {
      return { entryId, result: 'not-active', reason: e.status === 'restored' ? 'This change was already put back.' : e.status === 'pending' ? 'This change was never confirmed, so there is nothing to undo yet.' : 'This change did not happen, so there is nothing to undo.', state: null }
    }
    if (e.reversible === 'no') {
      return { entryId, result: 'cannot', reason: e.note ?? 'The app cannot put this back by itself; it was a one-way change.', state: null }
    }
    const owner = this.owners.get(e.source)
    if (!owner) {
      return { entryId, result: 'failed', reason: `${e.source} is not available in this run, so it cannot be put back from here.`, state: null }
    }
    const state = await this.threeWay(e)
    if (state.alreadyBack) {
      this.d.journal.settle(e.id, { status: 'restored', settledAt: this.d.now().toISOString(), note: 'It was already as it was before; nothing needed doing.' })
      return { entryId, result: 'already-back', reason: 'It is already as it was before.', state }
    }
    if (!state.stillApplied && !opts.force) {
      const why = state.now === null
        ? `The current value could not be read (${state.readProblem ?? 'unknown'}), so the app cannot tell whether it is still what it set.`
        : `It is now "${state.now}", not "${e.after}" that the app set: something else changed it since.`
      return { entryId, result: 'refused', reason: why, state }
    }
    try {
      await owner.undo(e)
    } catch (err) {
      this.markRestoreFailed(e.id, msg(err))
      return { entryId, result: 'failed', reason: msg(err), state }
    }
    // The owner's own restore path normally settles the entry through `reverted`; make sure it is settled.
    const after = this.d.journal.find(e.id)
    if (after && after.status !== 'restored') {
      this.d.journal.settle(e.id, { status: 'restored', settledAt: this.d.now().toISOString() })
    }
    this.d.log(`restore: put back "${e.what}"`)
    return { entryId, result: 'restored', reason: null, state }
  }

  private markRestoreFailed(id: string, error: string): void {
    this.d.journal.settle(id, { status: 'failed', failedAt: 'restore', settledAt: this.d.now().toISOString(), note: error.slice(0, 600) })
  }

  /** Undo several entries, newest first, each on its own: one failure does not stop the rest. */
  async undoMany(ids: readonly string[], opts: { force: boolean } = { force: false }): Promise<UndoBatchResult> {
    if (this.busy) throw new Error('Another undo is still running.')
    this.busy = true
    try {
      const wanted = new Set(ids)
      const ordered = this.d.journal.entries().filter((e) => wanted.has(e.id)).reverse()
      const outcomes: UndoOutcome[] = []
      for (const e of ordered) outcomes.push(await this.undoOne(e.id, opts))
      return this.summarise(outcomes)
    } finally {
      this.busy = false
    }
  }

  private summarise(outcomes: UndoOutcome[]): UndoBatchResult {
    const restored = outcomes.filter((o) => o.result === 'restored' || o.result === 'already-back').length
    const failed = outcomes.filter((o) => o.result === 'failed').length
    return { outcomes, restored, failed, skipped: outcomes.length - restored - failed, snapshot: this.snapshot() }
  }

  // ---- "Put my PC back" ---------------------------------------------------------------------------------------

  async previewPutBack(): Promise<PutBackPreview> {
    const items: PutBackItem[] = []
    for (const e of [...this.d.journal.entries()].reverse()) {
      if (!isUndoable(e)) continue
      items.push(await this.verdictFor(e))
    }
    return {
      items,
      willRestore: items.filter((i) => i.verdict === 'will-restore').length,
      cannot: items.filter((i) => i.verdict === 'cannot-undo').length,
      changedSince: items.filter((i) => i.verdict === 'changed-since' || i.verdict === 'unreadable').length
    }
  }

  private async verdictFor(e: JournalEntry): Promise<PutBackItem> {
    const base = { entryId: e.id, what: e.what, source: e.source }
    if (e.reversible === 'no') {
      return { ...base, verdict: 'cannot-undo', reason: e.note ?? 'A one-way change: the app cannot put this back.', state: null }
    }
    if (!this.owners.has(e.source)) {
      return { ...base, verdict: 'cannot-undo', reason: `${e.source} is not available in this run.`, state: null }
    }
    const state = await this.threeWay(e)
    if (state.alreadyBack) return { ...base, verdict: 'already-back', reason: 'Already as it was.', state }
    if (state.stillApplied) {
      return { ...base, verdict: 'will-restore', reason: e.reversible === 'partly' ? 'Will be put back (not everything about it can be undone).' : 'Will be put back.', state }
    }
    if (state.now === null) return { ...base, verdict: 'unreadable', reason: `The current value could not be read (${state.readProblem ?? 'unknown'}).`, state }
    return { ...base, verdict: 'changed-since', reason: `It is now "${state.now}", not "${e.after}" that the app set. Left alone unless you restore it by itself.`, state }
  }

  /** Restore everything still applied that is safe to restore. Entries that changed since are left alone. */
  async putBack(): Promise<UndoBatchResult> {
    const preview = await this.previewPutBack()
    const ids = preview.items.filter((i) => i.verdict === 'will-restore' || i.verdict === 'already-back').map((i) => i.entryId)
    const batch = await this.undoMany(ids)
    // The ones that were never attempted are reported too, so the page can say what was left and why.
    const left: UndoOutcome[] = preview.items
      .filter((i) => !ids.includes(i.entryId))
      .map((i) => ({
        entryId: i.entryId,
        result: i.verdict === 'cannot-undo' ? ('cannot' as const) : ('refused' as const),
        reason: i.reason,
        state: i.state
      }))
    return this.summarise([...batch.outcomes, ...left])
  }

  // ---- after a crash ------------------------------------------------------------------------------------------

  /**
   * Entries still "pending" were written before the change and the app never learned how it went.
   * Ask the owner's own record; fall back to comparing the value now with before / after.
   */
  async resolvePending(): Promise<string[]> {
    const notes: string[] = []
    for (const e of [...this.d.journal.entries()].filter((x) => x.status === 'pending')) {
      const owner = this.owners.get(e.source)
      const at = this.d.now().toISOString()
      let record: boolean | null = null
      let now: string | null = null
      if (owner) {
        try {
          record = (await owner.hasRecord?.(e)) ?? null
        } catch {
          record = null
        }
        try {
          now = await owner.current(e)
        } catch {
          now = null
        }
      }
      if (record === true || (record === null && now !== null && now === e.after)) {
        this.d.journal.settle(e.id, { status: e.persistent ? 'persistent' : 'applied', note: 'The app stopped before it wrote down how this went; its own restore record still lists it.' })
        notes.push(`${e.what}: still applied (confirmed from the restore record).`)
      } else if (now !== null && now === e.before) {
        this.d.journal.settle(e.id, { status: 'failed', failedAt: 'apply', settledAt: at, note: 'The app stopped before this change was made, so nothing was changed.' })
      } else if (record === false && now !== null && now === e.after) {
        this.d.journal.settle(e.id, { status: 'applied', note: 'The value is as the app set it, but the app\'s own restore record no longer lists it.' })
        notes.push(`${e.what}: applied, but no restore record lists it any more.`)
      } else {
        this.d.journal.settle(e.id, { status: 'failed', failedAt: 'apply', settledAt: at, note: 'The app stopped while making this change and its state could not be confirmed. Check it by hand.' })
        notes.push(`${e.what}: the outcome could not be confirmed.`)
      }
    }
    return notes
  }

  // ---- reporting ----------------------------------------------------------------------------------------------

  reportLines(): string[] {
    const f = this.d.journal.file
    return journalReportLines(f.entries, f.compacted)
  }
}
