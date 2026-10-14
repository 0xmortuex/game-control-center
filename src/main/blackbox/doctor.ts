/**
 * The Doctor's Black Box row and the diagnostics lines. Pure: facts in, rows out.
 * Process and game names are fine in the lines; paths are reduced to the folder's last name here
 * and the diagnostics redactor runs over the rest.
 */
import path from 'node:path'
import type { DoctorCheck } from '../../shared/doctor'
import type { BlackBoxFacts } from '../../shared/blackbox'
import type { PcbbEvent } from '../../shared/pcbb'

function mb(bytes: number): string {
  return `${(bytes / 1048576).toFixed(1)} MB`
}

export function blackBoxCheck(f: BlackBoxFacts): DoctorCheck {
  const id = 'blackbox'
  const title = 'PC Black Box (event timeline)'
  if (f.loadError) {
    return { id, group: 'data', title, status: 'warn', detail: `Its settings file could not be used: ${f.loadError}`, todo: 'Settings > PC Black Box > "Keep a copy and start fresh".' }
  }
  if (f.writeProblem) {
    return { id, group: 'data', title, status: 'warn', detail: `Writing an event failed: ${f.writeProblem}`, todo: 'Check that the folder can be written to, or switch the Black Box off in Settings.' }
  }
  if (!f.enabled) {
    return { id, group: 'data', title, status: 'pass', detail: `Switched off. Nothing is recorded; ${f.files} day file(s), ${mb(f.bytes)} already in the ${path.basename(f.dir)} folder.`, todo: null }
  }
  const range = f.oldestDay ? `from ${f.oldestDay}` : 'nothing recorded yet'
  return {
    id,
    group: 'data',
    title,
    status: 'pass',
    detail: `On. ${f.files} day file(s), ${mb(f.bytes)} (${range}); kept ${f.retentionDays} days or ${f.maxMegabytes} MB, whichever comes first.`,
    todo: null
  }
}

/** Lines for the diagnostics report: counts and the latest kinds/times, never the event payloads. */
export function blackBoxDiagnosticsLines(f: BlackBoxFacts, latest: readonly PcbbEvent[]): string[] {
  const out = [
    `State: ${f.enabled ? 'on' : 'off'}; folder name: ${path.basename(f.dir)}`,
    `Day files: ${f.files}, ${mb(f.bytes)}${f.oldestDay ? `, oldest ${f.oldestDay}` : ''}; kept ${f.retentionDays} days / ${f.maxMegabytes} MB`
  ]
  if (f.writeProblem) out.push(`Write problem: ${f.writeProblem}`)
  if (f.loadError) out.push(`Settings file: ${f.loadError}`)
  if (latest.length === 0) out.push('(no events)')
  for (const e of latest) out.push(`${e.t} ${e.src} ${e.kind}${e.game ? ` ${e.game}` : ''}`)
  return out
}
