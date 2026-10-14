/**
 * Sounds page: the data file (sounds.json), the shapes the page and the main process
 * exchange, and the argument schemas of the sounds:* IPC channels.
 *
 * Everything here is stored in the app's OWN file, sounds.json, with its own version. It never
 * touches data.json or its migrations. The renderer imports types from here with `import type`.
 */
import { z } from 'zod'
import { acceleratorSchema, idSchema } from './schemas'

export const SOUNDS_FILE = 'sounds.json'
export const SOUNDS_FILE_VERSION = 1

/** Audio file types the soundboard accepts (decoded by Chromium inside the app). */
export const SOUND_EXTENSIONS = ['mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac', 'opus'] as const

/** Biggest file the app will load into the player (it is decoded to raw samples in memory). */
export const MAX_SOUND_FILE_BYTES = 150 * 1024 * 1024

export const MIN_TRIM_MS = 50

export const SOUND_COLORS = ['violet', 'cyan', 'green', 'amber', 'red', 'pink', 'blue', 'slate'] as const
export type SoundColor = (typeof SOUND_COLORS)[number]

const WINDOWS_ABSOLUTE = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/])/

export function isAllowedSoundPath(p: string): boolean {
  if (p.includes('\0') || !WINDOWS_ABSOLUTE.test(p)) return false
  const m = /\.([A-Za-z0-9]+)$/.exec(p)
  return m !== null && (SOUND_EXTENSIONS as readonly string[]).includes((m[1] ?? '').toLowerCase())
}

export const soundPathSchema = z
  .string()
  .min(4)
  .max(520)
  .refine((p) => isAllowedSoundPath(p), `an absolute path to a ${SOUND_EXTENSIONS.join(', ')} file`)

const nameSchema = z.string().trim().min(1).max(60)

/**
 * Where one sound plays: both outputs (the default), only your headphones, or only the virtual
 * microphone cable (the call hears it, you do not). It narrows the two outputs of the settings;
 * it never switches an output on that the settings have off.
 */
export const SOUND_ROUTES = ['both', 'headphones', 'mic'] as const
export type SoundRoute = (typeof SOUND_ROUTES)[number]

const soundBase = z.object({
  id: idSchema,
  name: nameSchema,
  /** Category (tab) the sound is in; null = "All sounds" only. */
  categoryId: idSchema.nullable(),
  /** Where the file is. copied = the app made its own copy in its data folder (and owns it). */
  file: z.object({ path: soundPathSchema, copied: z.boolean() }).strict(),
  /** 0..2 (200%). Applied on top of the master and output volumes. */
  volume: z.number().min(0).max(2),
  hotkey: acceleratorSchema.nullable(),
  loop: z.boolean(),
  trimStartMs: z.number().int().min(0).nullable(),
  trimEndMs: z.number().int().min(1).nullable(),
  /** Length measured by the player the first time the file was decoded. */
  durationMs: z.number().int().positive().nullable(),
  color: z.enum(SOUND_COLORS),
  route: z.enum(SOUND_ROUTES),
  /** Shown in the favourites row at the top of the board. */
  favourite: z.boolean()
})

export const soundSchema = soundBase
  .extend({
    // Files written before these existed have neither key: they read as "both outputs" and "not a favourite".
    route: soundBase.shape.route.default('both'),
    favourite: soundBase.shape.favourite.default(false)
  })
  .strict()
  .superRefine((s, ctx) => {
    const start = s.trimStartMs ?? 0
    if (s.trimEndMs !== null && s.trimEndMs - start < MIN_TRIM_MS) {
      ctx.addIssue({ code: 'custom', path: ['trimEndMs'], message: `the trim must be at least ${MIN_TRIM_MS} ms long and end after it starts` })
    }
  })
export type Sound = z.infer<typeof soundSchema>

const categoryBase = z.object({
  id: idSchema,
  name: z.string().trim().min(1).max(40),
  /** Global hotkey: play the next sound of this category (in the list's order). */
  nextHotkey: acceleratorSchema.nullable(),
  /** Global hotkey: play a random sound of this category. */
  randomHotkey: acceleratorSchema.nullable(),
  /** The colour of the category's tab on the board. */
  color: z.enum(SOUND_COLORS)
})

export const categorySchema = categoryBase.extend({ color: categoryBase.shape.color.default('slate') }).strict()
export type SoundCategory = z.infer<typeof categorySchema>

export const outputSchema = z
  .object({
    enabled: z.boolean(),
    /** Chromium's id for the device (stable on this PC, not across PCs); null = automatic. */
    deviceId: z.string().max(300).nullable(),
    /** The device name when it was chosen: used to find it again if the id changed. */
    deviceLabel: z.string().max(300).nullable(),
    volume: z.number().min(0).max(1)
  })
  .strict()
