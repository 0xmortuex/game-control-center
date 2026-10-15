/**
 * Plain-English wording for Black Box events and the Timeline's time ranges. Pure (no Node, no DOM),
 * so tests and the page share it. Unknown kinds are shown as such, never dropped.
 */
import { JOURNAL_SOURCE_LABELS, type JournalSource } from './restore'
import { formatDuration } from './sessions-logic'
import { isKnownKind, type PcbbEvent } from './pcbb/types'

export type EventTone = 'default' | 'ok' | 'warn' | 'danger'

export interface EventLine {
  title: string
  detail: string | null
  tone: EventTone
}

export const KIND_LABELS: Record<string, string> = {
  'game.start': 'Game started',
  'game.stop': 'Game ended',
  'boost.apply': 'Change made',
  'boost.restore': 'Change put back',
  'net.verdict': 'Network check',
  'perf.hitch': 'Hitch',
  'perf.throttle': 'Throttled',
  'perf.tabcost': 'Browser tab load',
  'system.update': 'System update',
  'download.finish': 'Download',
  'tab.sleep': 'Tabs asleep',
  'health.change': 'Hardware health',
  note: 'Note'
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null
}
function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}
function sourceLabel(v: unknown): string {
  const s = str(v)
  return s === null ? 'App' : (JOURNAL_SOURCE_LABELS as Record<string, string>)[s as JournalSource] ?? s
}

// culprit: begin
/** The busiest named site in a perf.tabcost line's data, or null. A private row never has a name. */
export function tabCostTopSite(d: Record<string, unknown>): { name: string; cpuPct: number } | null {
  const top = Array.isArray(d['top']) ? (d['top'] as unknown[]) : []
  let best: { name: string; cpuPct: number } | null = null
  for (const r of top) {
    if (r === null || typeof r !== 'object') continue
    const row = r as Record<string, unknown>
    const name = str(row['name'])
    const p = num(row['cpuPct'])
    if (row['kind'] !== 'site' || name === null || p === null || p <= 0) continue
    if (best === null || p > best.cpuPct) best = { name, cpuPct: p }
  }
  return best
}
// culprit: end

export function describeEvent(e: PcbbEvent): EventLine {
  const d = e.data
  const game = e.game ?? 'A game'
  switch (e.kind) {
    case 'game.start': {
      const applied = Array.isArray(d['applied']) ? (d['applied'] as unknown[]).filter((x): x is string => typeof x === 'string') : []
      return { title: `${game} started`, detail: applied.length > 0 ? `Switched on: ${applied.join(', ')}` : 'Nothing was applied', tone: 'default' }
    }
    case 'game.stop': {
      const ms = num(d['durationMs'])
      const restore = str(d['restore'])
      const tone: EventTone = restore === 'clean' ? 'ok' : restore === 'problems' ? 'danger' : 'warn'
      const how = restore === 'clean' ? 'Everything was put back.' : restore === 'problems' ? 'Not everything was put back.' : 'Put back at the next start after a crash.'
      return { title: `${game} ended${ms === null ? '' : ` after ${formatDuration(ms)}`}`, detail: how, tone }
    }
    case 'boost.apply':
      return { title: str(d['label']) ?? 'A change was made', detail: sourceLabel(d['source']), tone: 'default' }
    case 'boost.restore':
      return d['ok'] === false
        ? { title: `${sourceLabel(d['source'])}: a change could not be put back`, detail: 'Open the change history to see which one.', tone: 'danger' }
        : { title: `${sourceLabel(d['source'])}: a change was put back`, detail: null, tone: 'ok' }
    case 'net.verdict': {
      const v = str(d['verdict'])
      return { title: str(d['headline']) ?? 'Network check finished', detail: d['check'] === 'dns-bench' ? 'DNS speed test' : 'Network doctor', tone: v === 'problem' ? 'danger' : v === 'warn' ? 'warn' : 'ok' }
    }
    case 'perf.hitch': {
      const ms = num(d['ms'])
      // flight: begin (the lag detective's top cause, in words, with how sure it is)
      const causes = Array.isArray(d['causes']) ? (d['causes'] as Record<string, unknown>[]) : []
      const top = causes[0]
      const conf = top ? num(top['confidence']) : null
      const topText = top ? str(top['text']) : null
      const detail = topText !== null ? `${topText}${conf === null ? '' : ` (${Math.round(conf * 100)}% sure)`}` : d['verdict'] === 'nothing-obvious' ? 'Nothing obvious in the readings' : str(d['cause'])
      // flight: end
      return { title: `${game} hitched${ms === null ? '' : ` for ${Math.round(ms)} ms`}`, detail, tone: 'warn' }
    }
    case 'perf.throttle':
      return { title: `Windows throttled ${str(d['process']) ?? 'a program'}`, detail: str(d['reason']), tone: 'warn' }
    // culprit: begin
    case 'perf.tabcost': {
      const row = tabCostTopSite(d)
      if (row === null) return { title: 'Vex measured what its tabs were using', detail: 'No single site stood out.', tone: 'default' }
      return {
        title: `A browser tab on ${row.name} was using about ${Math.round(row.cpuPct)}% of a core`,
        detail: 'Measured by Vex over the last few minutes, not for one exact second.',
        tone: row.cpuPct >= 25 ? 'warn' : 'default'
      }
    }
    // culprit: end
    case 'system.update': {
      const list = Array.isArray(d['changes']) ? (d['changes'] as Record<string, unknown>[]) : []
      const parts = list.map((c) => `${str(c['field']) ?? 'value'}: ${str(c['from']) ?? 'unknown'} to ${str(c['to']) ?? 'unknown'}`)
      return { title: 'Windows, the graphics driver or this app changed', detail: parts.join('; ') || null, tone: 'warn' }
    }
    case 'download.finish':
      return { title: `Downloaded ${str(d['file']) ?? 'a file'}`, detail: null, tone: 'default' }
    case 'tab.sleep':
      return { title: `Put ${num(d['count']) ?? 'some'} tab(s) to sleep`, detail: str(d['site']), tone: 'default' }
    case 'health.change': {
      const to = str(d['to'])
      const label = to === 'act' ? 'needs action soon' : to === 'watch' ? 'is worth watching' : 'is fine again'
      return { title: `${str(d['item']) ?? 'A hardware reading'} ${label}`, detail: str(d['reading']), tone: to === 'act' ? 'danger' : to === 'watch' ? 'warn' : 'ok' }
    }
    case 'note': {
      const level = str(d['level'])
      return { title: str(d['text']) ?? 'Note', detail: null, tone: level === 'problem' ? 'danger' : level === 'warn' ? 'warn' : 'default' }
    }
    default:
      return { title: `${e.kind} (written by a newer version)`, detail: null, tone: 'default' }
  }
}

export function kindLabel(kind: string): string {
  return KIND_LABELS[kind] ?? (isKnownKind(kind) ? kind : `${kind} (newer)`)
}

export type RangeChoice = 'all' | '7' | '30' | string

/** The query's from/to for a Timeline choice: "all", "7", "30" days back, or one UTC day "YYYY-MM-DD". */
export function rangeFor(choice: RangeChoice, nowMs: number): { from: string | null; to: string | null } {
  if (choice === 'all') return { from: null, to: null }
  if (choice === '7' || choice === '30') return { from: new Date(nowMs - Number(choice) * 86_400_000).toISOString(), to: null }
  const start = Date.parse(`${choice}T00:00:00.000Z`)
  if (Number.isNaN(start)) throw new Error(`"${choice}" is not a day.`)
  return { from: new Date(start).toISOString(), to: new Date(start + 86_400_000).toISOString() }
}
