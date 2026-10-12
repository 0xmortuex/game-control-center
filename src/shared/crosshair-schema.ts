/**
 * Crosshair data shapes. Self-contained (imports only zod) so schemas.ts can build on it.
 *
 * Every length is in PHYSICAL screen pixels at size scale 1: a thickness of 2 is two real
 * pixels whatever the Windows display scaling is. The overlay window turns that into
 * device-independent pixels itself (see crosshair-geometry.ts).
 */
import { z } from 'zod'

export const CROSSHAIR_STYLES = ['cross', 'gap-cross', 'dot', 'ring', 't-shape', 'chevron', 'square', 'grid'] as const
export type CrosshairStyle = (typeof CROSSHAIR_STYLES)[number]

export const CROSSHAIR_LIMITS = {
  armLength: { min: 0, max: 40 },
  thickness: { min: 1, max: 12 },
  gap: { min: 0, max: 30 },
  outlineThickness: { min: 1, max: 4 },
  dotSize: { min: 1, max: 12 },
  opacity: { min: 0.1, max: 1 },
  scale: { min: 0.5, max: 4 },
  rotation: { min: 0, max: 359 },
  gridSize: { min: 3, max: 15 },
  offset: { min: -600, max: 600 }
} as const

const L = CROSSHAIR_LIMITS

export const hexColorSchema = z.string().regex(/^#[0-9a-f]{6}$/, 'a colour such as #00ff66 (lower case, six digits)')

export const crosshairSpecSchema = z
  .object({
    style: z.enum(CROSSHAIR_STYLES),
    /** Arm length (cross styles), ring radius, or half of the square's side. */
    armLength: z.number().int().min(L.armLength.min).max(L.armLength.max),
    /** Line thickness; the dot's side for the dot style; a cell's side for the grid style. */
    thickness: z.number().int().min(L.thickness.min).max(L.thickness.max),
    /** Distance from the centre to where each arm starts. */
    gap: z.number().int().min(L.gap.min).max(L.gap.max),
    outline: z.object({
      enabled: z.boolean(),
      color: hexColorSchema,
      thickness: z.number().int().min(L.outlineThickness.min).max(L.outlineThickness.max)
    }),
    centerDot: z.object({
      enabled: z.boolean(),
      size: z.number().int().min(L.dotSize.min).max(L.dotSize.max)
    }),
    opacity: z.number().min(L.opacity.min).max(L.opacity.max),
    color: hexColorSchema,
    /** Multiplies every length; sizes are rounded to whole pixels afterwards. */
    scale: z.number().min(L.scale.min).max(L.scale.max),
    /** Degrees, used by the chevron style. */
    rotation: z.number().int().min(L.rotation.min).max(L.rotation.max),
    shadow: z.boolean(),
    /** Custom pixel grid: size x size cells, row by row, "1" = filled. Used by the grid style. */
    grid: z
      .object({
        size: z.number().int().min(L.gridSize.min).max(L.gridSize.max),
        cells: z.string().regex(/^[01]+$/, 'cells are 0 and 1 only').max(225)
      })
      .refine((g) => g.cells.length === g.size * g.size, 'the grid needs size x size cells')
  })
  .strict()
export type CrosshairSpec = z.infer<typeof crosshairSpecSchema>

export const crosshairIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'id: lowercase letters, digits and dashes')

/** A crosshair the owner saved. Stock presets ship with the app (ids start with "stock-") and are never stored. */
export const userCrosshairSchema = z
  .object({
    id: crosshairIdSchema.refine((s) => !s.startsWith('stock-'), 'ids starting with "stock-" are reserved for the built-in presets'),
    name: z.string().trim().min(1).max(40),
    spec: crosshairSpecSchema
  })
  .strict()
export type UserCrosshair = z.infer<typeof userCrosshairSchema>

/** A game profile's crosshair choice. Absent = none; `show` is off unless the owner turned it on. */
export const gameCrosshairSchema = z
  .object({
    presetId: crosshairIdSchema,
    show: z.boolean()
  })
  .strict()
export type GameCrosshair = z.infer<typeof gameCrosshairSchema>

export const crosshairSettingsSchema = z
  .object({
    hotkey: z
      .string()
      .regex(/^((CommandOrControl|Control|Ctrl|Alt|Shift|Super)\+){1,3}([A-Z0-9]|F([1-9]|1[0-2]))$/, 'use e.g. CommandOrControl+Shift+X'),
    /** The preset the hotkey and the tray show. null = none chosen yet. */
    defaultPresetId: crosshairIdSchema.nullable(),
    /** Windows display id; null = automatic (the game window's display, else the main display). */
    displayId: z.number().int().min(0).nullable(),
    /** Physical pixels from the display centre (positive = right / down). */
    offsetX: z.number().int().min(L.offset.min).max(L.offset.max),
    offsetY: z.number().int().min(L.offset.min).max(L.offset.max)
  })
  .strict()
export type CrosshairSettings = z.infer<typeof crosshairSettingsSchema>

export const DEFAULT_CROSSHAIR_SETTINGS: CrosshairSettings = {
  hotkey: 'CommandOrControl+Shift+X',
  defaultPresetId: null,
  displayId: null,
  offsetX: 0,
  offsetY: 0
}

/** The JSON file format of an exported crosshair. */
export const crosshairFileSchema = z
  .object({
    format: z.literal('gcc-crosshair'),
    version: z.literal(1),
    name: z.string().trim().min(1).max(40),
    spec: crosshairSpecSchema
  })
  .strict()
export type CrosshairFile = z.infer<typeof crosshairFileSchema>

export interface DisplayInfo {
  id: number
  label: string
  primary: boolean
  /** DIP rectangle. */
  bounds: { x: number; y: number; width: number; height: number }
  scaleFactor: number
}

/** What the crosshair overlay is doing right now (shown on the Crosshair page and the dashboard). */
export interface CrosshairStatus {
  visible: boolean
  /** Why it is showing: the hotkey/tray/button, a running game's profile, or the designer's preview. */
  source: 'manual' | 'game' | 'preview' | null
  presetName: string | null
  gameName: string | null
  displayLabel: string | null
  /** How the display was chosen. */
  displayHow: 'chosen' | 'game-window' | 'primary' | null
  /** The last problem in plain words (could not show, preset missing ...). null when fine. */
  error: string | null
}
