/**
 * The diagnostics report: plain text, built from the Doctor's results, a few version
 * numbers and the tail of the app/helper log. Everything goes through the redactor.
 * It is only ever written to a file the person chose; it is never sent anywhere.
 */
import { CHECK_GROUP_LABELS, type DoctorReport } from '../../shared/doctor'

export interface DiagnosticsEnv {
  appName: string
  electron: string
  node: string
  os: string
  arch: string
}

export interface DiagnosticsLog {
  /** The last lines, oldest first. */
  lines: string[]
  lineLimit: number
  /** File name only, e.g. helper.log. */
  source: string
}

export const LOG_TAIL_LINES = 200

export function tailLines(text: string, count: number): string[] {
  const lines = text.split(/\r?\n/)
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines.slice(-count)
}

export function buildDiagnostics(input: {
  report: DoctorReport
  env: DiagnosticsEnv
  log: DiagnosticsLog
  /** The FPS capture log (what PresentMon printed and what the capture did), oldest first. */
  captureLog?: readonly string[]
  /** What the app changed on this PC and how each change ended (the restore points), oldest first. */
  restoreLog?: readonly string[] // restore
  /** The PC Black Box state and its latest event kinds (never the event payloads). */
  blackboxLog?: readonly string[] // blackbox
  now: Date
  redact: (text: string) => string
}): string {
  const { report, env, log } = input
  // The header is fixed text and is not masked (a user called "User" would otherwise turn its words into <user>).
  const head: string[] = []
  head.push(`${env.appName} diagnostics`)
  head.push(`Made: ${input.now.toISOString()}`)
  head.push('Nothing was uploaded: this text was only written to the file you chose, and the app never sends it anywhere.')
  head.push('User names, paths under your user profile, the computer name, e-mail addresses and anything that looks like a token were masked. Read it before you share it.')
  head.push('')
  const out: string[] = []
  out.push(`App version: ${report.appVersion}`)
  out.push(`Safe mode: ${report.safeMode ? 'yes' : 'no'}`)
  out.push(`Electron: ${env.electron}`)
  out.push(`Node: ${env.node}`)
  out.push(`Windows: ${env.os} (${env.arch})`)
  out.push('')
  out.push(`Checks run ${report.at}: ${report.counts.pass} pass, ${report.counts.warn} warn, ${report.counts.fail} fail`)
  let group: string | null = null
  for (const c of report.checks) {
    if (c.group !== group) {
      group = c.group
      out.push('')
      out.push(CHECK_GROUP_LABELS[c.group])
    }
    out.push(`[${c.status.toUpperCase()}] ${c.title}: ${c.detail}`)
    if (c.todo) out.push(`        To do: ${c.todo}`)
  }
  if (input.captureLog !== undefined) {
    out.push('')
    out.push('FPS capture (state now and the capture log, kept in memory since the app started)')
    out.push(...input.captureLog)
  }
  // restore: begin
  if (input.restoreLog !== undefined) {
    out.push('')
    out.push('Changes the app made to this PC (restore points)')
    out.push(...(input.restoreLog.length === 0 ? ['(nothing recorded)'] : input.restoreLog))
  }
  // restore: end
  // blackbox: begin
  if (input.blackboxLog !== undefined) {
    out.push('')
    out.push('PC Black Box (event timeline kept on this PC)')
    out.push(...input.blackboxLog)
  }
  // blackbox: end
  out.push('')
  out.push(`Log (${log.source}, last ${log.lineLimit} lines${log.lines.length < log.lineLimit ? `, ${log.lines.length} found` : ''})`)
  if (log.lines.length === 0) out.push('(empty or not written yet)')
  else out.push(...log.lines)
  out.push('')
  return `${head.join('\r\n')}\r\n${input.redact(out.join('\r\n'))}`
}
