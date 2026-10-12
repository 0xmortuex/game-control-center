import { ExecError, runFile } from '../exec'
import { parseSteamPathFromReg } from './detect'

/**
 * SteamPath from HKCU\Software\Valve\Steam. A missing key (reg.exe exits 1)
 * means "Steam is not installed for this user" and returns null; any other
 * failure is raised so it shows up instead of looking like "no Steam".
 */
export async function readSteamPathFromRegistry(): Promise<string | null> {
  try {
    const { stdout } = await runFile('reg.exe', ['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'SteamPath'], 8000)
    return parseSteamPathFromReg(stdout)
  } catch (err) {
    if (err instanceof ExecError && err.exitCode === 1) return null
    throw err
  }
}
