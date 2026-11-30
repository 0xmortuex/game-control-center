/**
 * Weak program names.
 *
 * A program name is "weak" when the name alone does not tell which game is
 * running: generic launcher / anti-cheat / utility names ("launcher.exe",
 * "start_protected_game.exe", "javaw.exe" ...), and any name that the research
 * lists for more than one game ("cod.exe" belongs to two Call of Duty entries).
 *
 * A weak name is only accepted when the running process's executable lives
 * inside the game's own install folder (a detected or confirmed one), and a
 * weak match never starts anything by itself (no bypass, boost, gamma or
 * overlay). Pure functions, no zod, so the renderer can use them too.
 */
import type { GamePreset } from './preset-schema'
import type { Translate } from './i18n'

/** Generic launcher, anti-cheat and utility names that never identify one game. Lower case. */
export const WEAK_EXE_DENYLIST: readonly string[] = [
  'game.exe',
  'game_ra.exe',
  'launcher.exe',
  'start_protected_game.exe',
  'eaanticheat.gameservicelauncher.exe',
  'hyp.exe',
  'crashpad_handler.exe',
  'unitycrashhandler64.exe',
  'crashreportclient.exe',
  'steam.exe',
  'javaw.exe'
]

/** Names made only of a generic word: game.exe, launcher.exe, setup.exe, unins000.exe ... */
export const WEAK_EXE_PATTERN = /^(game|launcher|start|setup|install|bootstrap|client|updater|unins\d*)\.exe$/i

export type WeakReason =
  | { kind: 'generic' }
  /** The same name is listed for these presets (two or more). */
  | { kind: 'shared'; presetIds: string[] }

/** The sentence the interface shows for a weak name. */
export function weakNameNote(t: Translate): string {
  return t('library.weak.note')
}

/** Lower-case program name -> the presets that list it (only non-generic presets, launchers and game programs alike). */
export type WeakNameIndex = ReadonlyMap<string, readonly string[]>

function isGenericId(id: string): boolean {
  return id.startsWith('generic-')
}

/** Count which non-generic presets list each program name (as a game program or as a launcher program). */
export function buildWeakNameIndex(presets: readonly Pick<GamePreset, 'id' | 'exes' | 'launcherExes'>[]): WeakNameIndex {
  const byName = new Map<string, string[]>()
  for (const p of presets) {
    if (isGenericId(p.id)) continue
    const names = new Set([...p.exes.map((e) => e.name.toLowerCase()), ...p.launcherExes.map((e) => e.name.toLowerCase())])
    for (const n of names) byName.set(n, [...(byName.get(n) ?? []), p.id])
  }
  return byName
}

/** Why this program name is weak, or null when it is not. */
export function weakReason(exe: string, index: WeakNameIndex): WeakReason | null {
  const key = exe.toLowerCase()
  if (WEAK_EXE_DENYLIST.includes(key) || WEAK_EXE_PATTERN.test(key)) return { kind: 'generic' }
  const owners = index.get(key)
  if (owners && owners.length > 1) return { kind: 'shared', presetIds: [...owners] }
  return null
}

/** Every weak name in the data, for the README and the tests: name -> reason. */
export function listWeakNames(presets: readonly Pick<GamePreset, 'id' | 'exes' | 'launcherExes'>[]): Map<string, WeakReason> {
  const index = buildWeakNameIndex(presets)
  const out = new Map<string, WeakReason>()
  for (const name of index.keys()) {
    const r = weakReason(name, index)
    if (r) out.set(name, r)
  }
  return out
}

/** Why a name is weak, in one sentence (without the standard note). */
export function weakReasonDetail(r: WeakReason, t: Translate): string {
  return r.kind === 'generic' ? t('library.weak.generic') : t('library.weak.shared', { n: r.presetIds.length, ids: r.presetIds.join(', ') })
}

/** The standard note followed by the reason. */
export function weakReasonText(r: WeakReason, t: Translate): string {
  return `${weakNameNote(t)} ${weakReasonDetail(r, t)}`
}

function splitWin(p: string): string[] {
  return p
    .replace(/\//g, '\\')
    .split('\\')
    .filter((s) => s !== '')
}

/**
 * Is `file` inside the folder `dir` (Windows rules: case-insensitive, either
 * slash)? A path that contains ".." is never "inside", and neither is the
 * folder itself.
 */
export function isPathInside(file: string, dir: string): boolean {
  const f = splitWin(file).map((s) => s.toLowerCase())
  const d = splitWin(dir).map((s) => s.toLowerCase())
  if (d.length === 0 || f.length <= d.length) return false
  if (f.includes('..') || d.includes('..')) return false
  return d.every((seg, i) => f[i] === seg)
}
