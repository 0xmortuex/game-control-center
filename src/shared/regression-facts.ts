/**
 * Turns what the app's OTHER stores already record into change facts for the regression finder:
 *  - Black Box `system.update` events (Windows build / graphics driver differs from the last start),
 *  - journal.json entries that were meant to stay (an Advanced boost tweak, a refresh-rate change),
 *  - autotune.json: a tweak Auto-tune decided to keep for this game.
 * Pure: the main process reads the stores and hands the rows in.
 */
import { TWEAKS } from './boost2'
import { FAST_UNIT_ID, type AutotuneFile } from './autotune'
import type { PcbbEvent } from './pcbb/types'
import type { JournalEntry } from './restore'
import type { ChangeFact } from './regression'

function dayOf(iso: string): string {
  return iso.slice(0, 10)
}

/** `system.update` lines. The time is when the app next STARTED after the change, so the text says so. */
export function blackBoxFacts(events: readonly PcbbEvent[]): ChangeFact[] {
  const out: ChangeFact[] = []
  for (const e of events) {
    if (e.kind !== 'system.update') continue
    const changes = e.data['changes']
    if (!Array.isArray(changes)) continue
    for (const c of changes) {
      if (c === null || typeof c !== 'object') continue
      const r = c as { field?: unknown; from?: unknown; to?: unknown }
      const from = typeof r.from === 'string' ? r.from : null
      const to = typeof r.to === 'string' ? r.to : null
      if (to === null) continue
      const note = ' (noticed when the app started on ' + dayOf(e.t) + ')'
      if (r.field === 'gpuDriver') out.push({ at: e.t, kind: 'driver', text: `Graphics driver went from ${from ?? 'an unknown version'} to ${to}${note}`, source: 'black-box' })
      else if (r.field === 'osBuild') out.push({ at: e.t, kind: 'windows', text: `Windows build went from ${from ?? 'an unknown build'} to ${to}${note}`, source: 'black-box' })
    }
  }
  return out
}

/** Entries that were meant to stay: they are changes of the PC, not the per-session apply and put-back. */
export function journalFacts(entries: readonly JournalEntry[], gameName: string): ChangeFact[] {
  const out: ChangeFact[] = []
  for (const e of entries) {
    if (e.status !== 'persistent' && !(e.persistent && e.status === 'applied')) continue
    if (e.gameName !== undefined && e.gameName.toLowerCase() !== gameName.toLowerCase()) continue
    if (e.source === 'boost2') out.push({ at: e.at, kind: 'advanced', text: `Advanced boost: ${e.what}`, source: 'journal' })
    else if (e.source === 'display') out.push({ at: e.at, kind: 'refresh', text: `Refresh rate: ${e.what}`, source: 'journal' })
  }
  return out
}

/** A trial Auto-tune settled as "keep" starts being applied from then on. */
export function autotuneFacts(file: AutotuneFile, gameId: string): ChangeFact[] {
  const game = file.games[gameId]
  if (!game) return []
  const out: ChangeFact[] = []
  for (const [unit, st] of Object.entries(game.units)) {
    if (st.status !== 'kept' || st.decidedAt === null || Number.isNaN(Date.parse(st.decidedAt))) continue
    const title = unit === FAST_UNIT_ID ? 'the Safe preset' : (TWEAKS.find((t) => t.id === unit)?.title ?? unit)
    out.push({ at: st.decidedAt, kind: 'autotune', text: `Auto-tune started keeping "${title}" for this game`, source: 'autotune' })
  }
  return out
}
