/**
 * journal.json: the change journal. Append-before-change, bounded, never rewritten by anything
 * but this class. A missing file is an empty journal (older installs start empty).
 */
import {
  JOURNAL_FILE_VERSION,
  JOURNAL_MAX_BYTES,
  JOURNAL_MAX_ENTRIES,
  journalFileSchema,
  type JournalEntry,
  type JournalFile
} from '../../shared/restore'
import { VersionedStore, type VersionedFileSpec } from '../versioned-store'
import type { ChangeInput, ChangeRecorder } from './types'
import { t } from '../i18n'

export const JOURNAL_SPEC: VersionedFileSpec<JournalFile> = {
  label: 'journal.json',
  version: JOURNAL_FILE_VERSION,
  schema: journalFileSchema,
  migrations: {},
  createDefault: () => ({ version: JOURNAL_FILE_VERSION, entries: [], compacted: 0 })
}

export interface JournalDeps {
  filePath: string
  now: () => Date
  newId: () => string
  /** The game session the app is in right now, if any. */
  context: () => { sessionId: string; gameName: string } | null
  /** A journal write failed during a restore (which must not be blocked). Logged, never hidden. */
  onProblem: (line: string) => void
  // blackbox: begin (PC Black Box listens; it never changes what the journal does)
  observe?: (o: { type: 'applied' | 'restored' | 'restore-failed'; entry: JournalEntry }) => void
  // blackbox: end
  maxEntries?: number
  maxBytes?: number
}

/** Entries that are still on count as unsettled: compaction never drops them. */
function isSettled(e: JournalEntry): boolean {
  return e.status === 'restored' || (e.status === 'failed' && e.failedAt === 'apply')
}

/** Drop the oldest settled entries until the file fits. Returns how many were dropped. */
export function compact(file: JournalFile, maxEntries: number, maxBytes: number): JournalFile {
  let entries = file.entries
  let dropped = 0
  const size = (): number => Buffer.byteLength(JSON.stringify({ ...file, entries }, null, 2), 'utf8')
  while (entries.length > maxEntries || size() > maxBytes) {
    const i = entries.findIndex(isSettled)
    if (i < 0) break
    // Whole batches at once when far over, so a big journal does not re-measure 2 MB per entry.
    const over = Math.max(1, Math.min(entries.length - maxEntries, 50))
    let removed = 0
    entries = entries.filter((e, idx) => {
      if (removed < over && idx >= i && isSettled(e)) {
        removed++
        return false
      }
      return true
    })
    dropped += removed
  }
  return { ...file, entries, compacted: file.compacted + dropped }
}

export class ChangeJournal implements ChangeRecorder {
  private readonly store: VersionedStore<JournalFile>

  constructor(private readonly d: JournalDeps) {
    this.store = VersionedStore.open(d.filePath, JOURNAL_SPEC)
  }

  get loadError(): string | null {
    return this.store.loadError
  }

  get file(): JournalFile {
    return this.store.get()
  }

  entries(): JournalEntry[] {
    return this.store.get().entries
  }

  find(id: string): JournalEntry | undefined {
    return this.store.get().entries.find((e) => e.id === id)
  }

  resetBroken(): string {
    return this.store.resetBroken()
  }

  private write(change: (f: JournalFile) => JournalFile): void {
    const max = this.d.maxEntries ?? JOURNAL_MAX_ENTRIES
    const bytes = this.d.maxBytes ?? JOURNAL_MAX_BYTES
    this.store.update((f) => compact(change(f), max, bytes))
  }

  private patch(id: string, change: (e: JournalEntry) => JournalEntry): void {
    this.write((f) => ({ ...f, entries: f.entries.map((e) => (e.id === id ? change(e) : e)) }))
  }

