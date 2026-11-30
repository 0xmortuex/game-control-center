/**
 * mic.json (the page's own data file) and the import from micboost's
 * settings.json. This file never writes to micboost's files: the import only
 * reads them. The engine gets its own file (mic-engine.json), written from here.
 */
import fs from 'node:fs'
import { z } from 'zod'
import {
  clampNumeric,
  defaultMicFile,
  MIC_BOOL_KEYS,
  MIC_DEFAULT_SETTINGS,
  MIC_NAME_KEYS,
  MIC_NUMERIC_KEYS,
  MIC_PRESET_NAMES,
  micFileSchema,
  type MicAppOptions,
  type MicFile,
  type MicImportResult,
  type MicSettings
} from '../../shared/mic'
import { readJsonFile, writeJsonFile } from '../json-file'
import { t } from '../i18n'

export class MicStore {
  private timer: NodeJS.Timeout | null = null
  private dirty = false

  private constructor(
    private readonly file: string,
    private data: MicFile,
    private readonly debounceMs: number
  ) {}

  /** Missing file -> defaults (written on the first change). A broken file throws InvalidDataFileError: it is not silently replaced. */
  static open(file: string, debounceMs = 250): MicStore {
    const existing = readJsonFile(file, micFileSchema)
    return new MicStore(file, existing ?? defaultMicFile(), debounceMs)
  }

  get(): MicFile {
    return this.data
  }

  setSettings(settings: MicSettings): void {
    if (JSON.stringify(settings) === JSON.stringify(this.data.settings)) return
    this.data = { ...this.data, settings }
    this.schedule()
  }

  setApp(patch: Partial<MicAppOptions>): MicAppOptions {
    const app = { ...this.data.app, ...patch }
    this.data = micFileSchema.parse({ ...this.data, app })
    this.schedule()
    return this.data.app
  }

  /** Replace settings and extra together (an import), written at once. */
  replaceImported(settings: MicSettings, extra: Record<string, unknown>, importPath: string): void {
    this.data = micFileSchema.parse({ ...this.data, settings, extra, app: { ...this.data.app, importPath } })
    this.dirty = true
    this.flush()
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (!this.dirty && fs.existsSync(this.file)) return
    writeJsonFile(this.file, micFileSchema.parse(this.data))
    this.dirty = false
  }

  private schedule(): void {
    this.dirty = true
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.flush()
    }, this.debounceMs)
    this.timer.unref()
  }
}

/** The flat file the engine reads with --settings: known keys only, exactly its own format. */
export function writeEngineSettingsFile(file: string, settings: MicSettings): void {
  writeJsonFile(file, settings)
}

// ---- import --------------------------------------------------------------------

const MAX_IMPORT_BYTES = 1_000_000

const known = new Set<string>([...MIC_NUMERIC_KEYS, ...MIC_BOOL_KEYS, ...MIC_NAME_KEYS, 'preset'])

/** Types only; the ranges are applied afterwards so each pulled-in value can be reported. */
const importSchema = z
  .object({
    auto_level: z.boolean(),
    gate: z.boolean(),
    call_safe: z.boolean(),
    preset: z.string().max(40),
    input_name: z.string().max(400).nullable(),
    output_name: z.string().max(400).nullable(),
    monitor_name: z.string().max(400).nullable(),
    ...Object.fromEntries(MIC_NUMERIC_KEYS.map((k) => [k, z.number().refine((n) => Number.isFinite(n), 'must be a finite number')]))
  })
  .partial()

export class MicImportError extends Error {
  override name = 'MicImportError'
}

export interface ParsedImport {
  settings: MicSettings
  extra: Record<string, unknown>
  result: Omit<MicImportResult, 'path'>
}

/** Validate the text of a micboost settings.json. Unknown keys go into `extra` untouched. */
export function parseMicboostSettings(text: string, source: string, base: MicSettings = MIC_DEFAULT_SETTINGS): ParsedImport {
  if (text.length > MAX_IMPORT_BYTES) throw new MicImportError(t('mic.importError.tooLarge', { file: source, bytes: String(MAX_IMPORT_BYTES) }))
  let raw: unknown
  try {
    raw = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text)
  } catch (err) {
    throw new MicImportError(t('mic.importError.notJson', { file: source, message: (err as Error).message }))
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new MicImportError(t('mic.importError.notObject', { file: source }))
  const obj = raw as Record<string, unknown>
  const knownPart: Record<string, unknown> = {}
  const extra: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) {
    if (known.has(k)) knownPart[k] = v
    else extra[k] = v
  }
  const parsed = importSchema.safeParse(knownPart)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    // The zod issue (key path and message) is technical detail and stays as zod writes it.
    throw new MicImportError(t('mic.importError.invalid', { file: source, problem: issue ? `${issue.path.join('.') || '(root)'} ${issue.message}` : t('mic.importError.invalidDefault') }))
  }
  const values = parsed.data as Record<string, unknown>
  const settings: Record<string, unknown> = { ...base }
  const clamped: MicImportResult['clamped'] = []
  const notes: string[] = []
  for (const key of MIC_NUMERIC_KEYS) {
    const v = values[key]
    if (typeof v !== 'number') continue
    const c = clampNumeric(key, v)
    if (c !== v) clamped.push({ key, requested: v, applied: c })
    settings[key] = c
  }
  for (const key of [...MIC_BOOL_KEYS, ...MIC_NAME_KEYS]) {
    if (key in values) settings[key] = values[key]
  }
  if ('preset' in values && typeof values['preset'] === 'string') {
    const p = values['preset']
    if (p === 'Custom' || (MIC_PRESET_NAMES as readonly string[]).includes(p)) settings['preset'] = p
    else {
      settings['preset'] = 'Custom'
      notes.push(t('mic.importError.unknownPreset', { preset: p }))
    }
  } else {
    // A file without a preset is a hand-made sound.
    settings['preset'] = 'Custom'
  }
  const importedKeys = Object.keys(values)
  const missing = [...MIC_NUMERIC_KEYS, ...MIC_BOOL_KEYS, ...MIC_NAME_KEYS].filter((k) => !(k in values))
  return {
    settings: settings as unknown as MicSettings,
    extra,
    result: { imported: importedKeys.length, extraKeys: Object.keys(extra), clamped, missing, notes }
  }
}

/** Read a micboost settings.json (read only) and validate it. */
export function readMicboostSettings(file: string, base?: MicSettings): ParsedImport {
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT') throw new MicImportError(t('mic.importError.missing', { file }))
    throw new MicImportError(t('mic.importError.unreadable', { file, message: (err as Error).message }))
  }
  return parseMicboostSettings(text, file, base)
}
