/**
 * Microphone page: everything the main process and the page both need.
 * Types for the engine's settings, the clamping ranges (the same ones the
 * micboost engine applies), the mic.json file schema and the pure logic the
 * page uses (Custom switching, meter scaling, cable detection).
 *
 * The engine (micboost-engine.exe) is the authority on values; the ranges here
 * only let the page show sensible sliders and let the app clamp an import.
 */
import { z } from 'zod'

/** The app's own file for the page (version, startup options, last known settings, unknown keys). */
export const MIC_FILE = 'mic.json'
/** The file handed to the engine with --settings. Never micboost's own settings.json. */
export const MIC_ENGINE_FILE = 'mic-engine.json'
export const MIC_DATA_VERSION = 1
export const MIC_PROTOCOL = 1

export const MIC_PRESET_NAMES = ['Natural', 'Clear', 'Loud', 'Broadcast', 'Max'] as const
export type MicPresetName = (typeof MIC_PRESET_NAMES)[number]
export type MicPreset = MicPresetName | 'Custom'

export const MIC_NUMERIC_KEYS = [
  'target',
  'drive',
  'clarity',
  'denoise',
  'gain',
  'threshold',
  'ratio',
  'makeup',
  'gate_threshold',
  'gate_range',
  'highpass',
  'release',
  'ceiling',
  'max_boost',
  'level_speed'
] as const
export type MicNumericKey = (typeof MIC_NUMERIC_KEYS)[number]

export const MIC_BOOL_KEYS = ['auto_level', 'gate', 'call_safe'] as const
export type MicBoolKey = (typeof MIC_BOOL_KEYS)[number]

export const MIC_NAME_KEYS = ['input_name', 'output_name', 'monitor_name'] as const
export type MicNameKey = (typeof MIC_NAME_KEYS)[number]

/** Same ranges as the engine's RANGES (engine.py). The engine clamps; so do we, before we show or save a value. */
export const MIC_RANGES: Record<MicNumericKey, readonly [number, number]> = {
  target: [-30, -4],
  clarity: [0, 10],
  denoise: [0, 1],
  drive: [0, 15],
  gain: [0, 60],
  threshold: [-48, -6],
  ratio: [1, 12],
  makeup: [0, 20],
  gate_threshold: [-80, -30],
  gate_range: [0, 60],
  highpass: [20, 300],
  release: [10, 1000],
  ceiling: [-20, 0],
  max_boost: [0, 60],
  level_speed: [100, 5000]
}

export interface MicSettings {
  auto_level: boolean
  target: number
  drive: number
  clarity: number
  denoise: number
  gain: number
  threshold: number
  ratio: number
  makeup: number
  gate: boolean
  gate_threshold: number
  gate_range: number
  highpass: number
  release: number
  ceiling: number
  max_boost: number
  level_speed: number
  call_safe: boolean
  /** One of the five presets, or "Custom". */
  preset: string
  input_name: string | null
  output_name: string | null
  monitor_name: string | null
}

/** The presets exactly as micboost defines them (main.py PRESETS). A preset sets these keys and nothing else. */
export const MIC_PRESET_VALUES: Record<MicPresetName, Partial<MicSettings>> = {
  Natural: { auto_level: true, target: -16, drive: 1, clarity: 3, denoise: 0.4, ratio: 2.5, threshold: -24, makeup: 4, gate: true, gate_threshold: -55 },
  Clear: { auto_level: true, target: -14, drive: 3, clarity: 7, denoise: 0.7, ratio: 3, threshold: -24, makeup: 6, gate: true, gate_threshold: -52 },
  Loud: { auto_level: true, target: -9, drive: 7, clarity: 5, denoise: 0.6, ratio: 4, threshold: -26, makeup: 6, gate: true, gate_threshold: -52 },
  Broadcast: { auto_level: true, target: -12, drive: 4, clarity: 6, denoise: 0.6, ratio: 3.5, threshold: -22, makeup: 6, gate: true, gate_threshold: -55 },
  Max: { auto_level: true, target: -6, drive: 15, clarity: 5, denoise: 0.6, ratio: 8, threshold: -32, makeup: 10, gate: true, gate_threshold: -52 }
}

/**
 * What a fresh install shows before the engine has said anything: micboost's
 * own defaults with the "Clear" preset on top (a fresh micboost starts on Clear).
 * `ceiling` and `call_safe` are not documented in the engine's argument list; the values
 * here are the ones a first run of micboost wrote.
 */
export const MIC_DEFAULT_SETTINGS: MicSettings = {
  auto_level: true,
  target: -14,
  drive: 3,
  clarity: 7,
  denoise: 0.7,
  gain: 10,
  threshold: -24,
  ratio: 3,
  makeup: 6,
  gate: true,
  gate_threshold: -52,
  gate_range: 60,
  highpass: 80,
  release: 80,
  ceiling: -1,
  max_boost: 45,
  level_speed: 1200,
  call_safe: false,
  preset: 'Clear',
  input_name: null,
  output_name: null,
  monitor_name: null
}

