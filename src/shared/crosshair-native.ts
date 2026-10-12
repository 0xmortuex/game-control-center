/**
 * "The in-game way": what to type or paste into a game's own crosshair settings instead of
 * (or besides) the overlay window. Pure functions, no zod (the renderer uses them directly).
 *
 *  - Counter-Strike 2: console commands for the current design (an approximation, labelled).
 *  - VALORANT: import of a crosshair profile code into a design (approximate, import only).
 *  - Other games with their own crosshair editor: the numbers to copy by eye, with the parts
 *    that are not verified labelled as such.
 *  - The honest per-game note (anti-cheat, overlay concerns) from the bundled research data.
 */
import type { GamePreset } from './preset-schema'
import { CROSSHAIR_LIMITS, type CrosshairSpec } from './crosshair-schema'
import { DEFAULT_CROSSHAIR_SPEC } from './crosshair-presets'

// ---- the rules note ------------------------------------------------------------------------------

export const CROSSHAIR_RULES_NOTE =
  "A crosshair overlay is a separate window, nothing is injected. Some games, anti-cheats and tournaments forbid crosshair overlays: check the game's rules; you use it at your own risk."

export const EXCLUSIVE_FULLSCREEN_NOTE =
  'The crosshair is a window on top of the game, so it works over borderless and windowed-fullscreen games. A game in exclusive fullscreen may hide it; switch the game to borderless or windowed fullscreen.'

// ---- which helper a game gets --------------------------------------------------------------------

export type NativeHelperKind = 'cs2' | 'valorant' | 'in-game' | 'none'

/**
 * Games the owner named as having their own crosshair editor. This is general knowledge, NOT
 * something the bundled research data states (none of its notes or tips mention a crosshair).
 */
const IN_GAME_EDITOR_IDS: readonly string[] = ['overwatch-2', 'apex-legends', 'marvel-rivals', 'the-finals', 'deadlock', 'destiny-2', 'halo-infinite']

export function nativeHelperFor(presetId: string | null | undefined): NativeHelperKind {
  if (presetId === 'counter-strike-2') return 'cs2'
  if (presetId === 'valorant') return 'valorant'
  if (presetId && IN_GAME_EDITOR_IDS.includes(presetId)) return 'in-game'
  return 'none'
}

// ---- Counter-Strike 2 ----------------------------------------------------------------------------

/**
 * How many CS2 "units" one pixel is worth. UNVERIFIED: CS2 scales these values with the screen
 * height, so 1 unit = 1 pixel at 1080p is a working assumption the notes say out loud.
 */
export const CS2_UNITS_PER_PIXEL = 1

export interface Cs2Line {
  command: string
  value: string
}

export interface Cs2Result {
  lines: Cs2Line[]
  /** What is approximate or left out, in plain words. */
  notes: string[]
  /** False when the style has no CS2 equivalent or an approximation changes how it looks. */
  exact: boolean
  /** One command per line with a comment header, for autoexec.cfg or pasting into the console. */
  cfg: string
  /** All commands on one line, separated by "; ". */
  consoleLine: string
}

function fmt(n: number): string {
  return String(Math.round(n * 10) / 10)
}