export type OutputSettings = z.infer<typeof outputSchema>

/** Limits of the "duck the microphone while a sound plays" settings. */
export const DUCK_LIMITS = {
  amountDb: { min: 0, max: 30, default: 12 },
  attackMs: { min: 10, max: 2000, default: 80 },
  releaseMs: { min: 50, max: 5000, default: 500 }
} as const

const soundsSettingsBase = z.object({
  masterVolume: z.number().min(0).max(1),
  /** Output 1: the virtual microphone cable, so Discord and games hear the sound. */
  cable: outputSchema,
  /** Output 2: the user's headphones, so they hear it too. */
  headphones: outputSchema,
  /** A new sound stops the ones already playing, or layers on top of them. */
  overlap: z.enum(['stop-previous', 'layer']),
  /** Master switch: off = no sound hotkey is registered. */
  hotkeysEnabled: z.boolean(),
  /** On = hotkeys always work; off = only while a configured game is running. */
  hotkeysAlways: z.boolean(),
  stopAllHotkey: acceleratorSchema.nullable(),
  /** Lower the microphone while a sound plays (the microphone engine is connected to the internal "a sound is playing" bus). */
  duckVoice: z.boolean(),
  /** How many dB the microphone is lowered by while a sound plays. */
  duckAmountDb: z.number().min(DUCK_LIMITS.amountDb.min).max(DUCK_LIMITS.amountDb.max),
  /** How long the microphone takes to go down when a sound starts. */
  duckAttackMs: z.number().int().min(DUCK_LIMITS.attackMs.min).max(DUCK_LIMITS.attackMs.max),
  /** How long it takes to come back up when the last sound ends. */
  duckReleaseMs: z.number().int().min(DUCK_LIMITS.releaseMs.min).max(DUCK_LIMITS.releaseMs.max),
  /** Default of the "copy the file into the app's data folder" choice when adding sounds. */
  copyIntoDataFolder: z.boolean()
})

export const soundsSettingsSchema = soundsSettingsBase
  .extend({
    // Files written before ducking had a size read as the defaults.
    duckAmountDb: soundsSettingsBase.shape.duckAmountDb.default(DUCK_LIMITS.amountDb.default),
    duckAttackMs: soundsSettingsBase.shape.duckAttackMs.default(DUCK_LIMITS.attackMs.default),
    duckReleaseMs: soundsSettingsBase.shape.duckReleaseMs.default(DUCK_LIMITS.releaseMs.default)
  })
  .strict()
export type SoundsSettings = z.infer<typeof soundsSettingsSchema>

export const soundsFileSchema = z
  .object({
    version: z.literal(SOUNDS_FILE_VERSION),
    sounds: z.array(soundSchema).max(500),
    categories: z.array(categorySchema).max(30),
    settings: soundsSettingsSchema
  })
  .strict()
  .superRefine((f, ctx) => {
    const ids = new Set<string>()
    f.sounds.forEach((s, i) => {
      if (ids.has(s.id)) ctx.addIssue({ code: 'custom', path: ['sounds', i, 'id'], message: `sound id "${s.id}" is used twice` })
      ids.add(s.id)
    })
    const cats = new Set<string>()
    f.categories.forEach((c, i) => {
      if (cats.has(c.id)) ctx.addIssue({ code: 'custom', path: ['categories', i, 'id'], message: `category id "${c.id}" is used twice` })
      cats.add(c.id)
    })
    f.sounds.forEach((s, i) => {
      if (s.categoryId !== null && !cats.has(s.categoryId)) {
        ctx.addIssue({ code: 'custom', path: ['sounds', i, 'categoryId'], message: `category "${s.categoryId}" does not exist` })
      }
    })
    // A key can belong to one action only (compared the way Windows sees it).
    const seen = new Map<string, string>()
    const claim = (accel: string | null, where: string, path: (string | number)[]): void => {
      if (accel === null) return
      const key = accel
        .toLowerCase()
        .replace(/commandorcontrol|control|ctrl/g, 'ctrl')
        .split('+')
        .sort()
        .join('+')
      const other = seen.get(key)
      if (other !== undefined) ctx.addIssue({ code: 'custom', path, message: `${accel} is used twice (${other} and ${where})` })
      else seen.set(key, where)
    }
    claim(f.settings.stopAllHotkey, 'Stop all', ['settings', 'stopAllHotkey'])
    f.sounds.forEach((s, i) => claim(s.hotkey, `sound "${s.name}"`, ['sounds', i, 'hotkey']))
    f.categories.forEach((c, i) => {
      claim(c.nextHotkey, `category "${c.name}" next`, ['categories', i, 'nextHotkey'])
      claim(c.randomHotkey, `category "${c.name}" random`, ['categories', i, 'randomHotkey'])
    })
  })