export const MIC_PRESET_HINTS: Record<MicPreset, string> = {
  Natural: 'Light touch. Evens you out and tidies the room, keeps your voice as it is.',
  Clear: 'The everyday pick. Presence lift so consonants cut through, strong noise clean.',
  Loud: 'Maximum average level. Dense and forward; best for noisy game chat.',
  Broadcast: 'Radio-style: warm, controlled, polished. Slightly slower and smoother.',
  Max: 'As loud as it goes while still sounding like you. Dense; use if people still say you are quiet.',
  Custom: 'Your own mix of the sliders. Pick a preset to go back to a ready-made sound.'
}

// ---- file schema -------------------------------------------------------------

const finite = z.number().refine((n) => Number.isFinite(n), 'must be a finite number')

/** The strict shape of the settings the engine reports and mic.json stores. */
export const micSettingsSchema = z.object({
  auto_level: z.boolean(),
  target: finite,
  drive: finite,
  clarity: finite,
  denoise: finite,
  gain: finite,
  threshold: finite,
  ratio: finite,
  makeup: finite,
  gate: z.boolean(),
  gate_threshold: finite,
  gate_range: finite,
  highpass: finite,
  release: finite,
  ceiling: finite,
  max_boost: finite,
  level_speed: finite,
  call_safe: z.boolean(),
  preset: z.string().min(1).max(40),
  input_name: z.string().max(400).nullable(),
  output_name: z.string().max(400).nullable(),
  monitor_name: z.string().max(400).nullable()
})

const micAppOptionsBase = z.object({
  /** Start microphone processing when the app starts. */
  startProcessing: z.boolean(),
  /** Start the app hidden in the tray (the same effect as the global "Start minimised"). */
  startMinimised: z.boolean(),
  /** An engine exe chosen by hand; null = look in the default places. */
  enginePath: z.string().max(1000).nullable(),
  /** The micboost settings.json last imported from. */
  importPath: z.string().max(1000).nullable(),
  /** Per game (by the game's id): the preset applied when it starts and put back when it exits. */
  gamePresets: z.record(z.string().min(1).max(80), z.enum(MIC_PRESET_NAMES))
})

export const micAppOptionsSchema = micAppOptionsBase
  .extend({
    // Files written before per-game presets have no such key.
    gamePresets: micAppOptionsBase.shape.gamePresets.default({}),
    /**
     * The microphone settings as they were before a game's preset was applied; null = none applied.
     * Kept in the file so a crash during a game still puts them back at the next start. Not editable
     * from the page (the page patch schema leaves it out).
     */
    gameRestore: micSettingsSchema.nullable().default(null)
  })
export type MicAppOptions = z.infer<typeof micAppOptionsSchema>

export const micFileSchema = z.object({
  version: z.literal(MIC_DATA_VERSION),
  app: micAppOptionsSchema,
  settings: micSettingsSchema,
  /** Keys of an imported micboost file this app does not know. Kept as they were, never dropped. */
  extra: z.record(z.string(), z.unknown())
})
export type MicFile = z.infer<typeof micFileSchema>

export function defaultMicFile(): MicFile {
  return {
    version: MIC_DATA_VERSION,
    app: { startProcessing: false, startMinimised: false, enginePath: null, importPath: null, gamePresets: {}, gameRestore: null },
    settings: { ...MIC_DEFAULT_SETTINGS },
    extra: {}
  }
}

/** What the page may send through mic:set: a strict partial; names are real strings; out-of-range numbers are clamped, not refused. */
export const micSettingsPatchSchema = z
  .object({
    auto_level: z.boolean(),
    target: finite,
    drive: finite,
    clarity: finite,
    denoise: finite,
    gain: finite,
    threshold: finite,
    ratio: finite,
    makeup: finite,
    gate: z.boolean(),
    gate_threshold: finite,
    gate_range: finite,
    highpass: finite,
    release: finite,
    ceiling: finite,
    max_boost: finite,
    level_speed: finite,
    call_safe: z.boolean(),
    preset: z.enum([...MIC_PRESET_NAMES, 'Custom']),
    input_name: z.string().min(1).max(400),
    output_name: z.string().min(1).max(400),
    monitor_name: z.string().min(1).max(400)
  })
  .partial()
  .strict()
export type MicSettingsPatch = Partial<MicSettings>

// From the base shape (no defaults), without gameRestore: the page cannot write what the app keeps for itself.
export const micAppOptionsPatchSchema = micAppOptionsBase.partial().strict()
export type MicAppOptionsPatch = z.infer<typeof micAppOptionsPatchSchema>