export function cs2Commands(spec: CrosshairSpec): Cs2Result {
  const notes: string[] = [
    'cl_crosshairstyle 4 is "classic static", the style where every other number applies. Style 5 is the older legacy style and is not used.',
    `Sizes are converted at ${CS2_UNITS_PER_PIXEL} CS2 unit per pixel at 1080p (not verified). CS2 scales them with your screen height, so check the result in a practice match and adjust cl_crosshairsize, cl_crosshairthickness and cl_crosshairgap.`
  ]
  let exact = true
  const u = CS2_UNITS_PER_PIXEL * spec.scale
  let size = spec.armLength * u
  let gap = spec.gap * u
  let dot = spec.centerDot.enabled
  let tShape = false

  switch (spec.style) {
    case 'gap-cross':
      break
    case 't-shape':
      tShape = true
      break
    case 'cross':
      exact = false
      gap = 0
      notes.push('A cross without a gap is approximated with gap 0. CS2 may leave a small space in the middle; lower cl_crosshairgap to close it.')
      break
    case 'dot':
      size = 0
      gap = 0
      dot = true
      break
    case 'ring':
    case 'square':
    case 'chevron':
      exact = false
      size = Math.max(2, Math.round(spec.armLength / 2)) * u
      gap = Math.round(spec.armLength / 2) * u
      notes.push(`CS2 has no ${spec.style} crosshair. This block gives an open cross of about the same overall size instead.`)
      break
    case 'grid':
      exact = false
      size = 0
      gap = 0
      dot = true
      notes.push('CS2 has no custom pixel grid crosshair. This block gives a dot of the grid cell size instead.')
      break
  }

  let outlineThickness = spec.outline.thickness * spec.scale
  if (outlineThickness > 3) {
    notes.push(`CS2 takes an outline thickness of 3 at most, so cl_crosshair_outlinethickness is 3 (the design has ${fmt(outlineThickness)}).`)
    outlineThickness = 3
  }
  if (spec.outline.enabled && spec.outline.color.toLowerCase() !== '#000000') {
    notes.push('CS2 outlines are always black; the design\'s outline colour is not used.')
    exact = false
  }
  if (spec.shadow) notes.push('CS2 has no drop shadow option; the shadow is left out.')
  if (spec.centerDot.enabled && spec.centerDot.size !== spec.thickness && spec.style !== 'dot' && spec.style !== 'grid') {
    notes.push('The centre dot in CS2 is as thick as the lines; its separate size is not carried over.')
    exact = false
  }

  const r = parseInt(spec.color.slice(1, 3), 16)
  const g = parseInt(spec.color.slice(3, 5), 16)
  const b = parseInt(spec.color.slice(5, 7), 16)
  const lines: Cs2Line[] = [
    { command: 'cl_crosshairstyle', value: '4' },
    { command: 'cl_crosshairsize', value: fmt(size) },
    { command: 'cl_crosshairthickness', value: fmt(spec.thickness * u) },
    { command: 'cl_crosshairgap', value: fmt(gap) },
    { command: 'cl_crosshair_drawoutline', value: spec.outline.enabled ? '1' : '0' },
    { command: 'cl_crosshair_outlinethickness', value: fmt(outlineThickness) },
    { command: 'cl_crosshaircolor', value: '5' },
    { command: 'cl_crosshaircolor_r', value: String(r) },
    { command: 'cl_crosshaircolor_g', value: String(g) },
    { command: 'cl_crosshaircolor_b', value: String(b) },
    { command: 'cl_crosshairalpha', value: String(Math.round(spec.opacity * 255)) },
    { command: 'cl_crosshairdot', value: dot ? '1' : '0' },
    { command: 'cl_crosshair_t', value: tShape ? '1' : '0' }
  ]
  const body = lines.map((l) => `${l.command} ${l.value}`)
  return {
    lines,
    notes,
    exact,
    cfg: ['// Crosshair from Game Control Center (an approximation; see the notes in the app)', ...body].join('\n'),
    consoleLine: body.join('; ')
  }
}

// ---- VALORANT --------------------------------------------------------------------------------------

export class ValorantCodeError extends Error {
  override name = 'ValorantCodeError'
}

export interface ValorantImport {
  spec: CrosshairSpec
  /** Always true: the code format is not documented by Riot and a design here is not the game's. */
  approximate: true
  /** What was read but not used, and fields that were not understood. */
  ignored: string[]
  /** Other plain-words remarks about the conversion. */
  notes: string[]
}

/** Colour preset index -> colour. Approximate: the game's exact shades are not published. */
const VALORANT_COLORS: readonly { name: string; hex: string }[] = [
  { name: 'white', hex: '#ffffff' },
  { name: 'green', hex: '#00ff00' },
  { name: 'yellow green', hex: '#7fff00' },
  { name: 'green yellow', hex: '#bfff00' },
  { name: 'yellow', hex: '#ffff00' },
  { name: 'cyan', hex: '#00ffff' },
  { name: 'pink', hex: '#ff00ff' },
  { name: 'red', hex: '#ff0000' }
]

const IGNORED_LABELS: Record<string, string> = {
  f: 'fade with firing error',
  s: 'a setting this importer does not use',
  m: 'movement error',
  '0m': 'inner lines movement error',
  '0f': 'inner lines firing error',
  '1m': 'outer lines movement error',
  '1f': 'outer lines firing error',
  o: 'outline opacity (outlines here are solid)',
  a: 'centre dot opacity'
}

