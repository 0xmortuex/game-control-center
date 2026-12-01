/**
 * Setup checks (Boost page): setup mistakes that cost more FPS than any software tweak. The rows reuse
 * the Doctor's row shape and add the three-way verdict and the one Windows Settings page a row may
 * open. Read-only: nothing here changes the PC. No runtime code, so the renderer bundle stays free
 * of Node modules.
 */
import type { DoctorCheck } from './doctor'

/** ok = nothing to do; problem = something to fix (the row's todo says how); unknown = it could not be read (the detail says why). */
export type SetupVerdict = 'ok' | 'problem' | 'unknown'

export interface SetupCheck extends DoctorCheck {
  verdict: SetupVerdict
  /** The Windows Settings page the fix button opens (ms-settings:<page>), or null when the fix is outside Windows (the BIOS). */
  settingsUri: string | null
}

export interface SetupChecksReport {
  /** ISO time the checks ran. */
  at: string
  checks: SetupCheck[]
}