// ---- live state --------------------------------------------------------------

export type MicEnginePhase =
  /** No process (nothing asked for it yet, or the engine was not found). */
  | 'idle'
  | 'starting'
  /** Process answered hello; audio not running. */
  | 'ready'
  | 'restarting'
  /** Gave up after repeated crashes or a fatal error. */
  | 'failed'
  | 'stopping'

export interface MicDevices {
  inputs: string[]
  outputs: string[]
}

export interface MicConflict {
  /** Processes that would fight over the virtual cable: the owner's micboost.exe or another engine. */
  processes: { pid: number; name: string; path: string | null }[]
}

export interface MicEngineLocation {
  path: string | null
  /** Where the path came from, or null when nothing was found. */
  source: 'setting' | 'resources' | 'dist' | null
  tried: { source: 'setting' | 'resources' | 'dist'; path: string; exists: boolean }[]
}

export interface MicStatus {
  phase: MicEnginePhase
  /** The engine's own "running" flag: audio is flowing. */
  running: boolean
  monitoring: boolean
  /** The latest error the user should see (engine error event, crash report, missing engine). */
  error: string | null
  engineVersion: string | null
  restarts: number
  devices: MicDevices | null
  conflict: MicConflict | null
  /** Safe mode: the engine runs on synthetic audio and a micboost.exe conflict is shown but does not block. */
  safeMode: boolean
  engine: MicEngineLocation
  /** The exe is not the build this page was tested with (hash differs). A warning only. */
  engineWarning: string | null
}

export interface MicSnapshot {
  status: MicStatus
  settings: MicSettings
  app: MicAppOptions
  /** Keys kept from an imported micboost file that this app does not know. */
  extraKeys: string[]
  /** Values the engine pulled back into range on the last change. */
  clamped: { key: string; requested: number; applied: number }[]
  /** Where the app tells the engine to read and save its settings (--settings). */
  engineSettingsPath: string
}

export type MicNoiseState = 'learning' | 'on' | 'off'

export interface MicMeters {
  mic_db: number
  mic_peak_db: number
  out_db: number
  out_peak_db: number
  squeeze_db: number
  boost_db: number
  room_floor_db: number
  noise_clean: MicNoiseState
  clipped: number
  monitor_open: boolean
  talking: boolean
  /** Peak per slice, -1..1, about 10 times a second; null when this update carried none. */
  wave: number[] | null
}

export interface MicImportResult {
  path: string
  /** Number of known keys read. */
  imported: number
  /** Unknown keys kept in the extra bag. */
  extraKeys: string[]
  /** Values outside the ranges, pulled in. */
  clamped: { key: string; requested: number; applied: number }[]
  /** Known keys the file did not have (filled from defaults). */
  missing: string[]
  /** Things worth saying that are not errors (an unknown preset name shown as Custom). */
  notes: string[]
}

// ---- pure page logic ---------------------------------------------------------

export function clampNumeric(key: MicNumericKey, value: number): number {
  const [lo, hi] = MIC_RANGES[key]
  return Math.min(hi, Math.max(lo, value))
}

const isNumericKey = (k: string): k is MicNumericKey => (MIC_NUMERIC_KEYS as readonly string[]).includes(k)

/**
 * Apply a change the way micboost does. A preset sets its keys and names itself; moving
 * any slider makes the sound "Custom"; the three switches and the device names do not.
 * Values are pulled into range.
 */
export function applyMicPatch(current: MicSettings, patch: MicSettingsPatch): MicSettings {
  const next: MicSettings = { ...current }
  const record = next as unknown as Record<string, unknown>
  let slider = false
  let presetFromPatch: string | undefined
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue
    if (key === 'preset') {
      presetFromPatch = String(value)
      continue
    }
    if (isNumericKey(key)) {
      record[key] = clampNumeric(key, value as number)
      slider = true
    } else {
      record[key] = value
    }
  }
  if (presetFromPatch !== undefined) {
    if (presetFromPatch !== 'Custom') {
      const values = (MIC_PRESET_VALUES as Record<string, Partial<MicSettings> | undefined>)[presetFromPatch]
      if (!values) throw new Error(`unknown preset "${presetFromPatch}"`)
      // Keys sent together with the preset win over the preset's own values, as in the engine.
      for (const [k, v] of Object.entries(values)) if (!(k in patch)) record[k] = v
    }
    next.preset = presetFromPatch
  }
  if (slider) next.preset = 'Custom'
  return next
}

export function applyMicPreset(current: MicSettings, name: MicPresetName): MicSettings {
  return applyMicPatch(current, { preset: name })
}

/** True when an output called "... CABLE Input ..." exists (the VB-Audio Virtual Cable's playback side). */
export function hasVirtualCable(outputs: readonly string[]): boolean {
  return outputs.some((o) => /cable input/i.test(o))
}

