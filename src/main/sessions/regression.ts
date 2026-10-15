/**
 * Gathers what the "What changed?" analysis needs from the app's stores and runs it. Read only:
 * nothing here writes a file or starts a timer. A store that cannot be read raises; the page shows
 * the reason instead of an analysis that quietly leaves a store out.
 */
import { MAX_INCIDENTS_TOTAL } from '../../shared/lag'
import type { AutotuneFile } from '../../shared/autotune'
import type { PcbbEvent } from '../../shared/pcbb/types'
import { analyseGame, type RegressionReport } from '../../shared/regression'
import { autotuneFacts, blackBoxFacts, journalFacts } from '../../shared/regression-facts'
import type { JournalEntry } from '../../shared/restore'
import type { SessionRecord } from '../../shared/sessions'

export interface RegressionSources {
  sessions: () => SessionRecord[]
  /** system.update events (empty when the Black Box is off). */
  blackBoxEvents: () => PcbbEvent[]
  journal: () => JournalEntry[]
  autotune: () => AutotuneFile
}

export function buildRegression(src: RegressionSources, gameId: string): RegressionReport {
  const sessions = src.sessions()
  const mine = sessions.filter((s) => s.gameId === gameId)
  const newest = [...mine].sort((a, b) => a.startedAt.localeCompare(b.startedAt)).pop()
  const gameName = newest ? newest.gameName : gameId
  const facts = [...blackBoxFacts(src.blackBoxEvents()), ...journalFacts(src.journal(), gameName), ...autotuneFacts(src.autotune(), gameId)]
  const lagIncidentsTotal = sessions.reduce((n, s) => n + (s.incidents?.length ?? 0), 0)
  return analyseGame({ gameId, sessions, facts, lagIncidentsTotal, lagIncidentsMax: MAX_INCIDENTS_TOTAL })
}
