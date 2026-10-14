/**
 * The Doctor's "Game readiness" rows for the anti-cheat gate: one row per scanned item and one
 * row for the games that have a kernel anti-cheat. Rows only; nothing is changed.
 */
// acgate: begin
import type { DoctorCheck } from '../../shared/doctor'
import { FEATURE_LABELS, GATE_MODE_LABELS, type DriverScanResult, type GateGameRow } from '../../shared/acgate'

const GROUP = 'game-ready' as const

export function driverScanChecks(scan: DriverScanResult): DoctorCheck[] {
  return scan.rows.map((r): DoctorCheck => {
    const base = { id: `acgate-${r.id}`, group: GROUP, title: `Anti-cheat: ${r.label}` }
    const context = `${r.why} Source: ${r.source} (reviewed ${r.reviewed}). What this app does: ${r.gccText}`
    if (r.state === 'unknown') return { ...base, status: 'pass', detail: `${r.detail} ${context}`, todo: null }
    if (r.attention) return { ...base, status: 'warn', detail: `${r.detail} ${context}`, todo: 'Only matters for a game with a kernel-level anti-cheat. Check the line above against the anti-cheat of the games you play.' }
    return { ...base, status: 'pass', detail: r.detail, todo: null }
  })
}

export function gameAntiCheatCheck(rows: readonly GateGameRow[]): DoctorCheck {
  const kernel = rows.filter((r) => r.kernel === true)
  if (rows.length === 0) {
    return { id: 'acgate-games', group: GROUP, title: 'Anti-cheat per game', status: 'pass', detail: 'No games on the Games page yet.', todo: null }
  }
  if (kernel.length === 0) {
    return {
      id: 'acgate-games',
      group: GROUP,
      title: 'Anti-cheat per game',
      status: 'pass',
      detail: 'None of your games is documented with a kernel-level anti-cheat, so the gate has nothing to look at. That is the research data, not a check of the games.',
      todo: null
    }
  }
  const lines = kernel.map((r) => {
    const risky = r.risky.length > 0 ? `; documented as risky and switched on: ${r.risky.map((f) => FEATURE_LABELS[f]).join(', ')}` : ''
    return `${r.gameName}: ${r.anticheat}; gate "${GATE_MODE_LABELS[r.mode]}"${r.stopBypass ? '; the bypass is stopped before it' : ''}${risky}`
  })
  const attention = kernel.some((r) => r.risky.length > 0 && r.mode === 'off')
  return {
    id: 'acgate-games',
    group: GROUP,
    title: 'Anti-cheat per game',
    status: attention ? 'warn' : 'pass',
    detail: `${lines.join('. ')}.`,
    todo: attention ? 'A game has the gate turned off while something documented as risky is switched on for it. Open the game on the Games page to change it.' : null
  }
}
// acgate: end