const KNOWN_KEYS = new Set(['c', 'u', 'h', 't', 'd', 'z', '0b', '0t', '0l', '0o', '0a', '1b', '1t', '1l', '1o', '1a'])

function clampNote(label: string, raw: number, lo: number, hi: number, notes: string[]): number {
  const v = Math.round(raw)
  if (v < lo || v > hi) {
    const used = Math.min(hi, Math.max(lo, v))
    notes.push(`${label} ${raw} was shortened to ${used}, the limit of this designer.`)
    return used
  }
  return v
}

export function parseValorantCode(text: string): ValorantImport {
  const trimmed = text.trim()
  if (trimmed === '') throw new ValorantCodeError('The code is empty. Paste a VALORANT crosshair profile code (it looks like 0;P;c;5;h;0;...).')
  if (/^GCC-/i.test(trimmed)) {
    throw new ValorantCodeError('That is a Game Control Center share code, not a VALORANT profile code. Use "Import a share code" instead.')
  }
  const tokens = trimmed.split(';').map((t) => t.trim())
  while (tokens.length > 0 && tokens[tokens.length - 1] === '') tokens.pop()
  if (tokens.length < 3) {
    throw new ValorantCodeError('This does not look like a VALORANT crosshair profile code. It should have several parts separated by semicolons, like 0;P;c;5;h;0;0l;4;0o;2.')
  }

  // Pairs belong to the section named by the last lone capital letter before them (P = primary).
  const sections: Record<string, [string, string][]> = {}
  let section: string | null = null
  const globalPairs: [string, string][] = []
  const malformed: string[] = []
  let i = /^\d+$/.test(tokens[0] ?? '') ? 1 : 0
  while (i < tokens.length) {
    const t = tokens[i] ?? ''
    if (/^[PAS]$/.test(t)) {
      section = t
      sections[t] ??= []
      i += 1
      continue
    }
    const value = tokens[i + 1]
    if (t === '' || value === undefined) {
      malformed.push(t === '' ? '(empty part)' : `${t} (no value)`)
      i += 1
      continue
    }
    ;(section === null ? globalPairs : (sections[section] ??= [])).push([t, value])
    i += 2
  }
  const primary = sections['P'] ?? (section === null ? globalPairs : [])
  const ignored: string[] = []
  const notes: string[] = []
  for (const m of malformed) ignored.push(`${m}: not understood`)
  if (sections['P'] !== undefined) for (const [k, v] of globalPairs) ignored.push(`${k};${v}: ${IGNORED_LABELS[k] ?? 'unknown field'}`)
  if (sections['A'] !== undefined) notes.push('The ADS (aiming down sights) crosshair in this code was not read; only the primary crosshair is imported.')
  if (sections['S'] !== undefined) notes.push('The sniper scope crosshair in this code was not read; only the primary crosshair is imported.')

  const map = new Map<string, string>()
  let understood = 0
  for (const [k, v] of primary) {
    if (KNOWN_KEYS.has(k)) {
      map.set(k, v)
    } else if (k in IGNORED_LABELS) {
      ignored.push(`${k};${v}: ${IGNORED_LABELS[k]}`)
      understood += 1
    } else {
      ignored.push(`${k};${v}: unknown field`)
    }
  }
  const num = (k: string): number | undefined => {
    const v = map.get(k)
    if (v === undefined) return undefined
    const n = Number(v)
    if (v === '' || !Number.isFinite(n)) {
      ignored.push(`${k};${v}: not a number`)
      map.delete(k)
      return undefined
    }
    understood += 1
    return n
  }

  // colour
  let color = VALORANT_COLORS[0]?.hex ?? '#ffffff'
  const preset = num('c')
  if (preset !== undefined) {
    if (preset === 8) {
      const u = map.get('u')
      const m = u === undefined ? null : /^([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(u)
      if (m?.[1]) {
        color = `#${m[1].toLowerCase()}`
        understood += 1
        if (m[2] !== undefined && m[2].toLowerCase() !== 'ff') notes.push('The custom colour has its own transparency; only its colour is used. Set the opacity in the designer.')
      } else {
        notes.push('The code asks for a custom colour (c;8) but its hex value is missing or not valid, so white is used.')
      }
    } else if (VALORANT_COLORS[preset] !== undefined) {
      color = VALORANT_COLORS[preset]?.hex ?? color
    } else {
      ignored.push(`c;${preset}: unknown colour preset`)
      understood -= 1
    }
  }

  const outlineOn = num('h')
  const outlineThickness = num('t')
  const dotOn = num('d')
  const dotSize = num('z')
  const innerOn = num('0b')
  const innerThickness = num('0t')
  const innerLength = num('0l')
  const innerOffset = num('0o')
  const innerOpacity = num('0a')
  const outerOn = num('1b')
  const outerThickness = num('1t')
  const outerLength = num('1l')
  const outerOffset = num('1o')
  const outerOpacity = num('1a')

  if (understood === 0) {
    throw new ValorantCodeError('No known VALORANT crosshair fields were found in this text, so nothing was imported. Check that the whole code was copied.')
  }

  const innerShown = innerOn === undefined ? true : innerOn !== 0
  const outerShown = outerOn === undefined ? false : outerOn !== 0
  const useOuter = !innerShown && outerShown
  if (innerShown && outerShown) notes.push('Outer lines were left out: a design here has one set of lines, and the inner lines were used.')
  if (useOuter) notes.push('The inner lines are off, so the outer lines were used as the lines of this design.')

  const L = CROSSHAIR_LIMITS
  const lineShown = innerShown || outerShown
  const dotShown = dotOn !== undefined && dotOn !== 0
  const length = clampNote('Line length', (useOuter ? outerLength : innerLength) ?? (useOuter ? 2 : 6), L.armLength.min, L.armLength.max, notes)
  const thickness = clampNote('Line thickness', (useOuter ? outerThickness : innerThickness) ?? 2, L.thickness.min, L.thickness.max, notes)
  const offset = clampNote('Line offset', (useOuter ? outerOffset : innerOffset) ?? 3, L.gap.min, L.gap.max, notes)
  const opacityRaw = (useOuter ? outerOpacity : innerOpacity) ?? 1
  const opacity = Math.min(L.opacity.max, Math.max(L.opacity.min, opacityRaw))
  if (opacityRaw < L.opacity.min) notes.push(`Opacity ${opacityRaw} was raised to ${L.opacity.min}, the lowest this designer shows.`)
  const dotThickness = clampNote('Centre dot size', dotSize ?? 2, L.dotSize.min, L.dotSize.max, notes)
  const outlineThick = clampNote('Outline thickness', outlineThickness ?? 1, L.outlineThickness.min, L.outlineThickness.max, notes)

  if (!lineShown && !dotShown) notes.push('This code shows no lines and no centre dot, so the imported design draws nothing. Turn a line or the dot on in the designer.')
  if (outlineOn === undefined) notes.push('The code does not say whether outlines are on; they are imported as on (assumed default).')
  notes.push('Fields the code leaves out use the defaults assumed here (white, inner lines 6 long and 2 thick with offset 3, no centre dot).')

  const dotOnly = !lineShown && dotShown
  const spec: CrosshairSpec = {
    ...DEFAULT_CROSSHAIR_SPEC,
    style: dotOnly ? 'dot' : 'gap-cross',
    armLength: lineShown ? length : 0,
    thickness: dotOnly ? dotThickness : thickness,
    gap: offset,
    outline: { enabled: outlineOn === undefined ? true : outlineOn !== 0, color: '#000000', thickness: outlineThick },
    centerDot: { enabled: dotShown && !dotOnly, size: dotThickness },
    opacity,
    color
  }
  return { spec, approximate: true, ignored, notes }
}

// ---- other games with their own editor -------------------------------------------------------------

export interface InGameHints {
  values: { label: string; value: string }[]
  /** Always false: the setting names and ranges are not verified by this app. */
  verified: false
  caveat: string
}

const STYLE_NAMES: Record<CrosshairSpec['style'], string> = {
  cross: 'Cross (lines meet in the middle)',
  'gap-cross': 'Cross with a gap in the middle',
  dot: 'Dot',
  ring: 'Ring',
  't-shape': 'T-shape',
  chevron: 'Chevron',
  square: 'Square',
  grid: 'Custom pixel grid'
}

export function inGameEditorHints(spec: CrosshairSpec): InGameHints {
  const px = (n: number): string => `${Math.round(n * spec.scale)} px`
  const values: { label: string; value: string }[] = [
    { label: 'Style', value: STYLE_NAMES[spec.style] },
    { label: 'Colour', value: spec.color },
    { label: 'Thickness', value: px(spec.thickness) }
  ]
  if (spec.style === 'cross' || spec.style === 'gap-cross' || spec.style === 't-shape' || spec.style === 'chevron') {
    values.push({ label: 'Length', value: px(spec.armLength) })
  }
  if (spec.style === 'gap-cross' || spec.style === 't-shape') values.push({ label: 'Gap', value: px(spec.gap) })
  if (spec.style === 'ring' || spec.style === 'square') values.push({ label: 'Size', value: px(spec.armLength) })
  values.push({ label: 'Opacity', value: `${Math.round(spec.opacity * 100)}%` })
  values.push({ label: 'Outline', value: spec.outline.enabled ? `on, ${px(spec.outline.thickness)}` : 'off' })
  values.push({ label: 'Centre dot', value: spec.centerDot.enabled || spec.style === 'dot' ? `on, ${px(spec.centerDot.size)}` : 'off' })
  return {
    values,
    verified: false,
    caveat:
      "Unverified: this game is reported to have its own crosshair settings, but its setting names, ranges and units are not checked here (the bundled research data has nothing on them). Pixel values are what you see on a 1080p screen at 100%; set them by eye in the game's own settings."
  }
}

// ---- the honest per-game note ----------------------------------------------------------------------

export interface CrosshairGameNote {
  /** "Anti-cheat: Riot Vanguard (kernel-mode)" and the like. */
  antiCheat: string
  overlayConcern: 'listed' | 'not-documented' | 'none-listed'
  /** One sentence, e.g. "Overlay concerns: not documented." */
  overlayLine: string
  /** The research data's own note about overlays for this game, verbatim ("" when none). */
  dataNote: string
  rules: string
}

const NOT_DOCUMENTED_RE = /not documented|undocumented|not known|unknown|not confirmed|unverified/i

export function crosshairGameNote(preset: GamePreset | null): CrosshairGameNote {
  const rules = CROSSHAIR_RULES_NOTE
  if (!preset) {
    return {
      antiCheat: 'Anti-cheat: this game has no library entry, so its anti-cheat is not known here.',
      overlayConcern: 'not-documented',
      overlayLine: 'Overlay concerns: not documented.',
      dataNote: '',
      rules
    }
  }
  const ac = preset.antiCheat
  let antiCheat: string
  if (ac === null) antiCheat = 'Anti-cheat: the research names none for this game.'
  else if (/^not documented/i.test(ac.name ?? '')) antiCheat = 'Anti-cheat: not documented in the sources found.'
  else {
    const kernel = ac.kernel === true ? ' (kernel-mode)' : ac.kernel === false ? ' (user-mode)' : ' (kernel-mode: not stated)'
    antiCheat = `Anti-cheat: ${ac.name ?? 'unnamed'}${kernel}`
  }
  const dataNote = preset.overlay.notes ?? ''
  if (ac?.gccConcerns.includes('overlay')) {
    return {
      antiCheat,
      overlayConcern: 'listed',
      overlayLine: 'Overlay concerns: listed in the research data for this game\'s anti-cheat. Read the note below before using any overlay.',
      dataNote,
      rules
    }
  }
  const undocumented = ac !== null && (/^not documented/i.test(ac.name ?? '') || NOT_DOCUMENTED_RE.test(dataNote))
  if (undocumented) return { antiCheat, overlayConcern: 'not-documented', overlayLine: 'Overlay concerns: not documented.', dataNote, rules }
  return { antiCheat, overlayConcern: 'none-listed', overlayLine: 'Overlay concerns: none listed in the research data.', dataNote, rules }
}

/** The games the owner named as having their own crosshair editor (general knowledge, not in the bundled data). */
export const IN_GAME_EDITOR_GAMES: readonly { id: string; name: string }[] = [
  { id: 'overwatch-2', name: 'Overwatch 2' },
  { id: 'apex-legends', name: 'Apex Legends' },
  { id: 'marvel-rivals', name: 'Marvel Rivals' },
  { id: 'the-finals', name: 'The Finals' },
  { id: 'deadlock', name: 'Deadlock' },
  { id: 'destiny-2', name: 'Destiny 2' },
  { id: 'halo-infinite', name: 'Halo Infinite' }
]
