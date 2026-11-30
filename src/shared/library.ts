/**
 * Game library logic that both the main process and the renderer use.
 * Pure functions, no zod at runtime (the renderer imports this file), so
 * everything here is unit tested without Electron.
 */
import type { GamePreset } from './preset-schema'
import type { BoostConfig, GameProfile, GammaPresetId, PowerPlanChoice } from './schemas'
import type { Translate } from './i18n'

export type PresetGenre = GamePreset['genre']

/**
 * The English genre names. The interface shows `library.genre.<id>` (genreLabel); these stay as search words,
 * so "racing" finds racing games in every language.
 */
export const GENRE_LABELS: Record<PresetGenre, string> = {
  fps: 'Shooter',
  'battle-royale': 'Battle royale',
  moba: 'MOBA',
  mmo: 'MMO',
  sandbox: 'Sandbox',
  racing: 'Racing',
  sports: 'Sports',
  sim: 'Simulation',
  strategy: 'Strategy',
  rpg: 'RPG',
  social: 'Social',
  other: 'Other'
}

export function genreLabel(genre: PresetGenre, t: Translate): string {
  return t(`library.genre.${genre}`)
}

/** Windows Settings pages the library may open. Must stay equal to MS_SETTINGS_URI_RE in preset-schema.ts (a test checks). */
export const MS_SETTINGS_URI_PATTERN = /^ms-settings:[a-z0-9-]+$/

export function isAllowedSettingsUri(uri: string): boolean {
  return MS_SETTINGS_URI_PATTERN.test(uri)
}

export function isGenericPreset(p: Pick<GamePreset, 'id'>): boolean {
  return p.id.startsWith('generic-')
}

export function isLauncherPreset(p: Pick<GamePreset, 'id'>): boolean {
  return p.id.startsWith('launcher-')
}

/**
 * Roles in the research data are free text. Only "game", "game (64-bit, ...)"
 * and "legacy game exe ..." mean "the program that is the game itself";
 * "game launcher stub", anti-cheat services, servers and helpers do not.
 */
export function isGameRole(role: string): boolean {
  const r = role.trim().toLowerCase()
  return r === 'game' || r.startsWith('game (') || r.startsWith('legacy game exe')
}

export function gameExes(p: Pick<GamePreset, 'exes'>): GamePreset['exes'] {
  return p.exes.filter((e) => isGameRole(e.role))
}

export type ExeStatus =
  | { kind: 'generic' }
  | { kind: 'confirmed'; exe: string }
  | { kind: 'verified'; exe: string }
  /** No program name is verified or confirmed. `listed` are the names the research lists, unverified. */
  | { kind: 'unconfirmed'; listed: string[] }

export function exeStatus(p: GamePreset, confirmed: Readonly<Record<string, string>>): ExeStatus {
  if (isGenericPreset(p)) return { kind: 'generic' }
  const own = confirmed[p.id]
  if (own) return { kind: 'confirmed', exe: own }
  const verified = gameExes(p).find((e) => e.verified)
  if (verified) return { kind: 'verified', exe: verified.name }
  return { kind: 'unconfirmed', listed: gameExes(p).map((e) => e.name) }
}

/** The program name a profile for this preset watches, or null when nothing is verified or confirmed. */
export function resolveGameExe(p: GamePreset, confirmed: Readonly<Record<string, string>>): string | null {
  const s = exeStatus(p, confirmed)
  return s.kind === 'confirmed' || s.kind === 'verified' ? s.exe : null
}

/** Names listed for a preset (and the confirmed one), lower case, for search. */
export function knownExeNames(p: GamePreset, confirmed: Readonly<Record<string, string>>): string[] {
  const names = [...p.exes.map((e) => e.name), ...p.launcherExes.map((e) => e.name)]
  const own = confirmed[p.id]
  if (own) names.push(own)
  return [...new Set(names.map((n) => n.toLowerCase()))]
}

/** The anti-cheat line shown on cards and in the detail view: what the data says, never "safe". */
export function antiCheatLabel(p: Pick<GamePreset, 'antiCheat'>, t: Translate): string {
  const a = p.antiCheat
  if (!a || a.name === null) return t('library.antiCheat.none')
  if (a.kernel === true) return t('library.antiCheat.kernel', { name: a.name })
  if (a.kernel === false) return t('library.antiCheat.notKernel', { name: a.name })
  return t('library.antiCheat.named', { name: a.name })
}

/** "Evidence quality: news reports, medium." is part of the evidence text in the data; this pulls that phrase out. */
export function evidenceQuality(evidence: string | null): string | null {
  if (!evidence) return null
  const m = /evidence quality:s*([^.]+)./i.exec(evidence)
  return m?.[1]?.trim() ?? null
}