  begin(c: ChangeInput): string {
    const ctx = this.d.context()
    const id = this.d.newId()
    const entry: JournalEntry = {
      id,
      at: this.d.now().toISOString(),
      source: c.source,
      what: c.what,
      target: c.target,
      before: c.before,
      after: c.after,
      reversible: c.reversible,
      persistent: c.persistent ?? false,
      status: 'pending',
      ...(ctx ? { sessionId: ctx.sessionId, gameName: ctx.gameName } : {}),
      ...(c.note ? { note: c.note } : {}),
      ...(c.ref ? { ref: c.ref } : {})
    }
    this.write((f) => ({ ...f, entries: [...f.entries, entry] }))
    return id
  }

  applied(id: string, note?: string): void {
    this.patch(id, (e) => ({ ...e, status: e.persistent ? 'persistent' : 'applied', ...(note ? { note } : {}) }))
    this.tell('applied', id) // blackbox
  }

  // blackbox: begin
  /** Tell the observer (a failure is logged and never blocks the journal or the change). */
  private tell(type: 'applied' | 'restored' | 'restore-failed', id: string): void {
    if (!this.d.observe) return
    try {
      const entry = this.find(id)
      if (entry) this.d.observe({ type, entry })
    } catch (err) {
      this.d.onProblem(`restore journal: the observer failed: ${(err as Error).message}`)
    }
  }
  // blackbox: end

  failed(id: string, error: string): void {
    this.patch(id, (e) => ({ ...e, status: 'failed', failedAt: 'apply', note: error.slice(0, 600), settledAt: this.d.now().toISOString() }))
  }

  discard(id: string): void {
    this.write((f) => ({ ...f, entries: f.entries.filter((e) => e.id !== id) }))
  }

  private newestOn(source: string, target: string): JournalEntry | undefined {
    const entries = this.store.get().entries
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i] as JournalEntry
      if (e.source !== source || e.target !== target) continue
      if (e.status === 'pending' || e.status === 'applied' || e.status === 'persistent' || (e.status === 'failed' && e.failedAt === 'restore')) return e
    }
    return undefined
  }

  reverted(source: JournalEntry['source'], target: string, outcome: { ok: boolean; note?: string; error?: string }): void {
    try {
      const e = this.newestOn(source, target)
      if (!e) return
      const at = this.d.now().toISOString()
      if (outcome.ok) {
        this.patch(e.id, (x) => {
          const { failedAt: _drop, ...rest } = x
          void _drop
          return { ...rest, status: 'restored', settledAt: at, ...(outcome.note ? { note: outcome.note } : {}) }
        })
        this.tell('restored', e.id) // blackbox
      } else {
        this.patch(e.id, (x) => ({ ...x, status: 'failed', failedAt: 'restore', settledAt: at, note: (outcome.error ?? t('doctor.restoreMain.putBackFailed')).slice(0, 600) }))
        this.tell('restore-failed', e.id) // blackbox
      }
    } catch (err) {
      this.d.onProblem(`restore journal: could not record that ${target} was put back: ${(err as Error).message}`)
    }
  }

  amended(source: JournalEntry['source'], target: string, patch: { what: string; after: string }): void {
    try {
      const e = this.newestOn(source, target)
      if (!e) return
      this.patch(e.id, (x) => ({ ...x, what: patch.what, after: patch.after }))
    } catch (err) {
      this.d.onProblem(`restore journal: could not update the entry for ${target}: ${(err as Error).message}`)
    }
  }

  /** Set the status of an entry after the service decided it (undo done, crash resolved). */
  settle(id: string, change: Partial<Pick<JournalEntry, 'status' | 'note' | 'failedAt' | 'settledAt' | 'what'>>): void {
    this.patch(id, (e) => {
      const next = { ...e, ...change }
      if (change.status !== undefined && change.failedAt === undefined && change.status !== 'failed') delete next.failedAt
      return next
    })
    // blackbox: begin (an undo from the History tab settles through here)
    if (change.status === 'restored') this.tell('restored', id)
    else if (change.status === 'failed' && change.failedAt === 'restore') this.tell('restore-failed', id)
    // blackbox: end
  }
}
