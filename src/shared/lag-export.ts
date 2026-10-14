/**
 * Flight recorder export: one lag incident, or every incident of one play session, as plain
 * Markdown a person can send to someone who is helping them.
 *
 * Pure (no Node, no Electron). Only NAMED fields are read from an incident, so a field added later
 * is never exported by accident (tests/flight-export.test.ts pins the allow-list). Program names
 * pass a character allow-list; every free-text line goes through maskText (URLs and paths); the main
 * process runs the Doctor's redactor over the finished text (user name, computer name, e-mail ...).
 */
import type { LagCauseKind, LagIncident, LagKind } from './lag'
import { maskText } from './pcbb/registry'

const KIND_LABEL: Record<LagKind, string> = { frametime: 'Long frame', 'fps-drop': 'FPS drop', ping: 'Ping spike' }

const CAUSE_LABEL: Record<LagCauseKind, string> = {
  disk: 'Disk',
  'cpu-process': 'A program used the CPU',
  'cpu-bound': 'CPU limit',
  'gpu-bound': 'Graphics card limit',
  memory: 'Memory',
  network: 'Network',
  throttle: 'Heat or power limit'
}

const VERDICT_LABEL = { dominant: 'clear cause', probable: 'probable cause', 'nothing-obvious': 'nothing obvious' } as const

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

function valueLine(inc: LagIncident): string {
  const unit = inc.kind === 'fps-drop' ? 'FPS' : 'ms'
  const normal = inc.normal === null ? '' : ` (usually about ${num(inc.normal)} ${unit})`
  return `${num(inc.value)} ${unit}${normal}, lasted ${inc.seconds} s`
}

/** One incident as Markdown lines (a level-3 section). */
export function incidentLines(inc: LagIncident): string[] {
  const out: string[] = []
  out.push(`### ${KIND_LABEL[inc.kind]} at ${clock(inc.at)}`)
  out.push('')
  out.push(`- What: ${valueLine(inc)}`)
  out.push(`- Verdict: ${VERDICT_LABEL[inc.verdict]}. ${safeText(inc.headline)}`)
  if (inc.causes.length === 0) {
    out.push('- Ranked causes: none. No reading we can see moved at that moment.')
  } else {
    out.push('- Ranked causes (most likely first):')
    inc.causes.slice(0, 3).forEach((c, i) => {
      const conf = c.confidence === undefined ? '' : `, ${Math.round(c.confidence * 100)}% sure`
      out.push(`  ${i + 1}. ${CAUSE_LABEL[c.kind]}${conf}: ${safeText(c.text)}`)
      for (const e of c.evidence ?? []) out.push(`     - ${safeText(e)}`)
    })
  }
  if (inc.suspects.length > 0) {
    out.push(`- Busiest programs: ${inc.suspects.map((s) => `${safeProcessName(s.name)} (${s.share}% ${s.what === 'cpu' ? 'of the CPU' : 'of the disk traffic'})`).join(', ')}`)
  }
  for (const d of inc.details) out.push(`- Note: ${safeText(d)}`)
  if (inc.suggestion) out.push(`- Suggestion: ${safeText(inc.suggestion)}`)
  const t = inc.timeline
  out.push(`- Readings, once a second from ${-t.startOffset} s before to ${t.frametimeMs.length - 1 + t.startOffset} s after:`)
  out.push(`  - longest frame (ms): ${series(t.frametimeMs)}`)
  out.push(`  - FPS: ${series(t.fps)}`)
  out.push(`  - ping (ms): ${series(t.pingMs)}`)
  out.push(`  - CPU %: ${series(t.cpu)}`)
  out.push(`  - GPU %: ${series(t.gpu)}`)
  out.push(`  - disk busy %: ${series(t.disk)}`)
  const c = inc.context
  if (c) {
    out.push(`  - GPU clock % of max: ${series(c.gpuClockPct)}`)
    out.push(`  - CPU performance limit %: ${series(c.perfLimit)}`)
    out.push(`  - longest frame per 3 s, starting ${-c.longStartOffset} s before (ms): ${series(c.frametimeLongMs)}`)
  }
  return out
}

export interface ExportHeader {
  gameName: string
  startedAt: string
  appVersion: string | null
}

const FOOT =
  'Made by Game Control Center from once-a-second readings. It shows what coincided with each event, not proof. ' +
  'Only program names are included: no paths, no command lines, no web addresses. Read it before you send it.'

function header(h: ExportHeader, title: string): string[] {
  return [
    `# ${title}`,
    '',
    `Game: ${safeText(h.gameName)}`,
    `Session started: ${clock(h.startedAt)}`,
    ...(h.appVersion ? [`Game Control Center: ${safeText(h.appVersion)}`] : []),
    ''
  ]
}

export function incidentMarkdown(inc: LagIncident, h: ExportHeader): string {
  return [...header(h, 'Lag incident'), ...incidentLines(inc), '', FOOT, ''].join('\n')
}

export function sessionIncidentsMarkdown(incidents: readonly LagIncident[], h: ExportHeader): string {
  const lines = [...header(h, `Lag incidents (${incidents.length})`)]
  if (incidents.length === 0) lines.push('No lag events were explained for this session.', '')
  for (const inc of incidents) lines.push(...incidentLines(inc), '')
  lines.push(FOOT, '')
  return lines.join('\n')
}

/** A file name for the save dialog: letters, digits, dash. */
export function exportFileName(gameName: string, at: string, single: boolean): string {
  const slug = gameName.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'game'
  const day = at.slice(0, 10).replace(/[^0-9-]/g, '') || 'session'
  return `lag-${single ? 'incident' : 'incidents'}-${slug}-${day}.md`
}
