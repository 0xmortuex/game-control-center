/**
 * Where the Black Box lives and how its day files are named. Node only (fs/path/os); no Electron.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EVENTS_FILE_PATTERN } from './types'

/** Environment variable that overrides the folder (tests, probes). */
export const DIR_ENV = 'PCBB_DIR'

/**
 * The shared per-user folder: %PCBB_DIR% when set, else %LOCALAPPDATA%\PCBlackBox.
 * Raises when neither can be determined (never guesses a path that another program might own).
 */
export function resolveDir(env: Record<string, string | undefined> = process.env): string {
  const override = env[DIR_ENV]
  if (override !== undefined && override.trim() !== '') return path.resolve(override)
  const base = env['LOCALAPPDATA'] ?? (os.platform() === 'win32' ? undefined : path.join(os.homedir(), '.local', 'share'))
  if (!base) throw new Error('PC Black Box: %LOCALAPPDATA% is not set and PCBB_DIR was not given, so there is no folder to use.')
  return path.join(base, 'PCBlackBox')
}

/** "2026-10-14" for the UTC day of a time. */
export function dayOf(t: Date | string | number): string {
  return new Date(t).toISOString().slice(0, 10)
}

export function dayFileName(day: string): string {
  return `events-${day}.ndjson`
}

export function dayFromFileName(name: string): string | null {
  const m = EVENTS_FILE_PATTERN.exec(name)
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null
}

export interface DayFile {
  day: string
  file: string
  name: string
  bytes: number
}

/** The day files in the folder, oldest first. A missing folder is an empty list. */
export function listDays(dir: string): DayFile[] {
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err
  }
  const out: DayFile[] = []
  for (const name of names) {
    const day = dayFromFileName(name)
    if (day === null) continue
    const file = path.join(dir, name)
    try {
      out.push({ day, file, name, bytes: fs.statSync(file).size })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue // removed between readdir and stat
      throw err
    }
  }
  return out.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0))
}
