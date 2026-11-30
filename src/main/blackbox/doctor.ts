/**
 * The Doctor's Black Box row and the diagnostics lines. Pure: facts in, rows out.
 * Process and game names are fine in the lines; paths are reduced to the folder's last name here
 * and the diagnostics redactor runs over the rest.
 */
import path from 'node:path'
import { fmt, t } from '../i18n'
import type { DoctorCheck } from '../../shared/doctor'
import type { BlackBoxFacts } from '../../shared/blackbox'
import type { PcbbEvent } from '../../shared/pcbb'

function mb(bytes: number): string {
  return t('blackbox.mb', { n: fmt().number(bytes / 1048576, { minimumFractionDigits: 1, maximumFractionDigits: 1, useGrouping: false }) })
}

export function blackBoxCheck(f: BlackBoxFacts): DoctorCheck {
  const id = 'blackbox'
  const title = t('blackbox.doc.title')
  if (f.loadError) {
    return { id, group: 'data', title, status: 'warn', detail: t('blackbox.doc.loadError', { error: f.loadError }), todo: t('blackbox.doc.loadErrorTodo') }
  }
  if (f.writeProblem) {
    return { id, group: 'data', title, status: 'warn', detail: t('blackbox.doc.writeError', { error: f.writeProblem }), todo: t('blackbox.doc.writeErrorTodo') }
  }
  if (!f.enabled) {
    return { id, group: 'data', title, status: 'pass', detail: t('blackbox.doc.off', { n: f.files, size: mb(f.bytes), folder: path.basename(f.dir) }), todo: null }
  }
  const range = f.oldestDay ? t('blackbox.doc.from', { day: f.oldestDay }) : t('blackbox.doc.nothingYet')
  return {
    id,
    group: 'data',
    title,
    status: 'pass',
    detail: t('blackbox.doc.on', { n: f.files, size: mb(f.bytes), range, days: f.retentionDays, mb: f.maxMegabytes }),
    todo: null
  }
}

/** Lines for the diagnostics report: counts and the latest kinds/times, never the event payloads. */
export function blackBoxDiagnosticsLines(f: BlackBoxFacts, latest: readonly PcbbEvent[]): string[] {
  const out = [
    t('blackbox.diag.state', { state: f.enabled ? t('blackbox.diag.on') : t('blackbox.diag.off'), folder: path.basename(f.dir) }),
    f.oldestDay
      ? t('blackbox.diag.filesOldest', { n: f.files, size: mb(f.bytes), day: f.oldestDay, days: f.retentionDays, mb: f.maxMegabytes })
      : t('blackbox.diag.files', { n: f.files, size: mb(f.bytes), days: f.retentionDays, mb: f.maxMegabytes })
  ]
  if (f.writeProblem) out.push(t('blackbox.diag.writeProblem', { error: f.writeProblem }))
  if (f.loadError) out.push(t('blackbox.diag.settings', { error: f.loadError }))
  if (latest.length === 0) out.push(t('blackbox.diag.none'))
  for (const e of latest) out.push(`${e.t} ${e.src} ${e.kind}${e.game ? ` ${e.game}` : ''}`)
  return out
}
