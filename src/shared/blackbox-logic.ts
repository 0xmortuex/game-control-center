/**
 * Plain-English wording for Black Box events and the Timeline's time ranges. Pure (no Node, no DOM),
 * so tests and the page share it. Unknown kinds are shown as such, never dropped.
 */
import { JOURNAL_SOURCE_LABELS, type JournalSource } from './restore'
import { durationText } from './sessions-logic'
import type { I18n, Translate } from './i18n'
import { isKnownKind, type PcbbEvent } from './pcbb/types'

export type EventTone = 'default' | 'ok' | 'warn' | 'danger'

export interface EventLine {
  title: string
  detail: string | null
  tone: EventTone
}

/** The kinds the Timeline's filter offers; their names are the catalog keys `blackbox.kind.<kind>`. */
export const LABELLED_KINDS = ['game.start', 'game.stop', 'boost.apply', 'boost.restore', 'net.verdict', 'perf.hitch', 'perf.throttle', 'perf.tabcost', 'system.update', 'download.finish', 'tab.sleep', 'health.change', 'note'] as const
export type LabelledKind = (typeof LABELLED_KINDS)[number]

function isLabelled(kind: string): kind is LabelledKind {
  return (LABELLED_KINDS as readonly string[]).includes(kind)
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null
}
function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}
function sourceLabel(t: Translate, v: unknown): string {
  const s = str(v)
  return s === null ? t('blackbox.ev.app') : (JOURNAL_SOURCE_LABELS as Record<string, string>)[s as JournalSource] ?? s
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

/** The ids a game.start event stores for what was on (main/blackbox/adapter.ts), in the reader's language; anything else as stored. */
const APPLIED_IDS = ['bypass', 'boost', 'gamma', 'crosshair', 'overlay'] as const
function appliedShown(t: Translate, id: string): string {
  const known = APPLIED_IDS.find((x) => x === id)
  return known === undefined ? id : t(`blackbox.ev.applied.${known}`)
}

export function describeEvent(i18n: Pick<I18n, 't' | 'fmt'>, e: PcbbEvent): EventLine {
  const { t, fmt } = i18n
  const d = e.data
  const game = e.game ?? t('blackbox.ev.aGame')
  switch (e.kind) {
    case 'game.start': {
      const applied = Array.isArray(d['applied']) ? (d['applied'] as unknown[]).filter((x): x is string => typeof x === 'string') : []
      return { title: t('blackbox.ev.started', { game }), detail: applied.length > 0 ? t('blackbox.ev.switchedOn', { list: applied.map((x) => appliedShown(t, x)).join(', ') }) : t('blackbox.ev.nothingApplied'), tone: 'default' }
    }
    case 'game.stop': {
      const ms = num(d['durationMs'])
      const restore = str(d['restore'])
      const tone: EventTone = restore === 'clean' ? 'ok' : restore === 'problems' ? 'danger' : 'warn'
      const how = restore === 'clean' ? t('blackbox.ev.allBack') : restore === 'problems' ? t('blackbox.ev.notAllBack') : t('blackbox.ev.backAfterCrash')
      return { title: ms === null ? t('blackbox.ev.ended', { game }) : t('blackbox.ev.endedAfter', { game, dur: durationText(t, ms) }), detail: how, tone }
    }
    case 'boost.apply':
      return { title: str(d['label']) ?? t('blackbox.ev.changeMade'), detail: sourceLabel(t, d['source']), tone: 'default' }
    case 'boost.restore':
      return d['ok'] === false
        ? { title: t('blackbox.ev.notPutBack', { source: sourceLabel(t, d['source']) }), detail: t('blackbox.ev.openHistory'), tone: 'danger' }
        : { title: t('blackbox.ev.putBack', { source: sourceLabel(t, d['source']) }), detail: null, tone: 'ok' }
    case 'net.verdict': {
      const v = str(d['verdict'])
      return { title: str(d['headline']) ?? t('blackbox.ev.netDone'), detail: d['check'] === 'dns-bench' ? t('blackbox.ev.dnsTest') : t('blackbox.ev.netDoctor'), tone: v === 'problem' ? 'danger' : v === 'warn' ? 'warn' : 'ok' }
    }
    case 'perf.hitch': {
      const ms = num(d['ms'])
      // flight: begin (the lag detective's top cause, in words, with how sure it is)
      const causes = Array.isArray(d['causes']) ? (d['causes'] as Record<string, unknown>[]) : []
      const top = causes[0]
      const conf = top ? num(top['confidence']) : null
      const topText = top ? str(top['text']) : null
      const detail = topText !== null ? (conf === null ? topText : t('blackbox.ev.sure', { text: topText, pct: fmt.percent(Math.round(conf * 100)) })) : d['verdict'] === 'nothing-obvious' ? t('blackbox.ev.nothingObvious') : str(d['cause'])
      // flight: end
      return { title: ms === null ? t('blackbox.ev.hitched', { game }) : t('blackbox.ev.hitchedFor', { game, ms: Math.round(ms) }), detail, tone: 'warn' }
    }
    case 'perf.throttle':
      return { title: t('blackbox.ev.throttled', { process: str(d['process']) ?? t('blackbox.ev.aProgram') }), detail: str(d['reason']), tone: 'warn' }
    // culprit: begin
    case 'perf.tabcost': {
      const row = tabCostTopSite(d)
      if (row === null) return { title: t('blackbox.ev.vexMeasured'), detail: t('blackbox.ev.noSite'), tone: 'default' }
      return {
        title: t('blackbox.ev.tabSite', { site: row.name, pct: fmt.percent(Math.round(row.cpuPct)) }),
        detail: t('blackbox.ev.tabNote'),
        tone: row.cpuPct >= 25 ? 'warn' : 'default'
      }
    }
    // culprit: end
    case 'system.update': {
      const list = Array.isArray(d['changes']) ? (d['changes'] as Record<string, unknown>[]) : []
      const parts = list.map((c) => t('blackbox.ev.update', { field: str(c['field']) ?? t('blackbox.ev.value'), from: str(c['from']) ?? t('blackbox.ev.unknown'), to: str(c['to']) ?? t('blackbox.ev.unknown') }))
      return { title: t('blackbox.ev.changed'), detail: parts.join('; ') || null, tone: 'warn' }
    }
    case 'download.finish':
      return { title: t('blackbox.ev.downloaded', { file: str(d['file']) ?? t('blackbox.ev.aFile') }), detail: null, tone: 'default' }
    case 'tab.sleep':
      return { title: t('blackbox.ev.tabsAsleep', { n: num(d['count']) ?? t('blackbox.ev.some') }), detail: str(d['site']), tone: 'default' }
    case 'health.change': {
      const to = str(d['to'])
      const item = str(d['item']) ?? t('blackbox.ev.aReading')
      return { title: to === 'act' ? t('blackbox.ev.healthAct', { item }) : to === 'watch' ? t('blackbox.ev.healthWatch', { item }) : t('blackbox.ev.healthFine', { item }), detail: str(d['reading']), tone: to === 'act' ? 'danger' : to === 'watch' ? 'warn' : 'ok' }
    }
    case 'note': {
      const level = str(d['level'])
      return { title: str(d['text']) ?? t('blackbox.ev.note'), detail: null, tone: level === 'problem' ? 'danger' : level === 'warn' ? 'warn' : 'default' }
    }
    default:
      return { title: t('blackbox.ev.newer', { kind: e.kind }), detail: null, tone: 'default' }
  }
}

export function kindLabel(t: Translate, kind: string): string {
  if (isLabelled(kind)) return t(`blackbox.kind.${kind}`)
  return isKnownKind(kind) ? kind : t('blackbox.kind.newer', { kind })
}

export type RangeChoice = 'all' | '7' | '30' | string

/** The query's from/to for a Timeline choice: "all", "7", "30" days back, or one UTC day "YYYY-MM-DD". */
export function rangeFor(t: Translate, choice: RangeChoice, nowMs: number): { from: string | null; to: string | null } {
  if (choice === 'all') return { from: null, to: null }
  if (choice === '7' || choice === '30') return { from: new Date(nowMs - Number(choice) * 86_400_000).toISOString(), to: null }
  const start = Date.parse(`${choice}T00:00:00.000Z`)
  if (Number.isNaN(start)) throw new Error(t('blackbox.ev.notADay', { choice }))
  return { from: new Date(start).toISOString(), to: new Date(start + 86_400_000).toISOString() }
}
