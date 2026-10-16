/**
 * Protected games: programs guarded by a kernel anti-cheat or an integrity check, where GCC must
 * not change network behaviour, process state or timing on its own.
 *
 * Why: Marvel Rivals (NetEase ACE) failed to log in with error 220 while GCC was open and worked
 * once GCC was closed. Error 220 is a connection failure between the client and the servers, and
 * the public guides name packet-level network tools (WinDivert), firewalls and resource starvation
 * as causes. GCC has several features that touch exactly those things, so for these games they
 * never run by themselves:
 *   - the bypass (winws / WinDivert) is not started or stopped while the game runs;
 *   - no priority, CPU-set, efficiency-mode or suspend step is applied to the game or its children;
 *   - the ETW frame capture (PresentMon) does not start until the game has been up for a while.
 * The owner can still use those features by hand once the game is closed.
 *
 * Pure data and functions: no Electron, no Node.
 */

/** Lower-case program names (launcher stub, shipping exe, anti-cheat-guarded siblings). */
export const PROTECTED_EXES: ReadonlySet<string> = new Set([
  // Marvel Rivals (NetEase ACE)
  'marvel.exe',
  'marvel-win64-shipping.exe',
  // Arc Raiders (Easy Anti-Cheat)
  'pioneergame.exe',
  'pioneergame-win64-shipping.exe',
  // Counter-Strike 2 (VAC)
  'cs2.exe',
  // Roblox (Hyperion)
  'robloxplayerbeta.exe',
  'robloxplayer.exe',
  // Other kernel anti-cheat games commonly in a library
  'valorant-win64-shipping.exe',
  'fortniteclient-win64-shipping.exe',
  'r5apex.exe',
  'rainbowsix.exe',
  'rainbowsix_vulkan.exe',
  'destiny2.exe',
  'eldenring.exe'
])

/** Preset ids of the same games (a library entry made from a preset keeps it). */
export const PROTECTED_PRESET_IDS: ReadonlySet<string> = new Set(['marvel-rivals', 'arc-raiders', 'counter-strike-2', 'roblox'])

export interface ProtectedGameFacts {
  exe: string
  presetId?: string | null | undefined
  /** The anti-cheat profile says kernel-level (true) or not / unknown (false / null). */
  kernelAntiCheat?: boolean | null | undefined
}

export function isProtectedGame(g: ProtectedGameFacts): boolean {
  if (PROTECTED_EXES.has(g.exe.trim().toLowerCase())) return true
  if (g.presetId && PROTECTED_PRESET_IDS.has(g.presetId)) return true
  return g.kernelAntiCheat === true
}

/** The ETW frame capture waits this long after the game started (the game logs in and loads first). */
export const PROTECTED_CAPTURE_DELAY_MS = 120_000

/** Milliseconds still to wait before a capture may start for a protected game; 0 = start now. */
export function captureWaitMs(protectedGame: boolean, upMs: number): number {
  if (!protectedGame) return 0
  return Math.max(0, PROTECTED_CAPTURE_DELAY_MS - Math.max(0, upMs))
}

export const PROTECTED_TEXTS = {
  bypassBlocked: (gameName: string, action: 'start' | 'stop'): string =>
    `${gameName} is running and is guarded by an anti-cheat, so the app does not ${action} the bypass (WinDivert) now. Close the game first, or ${action} it from outside the app.`,
  record: (gameName: string): string =>
    `Protected game: ${gameName}; the app left the bypass, process priority, CPU sets, efficiency mode and the ETW frame capture alone.`
} as const
