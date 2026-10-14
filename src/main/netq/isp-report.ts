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
const f1 = (v: number | null): string => (v === null ? 'n/a' : `${v.toFixed(1)} ms`)
const pct = (v: number): string => `${v.toFixed(v < 10 && v % 1 !== 0 ? 1 : 0)}%`

const ZONE_LABEL: Record<RouteZone, string> = {
  home: 'your home network (probably)',
  isp: "your provider's network (probably)",
  internet: 'the wider internet',
  unknown: 'unknown'
}

function hopRows(hops: readonly RouteHop[]): string[][] {
  return hops.map((h) => [
    String(h.hop),
    h.address ?? 'no answer',
    ZONE_LABEL[h.zone],
    h.medianMs === null ? 'n/a' : `${Math.round(h.medianMs)} ms`,
    h.lossPercent === null ? 'n/a' : `${pct(h.lossPercent)} of ${h.probes ?? '?'}`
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
  const showGame = (g: string | null): string => (o.includeGames && g !== null ? ` (game: ${g})` : '')
  b.push({ kind: 'h', level: 1, text: 'Internet connection problem report' })
  b.push({ kind: 'p', text: `Made ${stamp(i.now.getTime())} by ${i.appName} ${i.appVersion} on the customer's own PC. All times are UTC.` })
  const who: string[] = []
  if (o.name.trim() !== '') who.push(`Name: ${TOKEN('name')}`)
  if (o.accountNumber.trim() !== '') who.push(`Account or customer number: ${TOKEN('account')}`)
  if (who.length > 0) {
    b.push({ kind: 'h', level: 2, text: 'Customer' })
    b.push({ kind: 'ul', items: who })
  }

  // ---- summary
  const days = Object.keys(i.coverage).sort()
  const measured = days.reduce((n, d) => n + (i.coverage[d] as IspCoverage).windows, 0)
  const problems = days.reduce((n, d) => n + (i.coverage[d] as IspCoverage).problems, 0)
  b.push({ kind: 'h', level: 2, text: 'Summary' })
  if (measured === 0) {
    b.push({ kind: 'p', text: 'No measurements are stored yet, so there is no evidence of past problems in this report. The route and local checks below are from the moment it was made.' })
  } else {
    const first = days[0] as string
    const last = days[days.length - 1] as string
    b.push({
      kind: 'ul',
      items: [
        `Measured from ${first} to ${last} (${days.length} ${days.length === 1 ? 'day' : 'days'} with data; the app keeps ${i.retentionDays} days).`,
        `${measured} one-minute measurements were taken in total; ${problems} of them (${pct((problems / measured) * 100)}) showed a problem.`,
        `A minute counts as a problem when at least ${VERDICT_LIMITS.losingLossPercent}% of probes were lost, or the delay jumped around by ${VERDICT_LIMITS.spikyJitterMs} ms or more, or the average delay was ${VERDICT_LIMITS.slowAvgMs} ms or more.`
      ]
    })
    b.push({
      kind: 'table',
      head: ['Day (UTC)', 'Minutes measured', 'Minutes with a problem', 'Share'],
      rows: days.map((d) => {
        const c = i.coverage[d] as IspCoverage
        return [d, String(c.windows), String(c.problems), c.windows === 0 ? 'n/a' : pct((c.problems / c.windows) * 100)]
      })
    })
  }

  // ---- episodes
  const episodes = toEpisodes(i.windows)
  b.push({ kind: 'h', level: 2, text: 'When problems were seen' })
  if (episodes.length === 0) b.push({ kind: 'p', text: 'No problem minutes are stored for the period above.' })
  else {
    const shown = episodes.slice(-60)
    if (episodes.length > shown.length) b.push({ kind: 'p', text: `The latest ${shown.length} of ${episodes.length} episodes are listed.` })
    b.push({
      kind: 'table',
      head: ['From (UTC)', 'To (UTC)', 'Minutes', 'Target', 'Worst loss', 'Worst 95th percentile delay', 'Samples'],
      rows: shown.map((e) => [stamp(e.from), stamp(e.to), String(e.windows), `${e.target}${showGame(e.game)}`, pct(e.worstLoss), f1(e.worstP95), String(e.samples)])
    })
  }

  // ---- per target
  b.push({ kind: 'h', level: 2, text: 'Per target' })
  const perTarget = new Map<string, { label: string; game: string | null; minutes: number; samples: number; lost: number; worstLoss: number; worstP95: number | null; worstJitter: number | null }>()
  for (const w of i.windows) {
    const key = `${w.method}|${w.host}|${w.port ?? ''}`
    const t = perTarget.get(key) ?? { label: w.target, game: w.game, minutes: 0, samples: 0, lost: 0, worstLoss: 0, worstP95: null, worstJitter: null }
    t.minutes++
    t.samples += w.n
    t.lost += w.n - w.received
    t.worstLoss = Math.max(t.worstLoss, w.lossPercent)
    t.worstP95 = w.p95 === null ? t.worstP95 : Math.max(t.worstP95 ?? 0, w.p95)
    t.worstJitter = w.jitter === null ? t.worstJitter : Math.max(t.worstJitter ?? 0, w.jitter)
    perTarget.set(key, t)
  }
  if (perTarget.size === 0) b.push({ kind: 'p', text: 'No target has stored problem minutes.' })
  else {
    b.push({
      kind: 'table',
      head: ['Target', 'Problem minutes', 'Samples in them', 'Samples lost', 'Worst loss', 'Worst 95th percentile', 'Worst jitter'],
      rows: [...perTarget.values()].map((t) => [`${t.label}${showGame(t.game)}`, String(t.minutes), String(t.samples), String(t.lost), pct(t.worstLoss), f1(t.worstP95), f1(t.worstJitter)])
    })
    b.push({ kind: 'p', text: 'These numbers describe the minutes that showed a problem. Good minutes are only counted (see the summary), not stored.' })
  }

  // ---- routes
  b.push({ kind: 'h', level: 2, text: 'Route check' })
  if (i.routes.length === 0) b.push({ kind: 'p', text: 'No route check was run before this report was made.' })
  for (const r of i.routes) {
    b.push({
      kind: 'ul',
      items: [
        `${r.tool === 'tracert' ? 'Quick trace (tracert, 3 probes per hop)' : 'Long test (pathping, 25 probes per hop)'} at ${stamp(r.at)}, to ${r.destination ?? r.host}, ${r.seconds} seconds.`,
        `Result: ${r.verdict.headline}`,
        ...r.verdict.detail
      ]
    })
    b.push({ kind: 'table', head: ['Hop', 'Address', 'Where (a guess from the address range)', 'Typical delay', 'Probes lost'], rows: hopRows(r.hops) })
  }
  if (i.routes.length > 0) b.push({ kind: 'p', text: `Important: ${i.routes[0]?.caveat ?? ''}` })

  // ---- local checks
  b.push({ kind: 'h', level: 2, text: 'Checks inside the home network' })
  if (i.checks === null) b.push({ kind: 'p', text: 'The local checks were not run.' })
  else {
    const label: Record<DoctorCheck['status'], string> = { pass: 'OK', warn: 'Check', fail: 'Failed', unknown: 'Unknown' }
    b.push({ kind: 'table', head: ['Check', 'Result', 'Detail'], rows: i.checks.map((c) => [c.title, label[c.status], c.detail]) })
  }

  // ---- method
  b.push({ kind: 'h', level: 2, text: 'How this was measured' })
  b.push({
    kind: 'ul',
    items: [
      'A program on one PC sends a small probe to each listed target about once a second while its Network page is open (or while a chosen game runs, if the customer turned that on). The probe is a TCP connection timing or a ping.',
      'Measurements exist only for times the program was measuring; the lack of an entry for a time means nothing was being measured, not that all was well.',
      'The measurement includes the customer\'s own Wi-Fi, cables and router, not only the provider\'s network. The "Checks inside the home network" table is there to help tell them apart.',
      'Loss here is probe loss: a probe that got no answer in one second. It is not a count of game or video packets.',
      'Routers in the middle of a route often answer test probes slowly or not at all while forwarding normal traffic fine. Only loss or delay that continues to the final destination is treated as real.',
      'Which hops are "home" and which are the provider\'s is guessed from address ranges (private ranges, the carrier-grade NAT range 100.64.0.0/10) and may be wrong.',
      'This document is evidence from one customer\'s PC. It is not a certified measurement.',
      'Nothing was uploaded. This file was written only where the customer chose to save it.'
    ]
  })
  if (o.notes.trim() !== '') {
    b.push({ kind: 'h', level: 2, text: "Customer's notes" })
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
    '<html lang="en"><head><meta charset="utf-8">',
    '<title>Internet connection problem report</title>',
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
    if (g.used) masked.push('game names')
  }
  // Last pass: nothing that looks like a Windows path or an e-mail address may survive.
  const leak = /[A-Za-z]:\\[^\s]|\\\\[A-Za-z0-9_.-]+\\|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.exec(text)
  if (leak) throw new ReportRefusedError(`The report was not written: it still contains something that looks like a file path or an e-mail address ("${leak[0].slice(0, 6)}..."). Nothing was saved.`)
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
