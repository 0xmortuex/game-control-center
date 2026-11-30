/**
 * The Doctor's "Game readiness" rows for the anti-cheat gate: one row per scanned item and one
 * row for the games that have a kernel anti-cheat. Rows only; nothing is changed.
 */
// acgate: begin
import type { DoctorCheck } from '../../shared/doctor'
import { featureList, gateModeLabel, type DriverScanResult, type GateGameRow } from '../../shared/acgate'
import { t } from '../i18n'

const GROUP = 'game-ready' as const

export function driverScanChecks(scan: DriverScanResult): DoctorCheck[] {
  return scan.rows.map((r): DoctorCheck => {
    // label, why, source and gccText are the bundled table's own (English) data.
    const base = { id: `acgate-${r.id}`, group: GROUP, title: t('games.doctor.rowTitle', { label: r.label }) }
    const context = t('games.doctor.context', { why: r.why, source: r.source, date: r.reviewed, gcc: r.gccText })
    if (r.state === 'unknown') return { ...base, status: 'pass', detail: `${r.detail} ${context}`, todo: null }
    if (r.attention) return { ...base, status: 'warn', detail: `${r.detail} ${context}`, todo: t('games.doctor.rowTodo') }
    return { ...base, status: 'pass', detail: r.detail, todo: null }
  })
}

export function gameAntiCheatCheck(rows: readonly GateGameRow[]): DoctorCheck {
  const kernel = rows.filter((r) => r.kernel === true)
  if (rows.length === 0) {
    return { id: 'acgate-games', group: GROUP, title: t('games.doctor.gamesTitle'), status: 'pass', detail: t('games.doctor.noGames'), todo: null }
  }
  if (kernel.length === 0) {
    return {
      id: 'acgate-games',
      group: GROUP,
      title: t('games.doctor.gamesTitle'),
      status: 'pass',
      detail: t('games.doctor.noKernel'),
      todo: null
    }
  }
  const lines = kernel.map((r) => {
    const p = { game: r.gameName, anticheat: r.anticheat, mode: gateModeLabel(r.mode, t) }
    if (r.risky.length > 0) {
      const features = featureList(r.risky, t)
      return r.stopBypass ? t('games.doctor.gameLineStopRisky', { ...p, features }) : t('games.doctor.gameLineRisky', { ...p, features })
    }
    return r.stopBypass ? t('games.doctor.gameLineStop', p) : t('games.doctor.gameLine', p)
  })
  const attention = kernel.some((r) => r.risky.length > 0 && r.mode === 'off')
  return {
    id: 'acgate-games',
    group: GROUP,
    title: t('games.doctor.gamesTitle'),
    status: attention ? 'warn' : 'pass',
    detail: `${lines.join('. ')}.`,
    todo: attention ? t('games.doctor.gamesTodo') : null
  }
}
// acgate: end
