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
import type { I18n, Translate } from './i18n'

/** The translator and number formatter of the caller's language (renderer: useI18n(); tests: i18nFor('en')). */
type Lang = Pick<I18n, 't' | 'fmt'>

// ---- the rules note ------------------------------------------------------------------------------

export function crosshairRulesNote(t: Translate): string {
  return t('crosshair.rulesNote')
}

export function exclusiveFullscreenNote(t: Translate): string {
  return t('crosshair.exclusiveFullscreenNote')
}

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

/** A number as a CS2 console value (always with a decimal point: it is a command, not text). */
function fmt(n: number): string {
  return String(Math.round(n * 10) / 10)
}

export function cs2Commands(spec: CrosshairSpec, { t, fmt: f }: Lang): Cs2Result {
  const notes: string[] = [t('crosshair.cs2.note.style'), t('crosshair.cs2.note.units', { units: f.number(CS2_UNITS_PER_PIXEL) })]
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
      notes.push(t('crosshair.cs2.note.cross'))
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
      notes.push(t(`crosshair.cs2.note.${spec.style}`))
      break
    case 'grid':
      exact = false
      size = 0
      gap = 0
      dot = true
      notes.push(t('crosshair.cs2.note.grid'))
      break
  }

  let outlineThickness = spec.outline.thickness * spec.scale
  if (outlineThickness > 3) {
    notes.push(t('crosshair.cs2.note.outlineMax', { value: f.number(Math.round(outlineThickness * 10) / 10) }))
    outlineThickness = 3
  }
  if (spec.outline.enabled && spec.outline.color.toLowerCase() !== '#000000') {
    notes.push(t('crosshair.cs2.note.outlineBlack'))
    exact = false
  }
  if (spec.shadow) notes.push(t('crosshair.cs2.note.shadow'))
  if (spec.centerDot.enabled && spec.centerDot.size !== spec.thickness && spec.style !== 'dot' && spec.style !== 'grid') {
    notes.push(t('crosshair.cs2.note.dot'))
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

/** Fields this importer knows and leaves out on purpose; each has a label `crosshair.val.field.<key>`. */
const IGNORED_KEYS = ['f', 's', 'm', '0m', '0f', '1m', '1f', 'o', 'a'] as const
type IgnoredKey = (typeof IGNORED_KEYS)[number]
function isIgnoredKey(k: string): k is IgnoredKey {
  return (IGNORED_KEYS as readonly string[]).includes(k)
}

const KNOWN_KEYS = new Set(['c', 'u', 'h', 't', 'd', 'z', '0b', '0t', '0l', '0o', '0a', '1b', '1t', '1l', '1o', '1a'])

function clampNote(label: string, raw: number, lo: number, hi: number, notes: string[], { t, fmt: f }: Lang): number {
  const v = Math.round(raw)
  if (v < lo || v > hi) {
    const used = Math.min(hi, Math.max(lo, v))
    notes.push(t('crosshair.val.note.clamp', { label, raw: f.number(raw), used: f.number(used) }))
    return used
  }
  return v
}

export function parseValorantCode(text: string, lang: Lang): ValorantImport {
  const { t, fmt: f } = lang
  const trimmed = text.trim()
  if (trimmed === '') throw new ValorantCodeError(t('crosshair.val.err.empty'))
  if (/^GCC-/i.test(trimmed)) {
    throw new ValorantCodeError(t('crosshair.val.err.gcc'))
  }
  const tokens = trimmed.split(';').map((part) => part.trim())
  while (tokens.length > 0 && tokens[tokens.length - 1] === '') tokens.pop()
  if (tokens.length < 3) {
    throw new ValorantCodeError(t('crosshair.val.err.notCode'))
  }
  const item = (field: string, why: string): string => t('crosshair.val.field.item', { field, why })
  const label = (k: string): string => (isIgnoredKey(k) ? t(`crosshair.val.field.${k}`) : t('crosshair.val.field.unknown'))

  // Pairs belong to the section named by the last lone capital letter before them (P = primary).
  const sections: Record<string, [string, string][]> = {}
  let section: string | null = null
  const globalPairs: [string, string][] = []
  const malformed: string[] = []
  let i = /^\d+$/.test(tokens[0] ?? '') ? 1 : 0
  while (i < tokens.length) {
    const tok = tokens[i] ?? ''
    if (/^[PAS]$/.test(tok)) {
      section = tok
      sections[tok] ??= []
      i += 1
      continue
    }
    const value = tokens[i + 1]
    if (tok === '' || value === undefined) {
      malformed.push(tok === '' ? t('crosshair.val.field.emptyPart') : t('crosshair.val.field.noValue', { key: tok }))
      i += 1
      continue
    }
    ;(section === null ? globalPairs : (sections[section] ??= [])).push([tok, value])
    i += 2
  }
  const primary = sections['P'] ?? (section === null ? globalPairs : [])
  const ignored: string[] = []
  const notes: string[] = []
  for (const m of malformed) ignored.push(item(m, t('crosshair.val.field.notUnderstood')))
  if (sections['P'] !== undefined) for (const [k, v] of globalPairs) ignored.push(item(`${k};${v}`, label(k)))
  if (sections['A'] !== undefined) notes.push(t('crosshair.val.note.ads'))
  if (sections['S'] !== undefined) notes.push(t('crosshair.val.note.sniper'))

  const map = new Map<string, string>()
  let understood = 0
  for (const [k, v] of primary) {
    if (KNOWN_KEYS.has(k)) {
      map.set(k, v)
    } else if (isIgnoredKey(k)) {
      ignored.push(item(`${k};${v}`, label(k)))
      understood += 1
    } else {
      ignored.push(item(`${k};${v}`, t('crosshair.val.field.unknown')))
    }
  }
  const num = (k: string): number | undefined => {
    const v = map.get(k)
    if (v === undefined) return undefined
    const n = Number(v)
    if (v === '' || !Number.isFinite(n)) {
      ignored.push(item(`${k};${v}`, t('crosshair.val.field.notNumber')))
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
        if (m[2] !== undefined && m[2].toLowerCase() !== 'ff') notes.push(t('crosshair.val.note.customAlpha'))
      } else {
        notes.push(t('crosshair.val.note.customMissing'))
      }
    } else if (VALORANT_COLORS[preset] !== undefined) {
      color = VALORANT_COLORS[preset]?.hex ?? color
    } else {
      ignored.push(item(`c;${preset}`, t('crosshair.val.field.unknownColour')))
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
    throw new ValorantCodeError(t('crosshair.val.err.noFields'))
  }

  const innerShown = innerOn === undefined ? true : innerOn !== 0
  const outerShown = outerOn === undefined ? false : outerOn !== 0
  const useOuter = !innerShown && outerShown
  if (innerShown && outerShown) notes.push(t('crosshair.val.note.outerLeftOut'))
  if (useOuter) notes.push(t('crosshair.val.note.outerUsed'))

  const L = CROSSHAIR_LIMITS
  const lineShown = innerShown || outerShown
  const dotShown = dotOn !== undefined && dotOn !== 0
  const length = clampNote(t('crosshair.val.label.length'), (useOuter ? outerLength : innerLength) ?? (useOuter ? 2 : 6), L.armLength.min, L.armLength.max, notes, lang)
  const thickness = clampNote(t('crosshair.val.label.thickness'), (useOuter ? outerThickness : innerThickness) ?? 2, L.thickness.min, L.thickness.max, notes, lang)
  const offset = clampNote(t('crosshair.val.label.offset'), (useOuter ? outerOffset : innerOffset) ?? 3, L.gap.min, L.gap.max, notes, lang)
  const opacityRaw = (useOuter ? outerOpacity : innerOpacity) ?? 1
  const opacity = Math.min(L.opacity.max, Math.max(L.opacity.min, opacityRaw))
  if (opacityRaw < L.opacity.min) notes.push(t('crosshair.val.note.opacity', { raw: f.number(opacityRaw), min: f.number(L.opacity.min) }))
  const dotThickness = clampNote(t('crosshair.val.label.dot'), dotSize ?? 2, L.dotSize.min, L.dotSize.max, notes, lang)
  const outlineThick = clampNote(t('crosshair.val.label.outline'), outlineThickness ?? 1, L.outlineThickness.min, L.outlineThickness.max, notes, lang)

  if (!lineShown && !dotShown) notes.push(t('crosshair.val.note.nothing'))
  if (outlineOn === undefined) notes.push(t('crosshair.val.note.outlineAssumed'))
  notes.push(t('crosshair.val.note.defaults'))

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

export function inGameEditorHints(spec: CrosshairSpec, { t, fmt: f }: Lang): InGameHints {
  const px = (n: number): string => t('crosshair.unit.px', { value: f.number(Math.round(n * spec.scale)) })
  const values: { label: string; value: string }[] = [
    { label: t('crosshair.hint.style'), value: t(`crosshair.hint.style.${spec.style}`) },
    { label: t('crosshair.hint.colour'), value: spec.color },
    { label: t('crosshair.hint.thickness'), value: px(spec.thickness) }
  ]
  if (spec.style === 'cross' || spec.style === 'gap-cross' || spec.style === 't-shape' || spec.style === 'chevron') {
    values.push({ label: t('crosshair.hint.length'), value: px(spec.armLength) })
  }
  if (spec.style === 'gap-cross' || spec.style === 't-shape') values.push({ label: t('crosshair.hint.gap'), value: px(spec.gap) })
  if (spec.style === 'ring' || spec.style === 'square') values.push({ label: t('crosshair.hint.size'), value: px(spec.armLength) })
  values.push({ label: t('crosshair.hint.opacity'), value: f.percent(Math.round(spec.opacity * 100)) })
  values.push({ label: t('crosshair.hint.outline'), value: spec.outline.enabled ? t('crosshair.hint.on', { size: px(spec.outline.thickness) }) : t('crosshair.hint.off') })
  values.push({
    label: t('crosshair.hint.centreDot'),
    value: spec.centerDot.enabled || spec.style === 'dot' ? t('crosshair.hint.on', { size: px(spec.centerDot.size) }) : t('crosshair.hint.off')
  })
  return { values, verified: false, caveat: t('crosshair.hint.caveat') }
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

export function crosshairGameNote(preset: GamePreset | null, t: Translate): CrosshairGameNote {
  const rules = crosshairRulesNote(t)
  if (!preset) {
    return {
      antiCheat: t('crosshair.gameNote.noEntry'),
      overlayConcern: 'not-documented',
      overlayLine: t('crosshair.gameNote.overlayNotDocumented'),
      dataNote: '',
      rules
    }
  }
  const ac = preset.antiCheat
  let antiCheat: string
  if (ac === null) antiCheat = t('crosshair.gameNote.noneNamed')
  else if (/^not documented/i.test(ac.name ?? '')) antiCheat = t('crosshair.gameNote.notDocumented')
  else {
    const name = ac.name ?? t('crosshair.gameNote.unnamed')
    antiCheat = ac.kernel === true ? t('crosshair.gameNote.kernel', { name }) : ac.kernel === false ? t('crosshair.gameNote.user', { name }) : t('crosshair.gameNote.unknownMode', { name })
  }
  const dataNote = preset.overlay.notes ?? ''
  if (ac?.gccConcerns.includes('overlay')) {
    return {
      antiCheat,
      overlayConcern: 'listed',
      overlayLine: t('crosshair.gameNote.overlayListed'),
      dataNote,
      rules
    }
  }
  const undocumented = ac !== null && (/^not documented/i.test(ac.name ?? '') || NOT_DOCUMENTED_RE.test(dataNote))
  if (undocumented) return { antiCheat, overlayConcern: 'not-documented', overlayLine: t('crosshair.gameNote.overlayNotDocumented'), dataNote, rules }
  return { antiCheat, overlayConcern: 'none-listed', overlayLine: t('crosshair.gameNote.overlayNone'), dataNote, rules }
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
