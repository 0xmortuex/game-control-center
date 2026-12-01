/** The real setup-check readers: fixed read-only scripts, the registry read the Boost page's info rows use, and the display list. */
import { runPowerShell } from '../exec'
import { readRegValue } from '../boost2/real-ops'
import { STORAGE_SCRIPT } from '../health/parse'
import { HEALTH_QUERY_TIMEOUT_MS } from '../health/readers'
import { SETUP_SCRIPT, type GameLocation } from './checks'
import { listActiveDisplays } from './displays-real'
import type { SetupReaders } from './service'

/** Each PowerShell call is stopped after this long (a hung WMI query must not hang the card). */
export const SETUP_QUERY_TIMEOUT_MS = 30_000

export const HVCI_KEY = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\DeviceGuard\\Scenarios\\HypervisorEnforcedCodeIntegrity'

export function realSetupReaders(games: () => Promise<GameLocation[]>): SetupReaders {
  return {
    displays: () => listActiveDisplays(),
    script: () => runPowerShell(SETUP_SCRIPT, SETUP_QUERY_TIMEOUT_MS),
    storage: () => runPowerShell(STORAGE_SCRIPT, HEALTH_QUERY_TIMEOUT_MS),
    hvciRegistry: () => readRegValue(HVCI_KEY, 'Enabled'),
    games
  }
}
