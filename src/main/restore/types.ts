/**
 * The small seam features use to tell the change journal what they are about to change.
 * A feature takes an optional `ChangeRecorder`; without one (tests, older call sites) it behaves
 * exactly as before. The feature's own restore record stays the source of truth: the journal only
 * writes down what happened.
 */
import type { JournalSource, Reversible } from '../../shared/restore'

export interface ChangeInput {
  source: JournalSource
  /** Plain English, one line: "Raised the priority of arc.exe". */
  what: string
  /** The thing changed; also how a feature's own restore finds this entry again. */
  target: string
  before: string
  after: string
  reversible: Reversible
  /** Meant to stay until the owner takes it back (a start-up toggle, DNS). */
  persistent?: boolean
  /** A fact the owner needs to undo just this entry. */
  ref?: Record<string, unknown>
  note?: string
}

export interface ChangeRecorder {
  /**
   * Write the entry BEFORE the change is made. Raises when the journal cannot be written: the
   * caller then does not make the change.
   */
  begin(change: ChangeInput): string
  /** The change was made. */
  applied(id: string, note?: string): void
  /** The change was attempted and failed (nothing, or not everything, was changed). */
  failed(id: string, error: string): void
  /** The change never happened and is not worth a line (Windows refused a protected program). */
  discard(id: string): void
  /**
   * The feature's own restore put `target` back (or tried to). Finds the newest entry still on
   * for this source and target; does nothing when there is none. Never raises: a restore must not
   * be blocked by the journal.
   */
  reverted(source: JournalSource, target: string, outcome: { ok: boolean; note?: string; error?: string }): void
  /** The same change was made again with another value (a gamma preset switched while on). */
  amended(source: JournalSource, target: string, patch: { what: string; after: string }): void
}

/** Does nothing: what a feature uses when no journal is attached. */
export const NO_RECORDER: ChangeRecorder = {
  begin: () => '',
  applied: () => undefined,
  failed: () => undefined,
  discard: () => undefined,
  reverted: () => undefined,
  amended: () => undefined
}