// ---- search and filter --------------------------------------------------------

export interface LibraryFilter {
  query: string
  genres: ReadonlySet<PresetGenre>
}

/** With `t`, the genre's name in the interface language is searched too (the English name always is). */
export function presetMatchesQuery(p: GamePreset, query: string, confirmed: Readonly<Record<string, string>> = {}, t?: Translate): boolean {
  const tokens = query
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t !== '')
  if (tokens.length === 0) return true
  const hay = [p.name, p.id.replace(/-/g, ' '), p.genre, GENRE_LABELS[p.genre], ...(t ? [genreLabel(p.genre, t).toLowerCase()] : []), ...knownExeNames(p, confirmed)].join(' | ').toLowerCase()
  // A Steam app id only matches as a whole number, so "570" does not match every id that contains it.
  const appId = p.steamAppId === null ? null : String(p.steamAppId)
  return tokens.every((t) => hay.includes(t) || (appId !== null && t === appId))
}

export function filterPresets(presets: readonly GamePreset[], filter: LibraryFilter, confirmed: Readonly<Record<string, string>> = {}, t?: Translate): GamePreset[] {
  return presets.filter((p) => (filter.genres.size === 0 || filter.genres.has(p.genre)) && presetMatchesQuery(p, filter.query, confirmed, t))
}

export interface LibrarySections {
  installed: GamePreset[]
  others: GamePreset[]
  /** generic-* presets: "any game of this kind". */
  generic: GamePreset[]
}

const byName = (a: GamePreset, b: GamePreset): number => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' })

export function sectionPresets(
  presets: readonly GamePreset[],
  installedIds: ReadonlySet<string>,
  filter: LibraryFilter,
  confirmed: Readonly<Record<string, string>> = {},
  t?: Translate
): LibrarySections {
  const shown = filterPresets(presets, filter, confirmed, t)
  return {
    installed: shown.filter((p) => !isGenericPreset(p) && installedIds.has(p.id)).sort(byName),
    others: shown.filter((p) => !isGenericPreset(p) && !installedIds.has(p.id)).sort(byName),
    generic: shown.filter(isGenericPreset).sort(byName)
  }
}

/** Genres that actually occur, in a fixed order, for the filter chips. */
export function presentGenres(presets: readonly GamePreset[]): PresetGenre[] {
  const order = Object.keys(GENRE_LABELS) as PresetGenre[]
  const have = new Set(presets.map((p) => p.genre))
  return order.filter((g) => have.has(g))
}

// ---- turning a preset into a profile --------------------------------------------

/** What the owner ticked in the detail view. */
export interface PresetSelection {
  presetId: string
  /** Program the profile watches: verified, confirmed, or (generic presets) picked from the running programs. */
  exe: string
  name: string
  bypassProfileId: string | null
  closeApps: string[]
  suspendApps: string[]
  raisePriority: boolean
  powerPlan: PowerPlanChoice
  gammaPreset: Exclude<GammaPresetId, 'custom'>
  overlay: boolean
}

/**
 * The starting ticks. Only the bypass profile is preselected, and only when the
 * data says it is recommended AND a built-in profile with that id exists.
 * Boost lists are empty (suggestions stay unticked), priority is off, the power
 * plan is "keep the current one", gamma is off, the overlay is off.
 */
export function defaultSelection(p: GamePreset, exe: string, builtInBypassIds: readonly string[]): PresetSelection {
  const bypass = p.bypass.recommended && p.bypass.profile !== null && builtInBypassIds.includes(p.bypass.profile) ? p.bypass.profile : null
  return {
    presetId: p.id,
    exe,
    name: p.name.length <= 60 ? p.name : p.name.slice(0, 60),
    bypassProfileId: bypass,
    closeApps: [],
    suspendApps: [],
    raisePriority: false,
    powerPlan: 'none',
    gammaPreset: 'off',
    overlay: false
  }
}

/** The ticks that describe an existing profile (so editing starts from what the owner already has). */
export function selectionFromProfile(game: GameProfile, p: GamePreset): PresetSelection {
  const gamma = game.gammaPreset === 'custom' ? 'off' : game.gammaPreset
  return {
    presetId: p.id,
    exe: game.exe,
    name: game.name,
    bypassProfileId: game.bypassProfileId,
    closeApps: [...game.boost.closeApps],
    suspendApps: [...game.boost.suspendApps],
    raisePriority: game.boost.enabled && game.boost.raisePriority,
    powerPlan: game.boost.enabled ? game.boost.powerPlan : 'none',
    gammaPreset: gamma,
    overlay: game.overlay
  }
}

