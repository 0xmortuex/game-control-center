/**
 * The diagnostics report: plain text, built from the Doctor's results, a few version
 * numbers and the tail of the app/helper log. Everything goes through the redactor.
 * It is only ever written to a file the person chose; it is never sent anywhere.
 */
import type { DoctorReport } from '../../shared/doctor'
import { t } from '../i18n'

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
  head.push(t('doctor.report.title', { app: env.appName }))
  head.push(t('doctor.report.made', { at: input.now.toISOString() }))
  head.push(t('doctor.report.notUploaded'))
  head.push(t('doctor.report.masked'))
  head.push('')
  const out: string[] = []
  out.push(t('doctor.report.appVersion', { version: report.appVersion }))
  out.push(report.safeMode ? t('doctor.report.safeYes') : t('doctor.report.safeNo'))
  out.push(`Electron: ${env.electron}`)
  out.push(`Node: ${env.node}`)
  out.push(`Windows: ${env.os} (${env.arch})`)
  out.push('')
  out.push(t('doctor.report.checksRun', { at: report.at, pass: report.counts.pass, warn: report.counts.warn, fail: report.counts.fail }))
  let group: string | null = null
  for (const c of report.checks) {
    if (c.group !== group) {
      group = c.group
      out.push('')
      out.push(t(`doctor.group.${c.group}`))
    }
    out.push(`[${t(`doctor.status.${c.status}`)}] ${c.title}: ${c.detail}`)
    if (c.todo) out.push(`        ${t('doctor.report.toDo', { text: c.todo })}`)
  }
  if (input.captureLog !== undefined) {
    out.push('')
    out.push(t('doctor.report.captureHead'))
    out.push(...input.captureLog)
  }
  // restore: begin
  if (input.restoreLog !== undefined) {
    out.push('')
    out.push(t('doctor.report.restoreHead'))
    out.push(...(input.restoreLog.length === 0 ? [t('doctor.report.nothingRecorded')] : input.restoreLog))
  }
  // restore: end
  // blackbox: begin
  if (input.blackboxLog !== undefined) {
    out.push('')
    out.push(t('doctor.report.blackboxHead'))
    out.push(...input.blackboxLog)
  }
  // blackbox: end
  out.push('')
  out.push(
    log.lines.length < log.lineLimit
      ? t('doctor.report.logHeadFound', { source: log.source, limit: log.lineLimit, found: log.lines.length })
      : t('doctor.report.logHead', { source: log.source, limit: log.lineLimit })
  )
  if (log.lines.length === 0) out.push(t('doctor.report.logEmpty'))
  else out.push(...log.lines)
  out.push('')
  return `${head.join('\r\n')}\r\n${input.redact(out.join('\r\n'))}`
}