export interface MicEchoWarning {
  title: string
  text: string
}

/**
 * Settings that certainly make an echo, found from the saved device names alone. Only things that are loops by construction:
 * a microphone that is the capture end of the cable the engine writes to, and "Hear yourself" pointed at the cable itself.
 * Anything that depends on how Discord or a game is set up cannot be seen from here and is not reported.
 */
export function micEchoWarnings(s: Pick<MicSettings, 'input_name' | 'output_name' | 'monitor_name'>, monitoring: boolean): MicEchoWarning[] {
  const out: MicEchoWarning[] = []
  if (s.input_name !== null && s.output_name !== null && /cable output/i.test(s.input_name) && /cable input/i.test(s.output_name)) {
    out.push({
      title: 'The microphone is the cable itself',
      text: 'The microphone is "CABLE Output" and the engine sends to "CABLE Input": that is the same cable, so the engine hears its own output and howls or echoes. Pick your real microphone under Microphone.'
    })
  }
  if (monitoring && s.monitor_name !== null && /cable/i.test(s.monitor_name)) {
    out.push({
      title: 'Hear yourself plays into the cable',
      text: `"Hear yourself" is sent to ${s.monitor_name}, which is the virtual cable, so everyone in the call hears your voice twice, a little late. Pick your headphones under Headphones for Hear yourself, or turn Hear yourself off.`
    })
  }
  return out
}

// ---- Windows audio systems ---------------------------------------------------------------------

const SYSTEM_PREFIX = /^\s*\[([^\]]+)\]\s*/

/** The Windows audio system in front of an engine device name: "[Windows WASAPI] Speakers" gives "Windows WASAPI". null when the name carries none. */
export function deviceAudioSystem(name: string): string | null {
  return SYSTEM_PREFIX.exec(name)?.[1]?.trim() ?? null
}

/** MME cuts a device name at 31 characters (30 when the cut leaves a space at the end), so the same device has a shorter name there. */
const MME_NAME_LENGTH = 30

function sameDevice(a: string, b: string): boolean {
  const bare = (s: string): string => s.replace(SYSTEM_PREFIX, '').trim().toLowerCase()
  const x = bare(a)
  const y = bare(b)
  if (x === y) return true
  const [short, long] = x.length <= y.length ? [x, y] : [y, x]
  return short.length >= MME_NAME_LENGTH && long.startsWith(short)
}

export interface MicSystemMismatch {
  micSystem: string
  outputSystem: string
  /** The same output device on the microphone's audio system, when the list has one. */
  fix: string | null
}

/**
 * The engine opens the microphone and "Send to" as one stream, and one stream cannot span two Windows
 * audio systems (PortAudio refuses with "Illegal combination of I/O devices", -9993). Found from the
 * saved names alone. null when they match, or when a name carries no system (nothing to compare).
 */
export function micSystemMismatch(s: Pick<MicSettings, 'input_name' | 'output_name'>, outputs: readonly string[]): MicSystemMismatch | null {
  if (s.input_name === null || s.output_name === null) return null
  const micSystem = deviceAudioSystem(s.input_name)
  const outputSystem = deviceAudioSystem(s.output_name)
  if (micSystem === null || outputSystem === null || micSystem === outputSystem) return null
  const wanted = s.output_name
  return { micSystem, outputSystem, fix: outputs.find((o) => deviceAudioSystem(o) === micSystem && sameDevice(o, wanted)) ?? null }
}

/** The "Send to" choices for a microphone: the ones on its audio system, and the ones that cannot start with it. Everything is usable while the microphone names no system. */
export function splitOutputsForMic(inputName: string | null, outputs: readonly string[]): { usable: string[]; other: string[] } {
  const system = inputName === null ? null : deviceAudioSystem(inputName)
  if (system === null) return { usable: [...outputs], other: [] }
  const fits = (o: string): boolean => {
    const own = deviceAudioSystem(o)
    return own === null || own === system
  }
  return { usable: outputs.filter(fits), other: outputs.filter((o) => !fits(o)) }
}

/** Meter scale: dBFS -> 0..1 for a bar. Floor -60 dB. */
export function dbToFraction(db: number, floorDb = -60, ceilDb = 0): number {
  if (!Number.isFinite(db)) return 0
  return Math.min(1, Math.max(0, (db - floorDb) / (ceilDb - floorDb)))
}

export const EMPTY_METERS: MicMeters = {
  mic_db: -120,
  mic_peak_db: -120,
  out_db: -120,
  out_peak_db: -120,
  squeeze_db: 0,
  boost_db: 0,
  room_floor_db: -120,
  noise_clean: 'off',
  clipped: 0,
  monitor_open: false,
  talking: false,
  wave: null
}