export function boostIsEnabledBy(sel: Pick<PresetSelection, 'closeApps' | 'suspendApps' | 'raisePriority' | 'powerPlan'>): boolean {
  return sel.closeApps.length > 0 || sel.suspendApps.length > 0 || sel.raisePriority || sel.powerPlan !== 'none'
}

export class PresetSelectionError extends Error {
  override name = 'PresetSelectionError'
}

export interface BuildProfileContext {
  /** Games already stored. */
  games: readonly GameProfile[]
  bypassProfileIds: readonly string[]
  confirmedExes: Readonly<Record<string, string>>
  /** Program names running right now (lower case), used only for generic presets. */
  runningExes: ReadonlySet<string>
  /** Program names seen in the game's own install folder (lower case), used only for generic presets ("Create a basic profile"). */
  folderExes?: ReadonlySet<string>
  /** The language the refusals are written in (the main process's; tests pass English). */
  t: Translate
}

const lc = (s: string): string => s.toLowerCase()

function slugify(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 56)
  return s === '' ? 'game' : s
}

/**
 * Turn the ticked choices into an ordinary GameProfile. It can only use what
 * the preset suggests (plus what an existing profile for this game already
 * had), so a request cannot smuggle in a program name the owner was not shown.
 * Errors are raised, never swallowed.
 */
export function buildProfileFromSelection(preset: GamePreset, sel: PresetSelection, ctx: BuildProfileContext): GameProfile {
  const t = ctx.t
  if (sel.presetId !== preset.id) throw new PresetSelectionError(t('library.selection.wrongPreset', { selected: sel.presetId, preset: preset.id }))
  const generic = isGenericPreset(preset)

  // The program the profile watches must come from the data, from the owner's confirmation, or (generic) from what is running.
  const exeKey = lc(sel.exe)
  const verified = gameExes(preset).some((e) => e.verified && lc(e.name) === exeKey)
  const confirmedExe = ctx.confirmedExes[preset.id]
  const confirmed = confirmedExe !== undefined && lc(confirmedExe) === exeKey
  const running = ctx.runningExes.has(exeKey)
  const inFolder = ctx.folderExes?.has(exeKey) === true
  if (!verified && !confirmed && !(generic && (running || inFolder))) {
    throw new PresetSelectionError(
      generic ? t('library.selection.notRunning', { exe: sel.exe }) : t('library.selection.notVerified', { exe: sel.exe, game: preset.name })
    )
  }

  const sameId = generic ? undefined : ctx.games.find((g) => g.presetId === preset.id)
  const sameExe = ctx.games.find((g) => lc(g.exe) === exeKey)
  if (sameExe?.presetId && sameExe.presetId !== preset.id) {
    throw new PresetSelectionError(t('library.selection.usedByOther', { exe: sel.exe, profile: sameExe.name }))
  }
  // A generic preset serves many games, so only the program name identifies "the same game" there.
  const existing = sameId ?? sameExe

  if (sel.bypassProfileId !== null) {
    const allowed = sel.bypassProfileId === preset.bypass.profile || sel.bypassProfileId === existing?.bypassProfileId
    if (!allowed) throw new PresetSelectionError(t('library.selection.notPresetBypass', { bypass: sel.bypassProfileId }))
    if (!ctx.bypassProfileIds.includes(sel.bypassProfileId)) throw new PresetSelectionError(t('library.selection.bypassMissing', { bypass: sel.bypassProfileId }))
  }

  const allowedClose = new Set([...preset.boost.closeSuggestions.map((s) => lc(s.exe)), ...(existing?.boost.closeApps ?? []).map(lc)])
  const allowedSuspend = new Set([...preset.boost.suspendSuggestions.map((s) => lc(s.exe)), ...(existing?.boost.suspendApps ?? []).map(lc)])
  for (const e of sel.closeApps) if (!allowedClose.has(lc(e))) throw new PresetSelectionError(t('library.selection.notInClose', { exe: e, game: preset.name }))
  for (const e of sel.suspendApps) if (!allowedSuspend.has(lc(e))) throw new PresetSelectionError(t('library.selection.notInSuspend', { exe: e, game: preset.name }))
  const both = sel.closeApps.find((e) => sel.suspendApps.some((s) => lc(s) === lc(e)))
  if (both) throw new PresetSelectionError(t('library.selection.both', { exe: both }))
  const itself = [...sel.closeApps, ...sel.suspendApps].find((e) => lc(e) === exeKey)
  if (itself) throw new PresetSelectionError(t('library.selection.itself', { exe: itself }))

  const enabled = boostIsEnabledBy(sel)
  const boost: BoostConfig = {
    enabled,
    // Never turned on here: "Apply without asking" stays whatever the owner already chose, off for new profiles.
    auto: enabled ? (existing?.boost.auto ?? false) : false,
    closeApps: [...new Set(sel.closeApps)],
    suspendApps: [...new Set(sel.suspendApps)],
    raisePriority: sel.raisePriority,
    powerPlan: sel.powerPlan,
    relaunchClosed: existing?.boost.relaunchClosed ?? true
  }

  const name = sel.name.trim()
  if (name === '' || name.length > 60) throw new PresetSelectionError(t('library.selection.nameLength'))

  let id = existing?.id
  if (!id) {
    const taken = new Set(ctx.games.map((g) => g.id))
    // Per-game presets keep their own id (stable and recognisable); a generic preset serves many games, so it uses the name.
    const base = generic ? slugify(name) : preset.id
    id = base
    for (let n = 2; taken.has(id); n++) id = `${base}-${n}`.slice(0, 64)
  }

  return {
    id,
    name,
    exe: sel.exe,
    bypassProfileId: sel.bypassProfileId,
    boost,
    gammaPreset: sel.gammaPreset,
    overlay: sel.overlay,
    presetId: preset.id,
    // acgate: begin (the owner's anti-cheat choices for this game survive "Reset to preset")
    ...(existing?.antiCheatGate !== undefined ? { antiCheatGate: existing.antiCheatGate } : {}),
    ...(existing?.stopBypassBeforeGame !== undefined ? { stopBypassBeforeGame: existing.stopBypassBeforeGame } : {})
    // acgate: end
  }
}

