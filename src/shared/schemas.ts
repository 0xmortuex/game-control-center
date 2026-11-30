/**
 * Data schemas. Everything stored on disk and everything that crosses the
 * IPC boundary is described here once; TypeScript types are inferred from it.
 * The renderer imports these with `import type` only, so zod never ships there.
 */
import { z } from 'zod'
import { crosshairSettingsSchema, gameCrosshairSchema, userCrosshairSchema } from './crosshair-schema'
import { LANGUAGES } from './i18n/types'

export * from './crosshair-schema'

export const idSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'id: lowercase letters, digits and dashes')

/** A bare Windows executable file name such as "RobloxPlayerBeta.exe". */
export const exeNameSchema = z
  .string()
  .max(128)
  .regex(/^[^\\/:*?"<>|\r\n]+\.exe$/i, 'must be an .exe file name without a folder')

const hostnameRe = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i
export const hostSchema = z.string().regex(hostnameRe, 'must be a host name or IPv4 address')

export const ipv4Schema = z.ipv4()

/** Electron accelerator limited to modifier(s) + one key. */
export const acceleratorSchema = z
  .string()
  .regex(
    /^((CommandOrControl|Control|Ctrl|Alt|Shift|Super)\+){1,3}([A-Z0-9]|F([1-9]|1[0-2]))$/,
    'use e.g. CommandOrControl+Shift+O'
  )

export const bypassProfileSchema = z.object({
  id: idSchema,
  name: z.string().min(1).max(60),
  /** winws arguments, one per entry, e.g. "--dpi-desync=fake,split2". */
  args: z.array(z.string().min(2).max(300)).min(1).max(60),
  builtIn: z.boolean()
})
export type BypassProfile = z.infer<typeof bypassProfileSchema>

export const gammaSettingsSchema = z.object({
  /** Exponent applied as x^(1/gamma). 1 = unchanged, >1 brightens shadows. */
  gamma: z.number().min(0.5).max(2.5),
  /** Added after the curve, -0.3 .. 0.3 of full scale. */
  brightness: z.number().min(-0.3).max(0.3),
  /** Stretch around mid grey. 1 = unchanged. */
  contrast: z.number().min(0.5).max(1.5)
})
export type GammaSettings = z.infer<typeof gammaSettingsSchema>

export const gammaPresetIdSchema = z.enum(['off', 'light', 'strong', 'custom'])
export type GammaPresetId = z.infer<typeof gammaPresetIdSchema>

export const powerPlanChoiceSchema = z.enum(['none', 'high', 'ultimate'])
export type PowerPlanChoice = z.infer<typeof powerPlanChoiceSchema>

export const boostConfigSchema = z.object({
  enabled: z.boolean(),
  /** Apply without asking when the game starts (only after the owner reviewed the preview). */
  auto: z.boolean(),
  closeApps: z.array(exeNameSchema).max(40),
  suspendApps: z.array(exeNameSchema).max(40),
  raisePriority: z.boolean(),
  powerPlan: powerPlanChoiceSchema,
  relaunchClosed: z.boolean()
})
export type BoostConfig = z.infer<typeof boostConfigSchema>

export const gameProfileSchema = z.object({
  id: idSchema,
  name: z.string().min(1).max(60),
  exe: exeNameSchema,
  bypassProfileId: idSchema.nullable(),
  boost: boostConfigSchema,
  gammaPreset: gammaPresetIdSchema,
  overlay: z.boolean(),
  /** Library preset this profile was made from (null/absent: made by hand). Lets "Reset to preset" find its suggestions. */
  presetId: idSchema.nullable().optional(),
  /** Crosshair overlay choice for this game (absent: none). `show` is only ever on because the owner turned it on. */
  crosshair: gameCrosshairSchema.nullable().optional(),
  // acgate: begin
  /** What the anti-cheat gate does before this game starts (absent: "warn"; older files have none). */
  antiCheatGate: z.enum(['warn', 'block', 'off']).optional(),
  /** Stop the bypass when this game starts (absent: no). The bypass's own stop path is used. */
  stopBypassBeforeGame: z.boolean().optional()
  // acgate: end
})
export type GameProfile = z.infer<typeof gameProfileSchema>

export const overlayPositionSchema = z.enum(['top-left', 'top-right', 'bottom-left', 'bottom-right'])
export type OverlayPosition = z.infer<typeof overlayPositionSchema>

export const pingTargetSchema = z.object({
  id: idSchema,
  label: z.string().min(1).max(40),
  host: hostSchema
})
export type PingTarget = z.infer<typeof pingTargetSchema>

export const settingsSchema = z.object({
  theme: z.enum(['dark', 'light']),
  /**
   * Simple shows the everyday pages and puts the rest under "More tools"; Advanced shows everything.
   * Absent in a file written before the mode existed: that means Advanced, so nobody's interface
   * changes. Only a new install is created with 'simple' (src/main/store.ts).
   */
  uiMode: z.enum(['simple', 'advanced']).optional(),
  /**
   * Advanced mode: the pages shown as plain sidebar buttons, in this order; every other page sits
   * under "More". Absent until the owner stars or unstars a page: the built-in list is used
   * (NAV_FAVOURITES in friendly.ts).
   */
  navFavourites: z.array(z.string().min(1).max(40)).max(40).optional(),
  /**
   * The language of the interface. Absent in a file written before languages existed: the Windows display
   * language decides at each start (Turkish -> 'tr', anything else -> 'en'; src/shared/i18n). A new install
   * is created with the language that rule picks (src/main/store.ts).
   */
  language: z.enum(LANGUAGES).optional(),
  startMinimized: z.boolean(),
  zapretDir: z.string().min(3).max(260),
  overlay: z.object({
    hotkey: acceleratorSchema,
    position: overlayPositionSchema,
    opacity: z.number().min(0.3).max(1),
    showFps: z.boolean(),
    showPing: z.boolean(),
    showCpu: z.boolean(),
    showGpu: z.boolean(),
    showClock: z.boolean()
  }),
  gamma: z.object({
    hotkey: acceleratorSchema,
    /** Preset the hotkey toggles. */
    hotkeyPreset: gammaPresetIdSchema.exclude(['off']),
    custom: gammaSettingsSchema
  }),
  pingTargets: z.array(pingTargetSchema).min(1).max(8),
  crosshair: crosshairSettingsSchema
})
export type Settings = z.infer<typeof settingsSchema>

/** Game library state kept on this PC. Presets themselves ship with the app and are not stored here. */
export const librarySchema = z.object({
  /** Program name the owner confirmed for a preset (picked from its install folder or from running programs). */
  confirmedExes: z.record(idSchema, exeNameSchema),
  /** Folder the confirmed program lives in. A weak (shared or generic) program name is only matched inside it. */
  confirmedDirs: z.record(idSchema, z.string().min(3).max(260)).optional()
})
export type LibraryState = z.infer<typeof librarySchema>

/** Settings as they were before the crosshair section (data versions 1 and 2). */
export const settingsV2Schema = settingsSchema.omit({ crosshair: true })

/** Version 1: before the game library. Kept so old files can be migrated (see src/main/data-migration.ts). */
export const appDataV1Schema = z.object({
  version: z.literal(1),
  settings: settingsV2Schema,
  bypassProfiles: z.array(bypassProfileSchema).max(30),
  games: z.array(gameProfileSchema).max(50)
})
export type AppDataV1 = z.infer<typeof appDataV1Schema>

/** Version 2: the game library, before the crosshair section. */
export const appDataV2Schema = z.object({
  version: z.literal(2),
  settings: settingsV2Schema,
  bypassProfiles: z.array(bypassProfileSchema).max(30),
  games: z.array(gameProfileSchema).max(50),
  library: librarySchema
})
export type AppDataV2 = z.infer<typeof appDataV2Schema>

export const APP_DATA_VERSION = 3

export const appDataSchema = z
  .object({
    version: z.literal(APP_DATA_VERSION),
    settings: settingsSchema,
    bypassProfiles: z.array(bypassProfileSchema).max(30),
    games: z.array(gameProfileSchema).max(50),
    library: librarySchema,
    /** The owner's saved crosshairs (the stock ones ship with the app). */
    crosshairs: z.array(userCrosshairSchema).max(100)
  })
  .superRefine((d, ctx) => {
    const seen = new Set<string>()
    d.crosshairs.forEach((c, i) => {
      if (seen.has(c.id)) ctx.addIssue({ code: 'custom', path: ['crosshairs', i, 'id'], message: `crosshair id "${c.id}" is used twice` })
      seen.add(c.id)
    })
  })
export type AppData = z.infer<typeof appDataSchema>

/** What the owner ticked in a library game's detail view (see src/shared/library.ts). */
export const presetSelectionSchema = z
  .object({
    presetId: idSchema,
    exe: exeNameSchema,
    name: z.string().min(1).max(60),
    bypassProfileId: idSchema.nullable(),
    closeApps: z.array(exeNameSchema).max(40),
    suspendApps: z.array(exeNameSchema).max(40),
    raisePriority: z.boolean(),
    powerPlan: powerPlanChoiceSchema,
    gammaPreset: z.enum(['off', 'light', 'strong']),
    overlay: z.boolean()
  })
  .strict()

/** Partial settings update sent from the Settings page. */
export const settingsPatchSchema = settingsSchema.partial()
export type SettingsPatch = z.infer<typeof settingsPatchSchema>
