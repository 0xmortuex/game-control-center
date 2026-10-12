/**
 * Loads the shipped game presets (resources/game-presets/*.json).
 *
 * Every file is validated against the schema. A file that is not valid JSON,
 * does not match the schema, has an id that differs from its file name, or
 * repeats an id is SKIPPED and reported (to the caller's log and to the
 * Library page). One bad file never stops the app or the other presets.
 */
import fs from 'node:fs'
import path from 'node:path'
import { gamePresetSchema, presetIndexSchema, type GamePreset } from '../../shared/preset-schema'
import type { LibrarySnapshot, PresetLoadProblem } from '../../shared/types'

export const PRESET_INDEX_FILE = 'index.json'

function firstIssue(error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] }): string {
  const issue = error.issues[0]
  return issue ? `${issue.path.map(String).join('.') || '(root)'}: ${issue.message}` : 'schema mismatch'
}

export function loadPresets(dir: string, log: (line: string) => void = () => undefined): LibrarySnapshot {
  const skipped: PresetLoadProblem[] = []
  const presets: GamePreset[] = []
  const skip = (file: string, reason: string): void => {
    skipped.push({ file, reason })
    log(`game presets: skipped ${file}: ${reason}`)
  }

  let names: string[]
  try {
    names = fs.readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.json') && n !== PRESET_INDEX_FILE)
  } catch (err) {
    skip(dir, `the preset folder could not be read (${(err as Error).message})`)
    return { presets, skipped, indexNote: null, presetsDir: dir }
  }
  names.sort()

  const seen = new Map<string, string>()
  for (const file of names) {
    let raw: unknown
    try {
      raw = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))
    } catch (err) {
      skip(file, `not readable JSON (${(err as Error).message})`)
      continue
    }
    const parsed = gamePresetSchema.safeParse(raw)
    if (!parsed.success) {
      skip(file, firstIssue(parsed.error))
      continue
    }
    const preset = parsed.data
    if (`${preset.id}.json` !== file) {
      skip(file, `its id "${preset.id}" does not match the file name`)
      continue
    }
    const other = seen.get(preset.id)
    if (other) {
      skip(file, `its id "${preset.id}" is already used by ${other}`)
      continue
    }
    seen.set(preset.id, file)
    presets.push(preset)
  }

  return { presets, skipped, indexNote: checkIndex(dir, presets), presetsDir: dir }
}

/** Compare index.json with what was loaded. A missing index is a note, not a failure. */
function checkIndex(dir: string, presets: readonly GamePreset[]): string | null {
  const file = path.join(dir, PRESET_INDEX_FILE)
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'index.json is missing; the presets were read from the folder.'
    return `index.json could not be read (${(err as Error).message}).`
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (err) {
    return `index.json is not valid JSON (${(err as Error).message}).`
  }
  const parsed = presetIndexSchema.safeParse(raw)
  if (!parsed.success) return `index.json is not valid: ${firstIssue(parsed.error)}.`
  const listed = new Set(parsed.data.presets.map((p) => p.id))
  const loaded = new Set(presets.map((p) => p.id))
  const missing = [...listed].filter((id) => !loaded.has(id))
  const extra = [...loaded].filter((id) => !listed.has(id))
  if (missing.length === 0 && extra.length === 0) return null
  const parts: string[] = []
  if (missing.length > 0) parts.push(`listed in index.json but not loaded: ${missing.join(', ')}`)
  if (extra.length > 0) parts.push(`loaded but not in index.json: ${extra.join(', ')}`)
  return `index.json and the preset files disagree (${parts.join('; ')}). Run scripts/build-presets-index.mjs.`
}
