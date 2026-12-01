/**
 * Boost "Quick test": the shapes the Boost page and the main process exchange. The test switches
 * the advanced boost off and on in short parts of ONE play session and says whether it helped in
 * that session. The schedule, the statistics and the decisions are in src/main/boost2/quick-logic.ts.
 *
 * Nothing is stored on disk: the result lives until the app ends or the next test.
 */

export type QuickArm = 'off' | 'on'

export type QuickOutcome = 'better' | 'worse' | 'no-clear-difference' | 'not-enough' | 'ended'

/** What the test did to the boost at its end. */
export type QuickAction =
  /** The boost was turned off for this game (put back now and/or "apply when the game starts" switched off). */
  | 'turned-off'
  /** No clear difference: the page offers "Turn boost off for this game". */
  | 'offer-off'
  /** Left as it is (better: kept on; not enough data or ended: put back as it was before). */
  | 'none'

export interface QuickProgress {
  /** 1-based. */
  part: number
  parts: number
  arm: QuickArm
  phase: 'switching' | 'settling' | 'measuring'
  secondsLeftInPart: number
  secondsLeftTotal: number
  /** Usable 10 second blocks measured so far in this test. */
  blocks: number
}

export interface QuickResult {
  gameId: string
  gameName: string
  outcome: QuickOutcome
  /** The one plain sentence. */
  sentence: string
  /** What was done about it ("so the boost was turned off ..."), or null. */
  actionText: string | null
  action: QuickAction
  /** "Undo" is offered (the boost was turned off by the test or by the offer button). */
  canUndo: boolean
  /** The honesty note: one session, Auto-tune for proof per tweak. Null for a test that ended early. */
  caveat: string | null
  /** A step at the end that failed (put back, apply, saving the setting), in plain words. */
  problems: string[]
}

export interface QuickSnapshot {
  gameId: string
  /** The Quick test button is enabled. */
  canStart: boolean
  /** Why it is not, in plain words (null when it is). */
  blocked: string | null
  /** The test running for THIS game, or null. */
  progress: QuickProgress | null
  /** The last result for this game in this app run, or null. */
  result: QuickResult | null
}
