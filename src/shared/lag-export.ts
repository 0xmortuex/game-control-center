/**
 * Flight recorder export: one lag incident, or every incident of one play session, as plain
 * Markdown a person can send to someone who is helping them.
 *
 * Pure (no Node, no Electron). Only NAMED fields are read from an incident, so a field added later
 * is never exported by accident (tests/flight-export.test.ts pins the allow-list). Program names
 * pass a character allow-list; every free-text line goes through maskText (URLs and paths); the main
 * process runs the Doctor's redactor over the finished text (user name, computer name, e-mail ...).
 */
import type { LagIncident } from './lag'
import type { I18n } from './i18n'
import { maskText } from './pcbb/registry'

/** The translator and number formatter the export is written with (its reading series stay in plain dot-decimal numbers). */
export type ExportI18n = Pick<I18n, 't' | 'fmt'>

/** A process name is a file-name-like word: letters, digits, space, dot, dash, underscore, plus, brackets. Anything else is hidden. */
const PROCESS_NAME_RE = /^[A-Za-z0-9 ._()+-]{1,64}$/

export function safeProcessName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? ''
  return PROCESS_NAME_RE.test(base) ? base : '<program>'
}

/** Free text from the analysis: URLs and paths masked, quoted program names held to the allow-list, no line breaks. */
export function safeText(text: string): string {
  const masked = maskText(text).replace(/'([^']{1,80})'/g, (_m, name: string) => `'${safeProcessName(name)}'`)
  return masked.replace(/[\r\n\t]+/g, ' ').trim()
}

function num(v: number | null): string {
  return v === null ? '-' : String(Math.round(v * 10) / 10)
}

function series(values: readonly (number | null)[]): string {
  return values.map(num).join(', ')
}

function clock(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : d.toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC')
}

function valueLine(i: ExportI18n, inc: LagIncident): string {
  const unit = inc.kind === 'fps-drop' ? 'FPS' : 'ms'
  return inc.normal === null
    ? i.t('blackbox.md.value', { value: num(inc.value), unit, s: inc.seconds })
    : i.t('blackbox.md.valueUsual', { value: num(inc.value), unit, normal: num(inc.normal), s: inc.seconds })
}

/** One incident as Markdown lines (a level-3 section). */
export function incidentLines(i18n: ExportI18n, inc: LagIncident): string[] {
  const { t, fmt } = i18n
  const out: string[] = []
  out.push(`### ${t('blackbox.md.at', { kind: t(`blackbox.kindOf.${inc.kind}`), time: clock(inc.at) })}`)
  out.push('')
  out.push(`- ${t('blackbox.md.what', { text: valueLine(i18n, inc) })}`)
  out.push(`- ${t('blackbox.md.verdict', { verdict: t(`blackbox.md.verdict.${inc.verdict}`), headline: safeText(inc.headline) })}`)
  if (inc.causes.length === 0) {
    out.push(`- ${t('blackbox.md.noCauses')}`)
  } else {
    out.push(`- ${t('blackbox.md.causes')}`)
    inc.causes.slice(0, 3).forEach((c, i) => {
      const conf = c.confidence === undefined ? '' : t('blackbox.md.sure', { pct: fmt.percent(Math.round(c.confidence * 100)) })
      out.push(`  ${i + 1}. ${t(`blackbox.cause.${c.kind}`)}${conf}: ${safeText(c.text)}`)
      for (const e of c.evidence ?? []) out.push(`     - ${safeText(e)}`)
    })
  }
  if (inc.suspects.length > 0) {
    const list = inc.suspects.map((s) => (s.what === 'cpu' ? t('blackbox.md.cpuShare', { name: safeProcessName(s.name), pct: fmt.percent(s.share) }) : t('blackbox.md.diskShare', { name: safeProcessName(s.name), pct: fmt.percent(s.share) })))
    out.push(`- ${t('blackbox.md.busiest', { list: list.join(', ') })}`)
  }
  for (const d of inc.details) out.push(`- ${t('blackbox.md.note', { text: safeText(d) })}`)
  if (inc.suggestion) out.push(`- ${t('blackbox.md.suggestion', { text: safeText(inc.suggestion) })}`)
  const tl = inc.timeline
  out.push(`- ${t('blackbox.md.readings', { before: -tl.startOffset, after: tl.frametimeMs.length - 1 + tl.startOffset })}`)
  out.push(`  - ${t('blackbox.md.longestFrame', { list: series(tl.frametimeMs) })}`)
  out.push(`  - ${t('blackbox.md.fps', { list: series(tl.fps) })}`)
  out.push(`  - ${t('blackbox.md.ping', { list: series(tl.pingMs) })}`)
  out.push(`  - ${t('blackbox.md.cpu', { list: series(tl.cpu) })}`)
  out.push(`  - ${t('blackbox.md.gpu', { list: series(tl.gpu) })}`)
  out.push(`  - ${t('blackbox.md.disk', { list: series(tl.disk) })}`)
  const c = inc.context
  if (c) {
    out.push(`  - ${t('blackbox.md.gpuClock', { list: series(c.gpuClockPct) })}`)
    out.push(`  - ${t('blackbox.md.cpuLimit', { list: series(c.perfLimit) })}`)
    out.push(`  - ${t('blackbox.md.longPer3', { before: -c.longStartOffset, list: series(c.frametimeLongMs) })}`)
  }
  return out
}

export interface ExportHeader {
  gameName: string
  startedAt: string
  appVersion: string | null
}

function header(i18n: ExportI18n, h: ExportHeader, title: string): string[] {
  const { t } = i18n
  return [
    `# ${title}`,
    '',
    t('blackbox.md.game', { name: safeText(h.gameName) }),
    t('blackbox.md.started', { time: clock(h.startedAt) }),
    ...(h.appVersion ? [`Game Control Center: ${safeText(h.appVersion)}`] : []),
    ''
  ]
}

export function incidentMarkdown(i18n: ExportI18n, inc: LagIncident, h: ExportHeader): string {
  return [...header(i18n, h, i18n.t('blackbox.md.incident')), ...incidentLines(i18n, inc), '', i18n.t('blackbox.md.foot'), ''].join('\n')
}

export function sessionIncidentsMarkdown(i18n: ExportI18n, incidents: readonly LagIncident[], h: ExportHeader): string {
  const lines = [...header(i18n, h, i18n.t('blackbox.md.incidents', { n: incidents.length }))]
  if (incidents.length === 0) lines.push(i18n.t('blackbox.md.none'), '')
  for (const inc of incidents) lines.push(...incidentLines(i18n, inc), '')
  lines.push(i18n.t('blackbox.md.foot'), '')
  return lines.join('\n')
}

/** A file name for the save dialog: letters, digits, dash. */
export function exportFileName(gameName: string, at: string, single: boolean): string {
  const slug = gameName.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'game'
  const day = at.slice(0, 10).replace(/[^0-9-]/g, '') || 'session'
  return `lag-${single ? 'incident' : 'incidents'}-${slug}-${day}.md`
}