export type SoundsFile = z.infer<typeof soundsFileSchema>

export function createDefaultSoundsFile(): SoundsFile {
  return {
    version: SOUNDS_FILE_VERSION,
    sounds: [],
    categories: [],
    settings: {
      masterVolume: 0.8,
      cable: { enabled: true, deviceId: null, deviceLabel: null, volume: 1 },
      headphones: { enabled: true, deviceId: null, deviceLabel: null, volume: 0.6 },
      overlap: 'stop-previous',
      hotkeysEnabled: true,
      hotkeysAlways: true,
      stopAllHotkey: null,
      duckVoice: false,
      duckAmountDb: DUCK_LIMITS.amountDb.default,
      duckAttackMs: DUCK_LIMITS.attackMs.default,
      duckReleaseMs: DUCK_LIMITS.releaseMs.default,
      copyIntoDataFolder: false
    }
  }
}

// ---- what the main process tells the page --------------------------------------------------

export interface SoundsSnapshot {
  file: SoundsFile
  /** Sounds whose file is not on disk right now (shown, never a crash). */
  missing: string[]
  /** Sounds that are playing right now. */
  playing: string[]
  /** The microphone is being (or has been) lowered for the sound that plays. */
  ducked: boolean
  /** Per hotkey owner (see sound-hotkeys.ts ownerKey): why it is NOT active, or null when it works. */
  hotkeyProblems: Record<string, string | null>
  /** Sound hotkeys are registered with Windows right now (false: master switch off, or waiting for a game). */
  hotkeysActive: boolean
  hotkeysNote: string | null
  /** The player window state. */
  engine: { state: 'off' | 'starting' | 'ready' | 'error'; message: string | null }
  /** The folder where copied sounds live. */
  filesDir: string
  loadError: string | null
  safeMode: boolean
}

export interface AddSoundsResult {
  added: string[]
  skipped: { path: string; reason: string }[]
}

export interface SoundsOutputs {
  devices: { deviceId: string; label: string }[]
  /** Device names are empty: the player window was not allowed to see them. */
  labelsHidden: boolean
}

export interface SoundPeaks {
  peaks: number[]
  durationMs: number
}

// ---- IPC argument schemas ----------------------------------------------------------------

export const soundPatchSchema = z
  .object({
    name: nameSchema,
    categoryId: idSchema.nullable(),
    volume: z.number().min(0).max(2),
    hotkey: acceleratorSchema.nullable(),
    loop: z.boolean(),
    trimStartMs: z.number().int().min(0).nullable(),
    trimEndMs: z.number().int().min(1).nullable(),
    color: z.enum(SOUND_COLORS),
    route: z.enum(SOUND_ROUTES),
    favourite: z.boolean()
  })
  .partial()
  .strict()
export type SoundPatch = z.infer<typeof soundPatchSchema>

export const categoryPatchSchema = z
  .object({
    name: z.string().trim().min(1).max(40),
    nextHotkey: acceleratorSchema.nullable(),
    randomHotkey: acceleratorSchema.nullable(),
    color: z.enum(SOUND_COLORS)
  })
  .partial()
  .strict()
export type CategoryPatch = z.infer<typeof categoryPatchSchema>

// Built from the base shape (no defaults), so a patch that leaves a key out never fills it in.
export const soundsSettingsPatchSchema = soundsSettingsBase.partial().strict()
export type SoundsSettingsPatch = z.infer<typeof soundsSettingsPatchSchema>

export const addOptionsSchema = z.object({ copy: z.boolean(), categoryId: idSchema.nullable() }).strict()
export type AddOptions = z.infer<typeof addOptionsSchema>

/** Folders are read this deep and no deeper; a whole drive is not a sound folder. */
export const IMPORT_FOLDER_MAX_DEPTH = 3

export interface ImportFolderResult {
  snapshot: SoundsSnapshot
  report: AddSoundsResult
  /** The folder that was read; null when the picker was cancelled. */
  folder: string | null
  /** Files with a sound extension that were found (before the library's own checks). */
  found: number
}

export const categoryOrderSchema = z.array(idSchema).max(30)

export const playInCategorySchema = z.enum(['next', 'random'])
export type PlayInCategory = z.infer<typeof playInCategorySchema>
