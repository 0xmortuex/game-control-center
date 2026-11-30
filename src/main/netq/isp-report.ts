/**
 * The "report for my ISP": a plain document built from the evidence log, the last route checks
 * and the local-network checks. Nothing here touches the system or the network.
 *
 * What may appear is a fixed allowlist, by construction:
 *   dates and time windows, per-target statistics, hop addresses, the doctor's four checks, the
 *   method text, and the three things the user types (name, account number, notes; blank by default).
 * Never: process lists, game names (unless "include which games" is ticked), file paths, the
 * computer name, the user name. The Doctor's redactor still runs over everything as a last pass,
 * and a path or e-mail address that survives it raises instead of being written.
 */
// isp: begin
import type { IspReportOptions, IspWindow, RouteHop, RouteResult, RouteZone, IspCoverage } from '../../shared/isp'
import type { DoctorCheck } from '../../shared/netq'
import { VERDICT_LIMITS } from './stats'
import { createRedactor, type RedactOptions } from '../doctor/redact'
import { fmt, mainLanguage, t } from '../i18n'

export class ReportRefusedError extends Error {
  override name = 'ReportRefusedError'
}

export interface IspReportInput {
  now: Date
  appName: string
  appVersion: string
  retentionDays: number
  windows: readonly IspWindow[]
  coverage: Readonly<Record<string, IspCoverage>>
  routes: readonly RouteResult[]
  checks: readonly DoctorCheck[] | null
  options: IspReportOptions
  identity: RedactOptions
  /** Names of the games on the Games page: masked unless the user ticked "include which games". */
  gameNames: readonly string[]
}

export interface IspReportOutput {
  text: string
  /** What the masking pass hid. */
  masked: string[]
}

// ---- model ------------------------------------------------------------------------------------

type Block =
  | { kind: 'h'; level: 1 | 2; text: string }
  | { kind: 'p'; text: string }
  | { kind: 'ul'; items: string[] }
  | { kind: 'table'; head: string[]; rows: string[][] }

