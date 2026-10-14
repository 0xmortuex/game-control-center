/**
 * A made-up change history for screenshots and the safe-mode probe (GCC_RESTORE_FIXTURE=1, safe
 * mode only). The journal file is written into the throwaway data folder and the owners work on
 * an in-memory table, so "Undo" can be clicked without touching anything real.
 */
import {
  JOURNAL_FILE_VERSION,
  JOURNAL_SOURCES,
  type JournalEntry,
  type JournalFile,
  type JournalSource
} from '../../shared/restore'
import type { ChangeJournal } from './journal'
import type { RestoreOwner } from './service'

type Seed = Omit<JournalEntry, 'id' | 'at' | 'persistent'> & { minutesAgo: number; persistent?: boolean }

/** The state the fake PC is in for each seeded entry: applied ones show `after`, restored ones `before`. */
const SEEDS: Seed[] = [
  // Last evening: a clean game session, all restored.
  { minutesAgo: 24 * 60 + 190, source: 'boost2', what: 'Lowered the priority of Discord.exe', target: 'priority of Discord.exe (PID 4120)', before: 'normal', after: 'belowNormal', reversible: 'yes', status: 'restored', sessionId: 'g-prev', gameName: 'Arc Raiders', settledAt: 'later' },
  { minutesAgo: 24 * 60 + 190, source: 'boost2', what: 'Efficiency mode on for chrome.exe', target: 'efficiency mode of chrome.exe (PID 9912)', before: 'system decides', after: 'efficiency mode on', reversible: 'yes', status: 'restored', sessionId: 'g-prev', gameName: 'Arc Raiders', settledAt: 'later' },
  { minutesAgo: 24 * 60 + 188, source: 'display', what: 'Changed the refresh rate to 144 Hz for Arc Raiders', target: 'refresh rate of the main display', before: '60 Hz', after: '144 Hz', reversible: 'yes', status: 'restored', sessionId: 'g-prev', gameName: 'Arc Raiders', settledAt: 'later' },
  // Today's game: one change did not come back.
  { minutesAgo: 140, source: 'gamma', what: 'Changed the screen colours (vivid)', target: 'screen colour curve', before: 'off', after: 'vivid', reversible: 'yes', status: 'restored', sessionId: 'g-now', gameName: 'Counter-Strike 2', settledAt: 'later' },
  { minutesAgo: 139, source: 'boost2', what: 'Set the minimum processor state to 100%', target: 'power setting minProcessorState', before: '5%', after: '100%', reversible: 'yes', status: 'failed', failedAt: 'restore', note: 'The admin helper was not connected, so the power setting could not be put back.', sessionId: 'g-now', gameName: 'Counter-Strike 2', settledAt: 'later' },
  { minutesAgo: 138, source: 'boost2', what: 'Turned Game DVR off', target: 'registry HKCU\\System\\GameConfigStore\\GameDVR_Enabled', before: '1', after: '0', reversible: 'yes', status: 'restored', sessionId: 'g-now', gameName: 'Counter-Strike 2', settledAt: 'later' },
  { minutesAgo: 137, source: 'boost', what: 'Closed Spotify.exe', target: 'Spotify.exe closed', before: 'running', after: 'closed', reversible: 'no', persistent: true, status: 'persistent', note: 'The app cannot reopen it for you; start it yourself.', sessionId: 'g-now', gameName: 'Counter-Strike 2' },
  // By hand and persistent.
  { minutesAgo: 3 * 24 * 60, source: 'startup', what: 'Turned off "Discord" at start-up', target: 'startup hkcu-run:Discord', before: 'on', after: 'off', reversible: 'yes', persistent: true, status: 'persistent' },
  { minutesAgo: 9 * 24 * 60, source: 'dns', what: 'Set DNS to 1.1.1.1, 1.0.0.1 on Ethernet', target: 'DNS of Ethernet (adapter 12)', before: 'automatic (DHCP)', after: '1.1.1.1, 1.0.0.1', reversible: 'yes', persistent: true, status: 'persistent', ref: { interfaceIndex: 12 } },
  { minutesAgo: 20 * 24 * 60, source: 'boost2', what: 'Turned off fullscreen optimizations for arc.exe', target: 'registry HKCU\\Software\\Microsoft\\Windows NT\\CurrentVersion\\AppCompatFlags\\Layers\\C:\\Games\\Arc\\arc.exe', before: 'absent', after: '~ DISABLEDXMAXIMIZEDWINDOWEDMODE', reversible: 'yes', persistent: true, status: 'persistent' },
  // A change someone else touched since (the demo of "restore anyway").
  { minutesAgo: 60, source: 'mic', what: 'Microphone preset "Voice" for a game', target: 'microphone settings', before: 'preset Clear', after: 'preset Voice', reversible: 'yes', status: 'applied', sessionId: 'g-live', gameName: 'Arc Raiders' }
]

/** What the fake PC holds for an entry whose owner is asked: seeded from the status, with one drifted value. */
const DRIFTED_TARGET = 'microphone settings'
const DRIFTED_NOW = 'preset Gaming'

export function fixtureJournalFile(now: Date): JournalFile {
  const entries: JournalEntry[] = SEEDS.map((s, i) => {
    const at = new Date(now.getTime() - s.minutesAgo * 60_000)
    const { minutesAgo: _m, persistent, settledAt, ...rest } = s
    void _m
    return {
      ...rest,
      id: `fx-${i + 1}`,
      at: at.toISOString(),
      persistent: persistent ?? false,
      ...(settledAt ? { settledAt: new Date(at.getTime() + 55 * 60_000).toISOString() } : {})
    }
  })
  return { version: JOURNAL_FILE_VERSION, entries, compacted: 0 }
}

/** One owner per source, all over the same in-memory table. Undo settles the entry through the journal like a real feature does. */
export function fixtureOwners(journal: ChangeJournal, only: readonly JournalSource[] = JOURNAL_SOURCES): RestoreOwner[] {
  const valueNow = (e: JournalEntry): string => {
    if (e.target === DRIFTED_TARGET && e.status === 'applied') return DRIFTED_NOW
    return e.status === 'restored' ? e.before : e.after
  }
  return only.map((source): RestoreOwner => ({
    source,
    current: async (e) => valueNow(e),
    hasRecord: async (e) => e.status !== 'restored',
    undo: async (e) => {
      if (e.failedAt === 'restore' && e.target.startsWith('power setting')) {
        const err = 'The admin helper is not connected, so the power setting could not be put back.'
        journal.reverted(source, e.target, { ok: false, error: err })
        throw new Error(err)
      }
      journal.reverted(source, e.target, { ok: true })
    }
  }))
}