// ---- ping targets ---------------------------------------------------------------

export const MAX_PING_TARGETS = 8

/** How a host the data lists is labelled in the interface. */
export function hostTrustLabel(verified: boolean, t: Translate): string {
  return verified ? t('library.hostTrust.verified') : t('library.hostTrust.unverified')
}

// ---- honest labels ---------------------------------------------------------------

const STEAM_DATA_HOSTS: readonly string[] = ['api.steampowered.com', 'api.steamcmd.net', 'store.steampowered.com']

export interface SourceLabel {
  kind: 'steam-data' | 'publisher-home' | 'titled'
  /** What the link shows. */
  text: string
  /** The source's own title, shown beside the label when the label replaced it. */
  detail: string | null
}

/**
 * How a source is shown. Steam's own data endpoints are "Steam data" (checked first); a bare site
 * root (empty path or "/") is a home page the research did not actually read; anything else shows
 * its title.
 */
export function sourceLabel(source: { url: string; title: string }, t: Translate): SourceLabel {
  let u: URL
  try {
    u = new URL(source.url)
  } catch {
    return { kind: 'titled', text: source.title, detail: null }
  }
  if (STEAM_DATA_HOSTS.includes(u.hostname.toLowerCase())) return { kind: 'steam-data', text: t('library.source.steamData'), detail: source.title }
  if (u.pathname === '' || u.pathname === '/') return { kind: 'publisher-home', text: t('library.source.publisherHome'), detail: source.title }
  return { kind: 'titled', text: source.title, detail: null }
}

/** "Program names: N of M verified": every program name the entry lists, whatever its role. */
export function exeQuality(p: Pick<GamePreset, 'exes' | 'confidence'>): { verified: number; total: number } {
  return { verified: p.exes.filter((e) => e.verified).length, total: p.exes.length }
}

export function dataQualityLine(p: Pick<GamePreset, 'exes' | 'confidence'>, t: Translate): string {
  const q = exeQuality(p)
  return t('library.dataQuality', { verified: q.verified, total: q.total, confidence: t(`library.dataQuality.${p.confidence}`) })
}

// ---- installed games without a preset -------------------------------------------

/** The preset a "basic profile" is based on: only the general options, everything unticked. */
export const BASIC_PROFILE_PRESET_ID = 'generic-any-game'

/**
 * Steam apps that are tools, runtimes or extras, not games. Names are matched as whole words
 * (so "Frostpunk" is not "ost" and "Demon Slayer" is not "demo").
 */
const NOT_A_GAME_NAMES = /^(steamworks common redistributables|proton\b|steam linux runtime|steamvr\b|steam controller configs|wallpaper engine\b|soundpad\b)/i
const NOT_A_GAME_WORDS = /\b(redistributables?|runtimes?|sdk|dedicated server|benchmark|demo|playtest|soundtrack|ost|tools?)\b/i

export function isSteamNonGame(name: string): boolean {
  return NOT_A_GAME_NAMES.test(name.trim()) || NOT_A_GAME_WORDS.test(name)
}