const TOKEN = (n: string): string => `\u0001${n}\u0001`
const stamp = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`
const na = (): string => t('network.ispr.na')
const ms = (v: number, digits: number): string => t('network.ms', { value: fmt().number(v, { minimumFractionDigits: digits, maximumFractionDigits: digits }) })
const f1 = (v: number | null): string => (v === null ? na() : ms(v, 1))
const pct = (v: number): string => fmt().percent(v, v < 10 && v % 1 !== 0 ? 1 : 0)
const zoneLabel = (z: RouteZone): string => t(`network.rep.zone.${z}`)

function hopRows(hops: readonly RouteHop[]): string[][] {
  return hops.map((h) => [
    String(h.hop),
    h.address ?? t('network.ispr.noAnswer'),
    zoneLabel(h.zone),
    h.medianMs === null ? na() : ms(Math.round(h.medianMs), 0),
    h.lossPercent === null ? na() : t('network.ispr.hopLoss', { loss: pct(h.lossPercent), probes: h.probes ?? '?' })
  ])
}

export interface Episode {
  target: string
  game: string | null
  from: number
  to: number
  windows: number
  worstLoss: number
  worstP95: number | null
  samples: number
}

/** Merge consecutive problem minutes of one target into one episode (a gap of up to one minute joins). */
export function toEpisodes(windows: readonly IspWindow[], windowMs = 60_000): Episode[] {
  const byTarget = new Map<string, IspWindow[]>()
  for (const w of windows) {
    const key = `${w.method}|${w.host}|${w.port ?? ''}`
    const list = byTarget.get(key)
    if (list) list.push(w)
    else byTarget.set(key, [w])
  }
  const out: Episode[] = []
  for (const list of byTarget.values()) {
    list.sort((a, b) => a.at - b.at)
    let cur: Episode | null = null
    for (const w of list) {
      if (cur !== null && w.at - cur.to <= windowMs) {
        cur.to = w.at + windowMs
        cur.windows++
        cur.worstLoss = Math.max(cur.worstLoss, w.lossPercent)
        cur.worstP95 = w.p95 === null ? cur.worstP95 : Math.max(cur.worstP95 ?? 0, w.p95)
        cur.samples += w.n
      } else {
        if (cur) out.push(cur)
        cur = { target: w.target, game: w.game, from: w.at, to: w.at + windowMs, windows: 1, worstLoss: w.lossPercent, worstP95: w.p95, samples: w.n }
      }
    }
    if (cur) out.push(cur)
  }
  return out.sort((a, b) => a.from - b.from)
}

function model(i: IspReportInput): Block[] {
  const b: Block[] = []
  const o = i.options
  const showGame = (g: string | null): string => (o.includeGames && g !== null ? ` ${t('network.rep.game', { game: g })}` : '')
  b.push({ kind: 'h', level: 1, text: t('network.rep.title') })
  b.push({ kind: 'p', text: t('network.rep.made', { when: stamp(i.now.getTime()), app: i.appName, version: i.appVersion }) })
  const who: string[] = []
  if (o.name.trim() !== '') who.push(t('network.rep.name', { name: TOKEN('name') }))
  if (o.accountNumber.trim() !== '') who.push(t('network.rep.account', { account: TOKEN('account') }))
  if (who.length > 0) {
    b.push({ kind: 'h', level: 2, text: t('network.rep.customer') })
    b.push({ kind: 'ul', items: who })
  }

  // ---- summary
  const days = Object.keys(i.coverage).sort()
  const measured = days.reduce((n, d) => n + (i.coverage[d] as IspCoverage).windows, 0)
  const problems = days.reduce((n, d) => n + (i.coverage[d] as IspCoverage).problems, 0)
  b.push({ kind: 'h', level: 2, text: t('network.rep.summary') })
  if (measured === 0) {
    b.push({ kind: 'p', text: t('network.rep.noData') })
  } else {
    const first = days[0] as string
    const last = days[days.length - 1] as string
    b.push({
      kind: 'ul',
      items: [
        t('network.rep.span', { first, last, days: t('network.isp.days', { count: days.length }), keep: i.retentionDays }),
        t('network.rep.totals', { measured, problems, share: pct((problems / measured) * 100) }),
        t('network.rep.rule', { loss: fmt().percent(VERDICT_LIMITS.losingLossPercent), jitter: ms(VERDICT_LIMITS.spikyJitterMs, 0), avg: ms(VERDICT_LIMITS.slowAvgMs, 0) })
      ]
    })
    b.push({
      kind: 'table',
      head: [t('network.rep.colDay'), t('network.rep.colMeasured'), t('network.rep.colProblem'), t('network.rep.colShare')],
      rows: days.map((d) => {
        const c = i.coverage[d] as IspCoverage
        return [d, String(c.windows), String(c.problems), c.windows === 0 ? na() : pct((c.problems / c.windows) * 100)]
      })
    })
  }

  // ---- episodes
  const episodes = toEpisodes(i.windows)
  b.push({ kind: 'h', level: 2, text: t('network.rep.when') })
  if (episodes.length === 0) b.push({ kind: 'p', text: t('network.rep.noEpisodes') })
  else {
    const shown = episodes.slice(-60)
    if (episodes.length > shown.length) b.push({ kind: 'p', text: t('network.rep.latest', { shown: shown.length, total: episodes.length }) })
    b.push({
      kind: 'table',
      head: [t('network.rep.colFrom'), t('network.rep.colTo'), t('network.rep.colMinutes'), t('network.rep.colTarget'), t('network.rep.colWorstLoss'), t('network.rep.colWorstP95Delay'), t('network.rep.colSamples')],
      rows: shown.map((e) => [stamp(e.from), stamp(e.to), String(e.windows), `${e.target}${showGame(e.game)}`, pct(e.worstLoss), f1(e.worstP95), String(e.samples)])
    })
  }

  // ---- per target
  b.push({ kind: 'h', level: 2, text: t('network.rep.perTarget') })
  const perTarget = new Map<string, { label: string; game: string | null; minutes: number; samples: number; lost: number; worstLoss: number; worstP95: number | null; worstJitter: number | null }>()
  for (const w of i.windows) {
    const key = `${w.method}|${w.host}|${w.port ?? ''}`
    const row = perTarget.get(key) ?? { label: w.target, game: w.game, minutes: 0, samples: 0, lost: 0, worstLoss: 0, worstP95: null, worstJitter: null }
    row.minutes++
    row.samples += w.n
    row.lost += w.n - w.received
    row.worstLoss = Math.max(row.worstLoss, w.lossPercent)
    row.worstP95 = w.p95 === null ? row.worstP95 : Math.max(row.worstP95 ?? 0, w.p95)
    row.worstJitter = w.jitter === null ? row.worstJitter : Math.max(row.worstJitter ?? 0, w.jitter)
    perTarget.set(key, row)
  }
  if (perTarget.size === 0) b.push({ kind: 'p', text: t('network.rep.noTargets') })
  else {
    b.push({
      kind: 'table',
      head: [t('network.rep.colTarget'), t('network.rep.colProblemMinutes'), t('network.rep.colSamplesIn'), t('network.rep.colSamplesLost'), t('network.rep.colWorstLoss'), t('network.rep.colWorstP95'), t('network.rep.colWorstJitter')],
      rows: [...perTarget.values()].map((x) => [`${x.label}${showGame(x.game)}`, String(x.minutes), String(x.samples), String(x.lost), pct(x.worstLoss), f1(x.worstP95), f1(x.worstJitter)])
    })
    b.push({ kind: 'p', text: t('network.rep.perTargetNote') })
  }

  // ---- routes
  b.push({ kind: 'h', level: 2, text: t('network.ispr.routeTitle') })
  if (i.routes.length === 0) b.push({ kind: 'p', text: t('network.rep.noRoutes') })
  for (const r of i.routes) {
    b.push({
      kind: 'ul',
      items: [
        t(r.tool === 'tracert' ? 'network.rep.quickRun' : 'network.rep.longRun', { when: stamp(r.at), to: r.destination ?? r.host, seconds: r.seconds }),
        t('network.rep.result', { headline: r.verdict.headline }),
        ...r.verdict.detail
      ]
    })
    b.push({ kind: 'table', head: [t('network.ispr.colHop'), t('network.ispr.colAddress'), t('network.rep.colWhere'), t('network.ispr.colDelay'), t('network.ispr.colLost')], rows: hopRows(r.hops) })
  }
  if (i.routes.length > 0) b.push({ kind: 'p', text: t('network.rep.important', { caveat: i.routes[0]?.caveat ?? '' }) })

  // ---- local checks
  b.push({ kind: 'h', level: 2, text: t('network.rep.local') })
  if (i.checks === null) b.push({ kind: 'p', text: t('network.rep.noLocal') })
  else {
    const label = (s: DoctorCheck['status']): string => t(`network.doc.status.${s}`)
    b.push({ kind: 'table', head: [t('network.doc.colCheck'), t('network.doc.colResult'), t('network.doc.colDetail')], rows: i.checks.map((c) => [c.title, label(c.status), c.detail]) })
  }

  // ---- method
  b.push({ kind: 'h', level: 2, text: t('network.rep.how') })
  b.push({ kind: 'ul', items: (['1', '2', '3', '4', '5', '6', '7', '8'] as const).map((n) => t(`network.rep.method${n}`)) })
  if (o.notes.trim() !== '') {
    b.push({ kind: 'h', level: 2, text: t('network.rep.notes') })
    b.push({ kind: 'p', text: TOKEN('notes') })
  }
  return b
}

// ---- rendering --------------------------------------------------------------------------------

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const cell = (s: string): string => s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')

function renderMarkdown(blocks: readonly Block[]): string {
  const out: string[] = []
  for (const b of blocks) {
    if (b.kind === 'h') out.push(`${'#'.repeat(b.level)} ${b.text}`, '')
    else if (b.kind === 'p') out.push(b.text, '')
    else if (b.kind === 'ul') out.push(...b.items.map((t) => `- ${t}`), '')
    else {
      out.push(`| ${b.head.map(cell).join(' | ')} |`, `| ${b.head.map(() => '---').join(' | ')} |`)
      for (const r of b.rows) out.push(`| ${r.map(cell).join(' | ')} |`)
      out.push('')
    }
  }
  return out.join('\r\n')
}

function renderText(blocks: readonly Block[]): string {
  const out: string[] = []
  for (const b of blocks) {
    if (b.kind === 'h') out.push(b.level === 1 ? b.text.toUpperCase() : b.text, b.level === 1 ? '='.repeat(b.text.length) : '-'.repeat(b.text.length), '')
    else if (b.kind === 'p') out.push(b.text, '')
    else if (b.kind === 'ul') out.push(...b.items.map((t) => `  * ${t}`), '')
    else {
      for (const r of b.rows) out.push(`  ${r.map((v, n) => `${b.head[n]}: ${v}`).join('; ')}`)
      out.push('')
    }
  }
  return out.join('\r\n')
}

function renderHtml(blocks: readonly Block[]): string {
  const out: string[] = []
  out.push(
    '<!doctype html>',
    `<html lang="${mainLanguage()}"><head><meta charset="utf-8">`,
    `<title>${t('network.rep.title')}</title>`,
    '<style>body{font:15px/1.5 system-ui,Segoe UI,sans-serif;max-width:60rem;margin:2rem auto;padding:0 1rem;color:#1b1b1b}table{border-collapse:collapse;margin:.5rem 0 1rem;width:100%}th,td{border:1px solid #bbb;padding:.3rem .5rem;text-align:left;vertical-align:top;font-size:.9rem}th{background:#eee}</style>',
    '</head><body>'
  )
  for (const b of blocks) {
    if (b.kind === 'h') out.push(`<h${b.level}>${esc(b.text)}</h${b.level}>`)
    else if (b.kind === 'p') out.push(`<p>${esc(b.text)}</p>`)
    else if (b.kind === 'ul') out.push(`<ul>${b.items.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>`)
    else {
      out.push(`<table><thead><tr>${b.head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>`)
      for (const r of b.rows) out.push(`<tr>${r.map((v) => `<td>${esc(v)}</td>`).join('')}</tr>`)
      out.push('</tbody></table>')
    }
  }
  out.push('</body></html>')
  return out.join('\r\n')
}

/** What the user typed, made safe for one line (name, account) or a short block (notes). */
export function sanitizeTyped(value: string, multiline: boolean): string {
  // eslint-disable-next-line no-control-regex
  const noControl = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
  const text = multiline ? noControl.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n') : noControl.replace(/\s+/g, ' ')
  return text.trim()
}

function maskGames(text: string, names: readonly string[]): { text: string; used: boolean } {
  let t = text
  let used = false
  for (const name of [...names].filter((n) => n.trim().length >= 2).sort((a, b) => b.length - a.length)) {
    const re = new RegExp(`(?<![A-Za-z0-9])${name.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9])`, 'gi')
    t = t.replace(re, () => {
      used = true
      return '<game>'
    })
  }
  return { text: t, used }
}

/** Build the finished document text (CRLF line endings). Raises ReportRefusedError when it would leak. */
export function buildIspReport(i: IspReportInput): IspReportOutput {
  const blocks = model(i)
  const rendered = i.options.format === 'html' ? renderHtml(blocks) : i.options.format === 'text' ? renderText(blocks) : renderMarkdown(blocks)
  const redact = createRedactor(i.identity)
  let text = redact(rendered)
  const masked = [...redact.used]
  if (!i.options.includeGames) {
    const g = maskGames(text, i.gameNames)
    text = g.text
    if (g.used) masked.push(t('network.rep.maskedGames'))
  }
  // Last pass: nothing that looks like a Windows path or an e-mail address may survive.
  const leak = /[A-Za-z]:\\[^\s]|\\\\[A-Za-z0-9_.-]+\\|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.exec(text)
  if (leak) throw new ReportRefusedError(t('network.rep.refused', { start: leak[0].slice(0, 6) }))
  // The typed fields go in last: the user chose to write them, so they are not masked.
  const typedHtml = (s: string): string => (i.options.format === 'html' ? esc(s).replace(/\n/g, '<br>') : s)
  const values: Record<string, string> = {
    name: sanitizeTyped(i.options.name, false),
    account: sanitizeTyped(i.options.accountNumber, false),
    notes: sanitizeTyped(i.options.notes, true).replace(/\n/g, i.options.format === 'html' ? '\n' : '\r\n')
  }
  for (const [k, v] of Object.entries(values)) text = text.split(TOKEN(k)).join(typedHtml(v))
  return { text: `${text}\r\n`, masked }
}
// isp: end
