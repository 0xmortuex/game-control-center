/**
 * Opens data.json and brings an older file up to the current version.
 *
 * Version 1 (before the game library) becomes version 2 by adding an empty
 * `library` section. Before anything is rewritten, the old file is copied
 * byte for byte to `data.json.v1.bak` (never overwritten: a second backup gets
 * a time stamp), and the copy is checked. If anything fails the original file
 * is left alone and the error is raised.
 */
import fs from 'node:fs'
import { APP_DATA_VERSION, appDataSchema, appDataV1Schema, type AppData } from '../shared/schemas'
import { InvalidDataFileError, parseWithSchema, writeJsonFile } from './json-file'

export interface LoadedAppData {
  data: AppData
  /** Version the file had before it was migrated, or null when it was already current. */
  migratedFrom: number | null
  backupPath: string | null
}

export function migrateV1ToV2(v1: ReturnType<typeof appDataV1Schema.parse>): AppData {
  return appDataSchema.parse({ ...v1, version: APP_DATA_VERSION, library: { confirmedExes: {} } })
}

function backupPathFor(filePath: string, now: () => number): string {
  const first = `${filePath}.v1.bak`
  return fs.existsSync(first) ? `${filePath}.v1-${now()}.bak` : first
}

/** Missing file -> null. Unreadable, unknown version or invalid -> InvalidDataFileError. */
export function loadAppData(filePath: string, now: () => number = Date.now): LoadedAppData | null {
  let bytes: Buffer
  try {
    bytes = fs.readFileSync(filePath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
  let raw: unknown
  try {
    raw = JSON.parse(bytes.toString('utf8'))
  } catch (err) {
    throw new InvalidDataFileError(filePath, `not JSON (${(err as Error).message})`)
  }
  const version = typeof raw === 'object' && raw !== null ? (raw as { version?: unknown }).version : undefined
  if (version !== 1) {
    return { data: parseWithSchema(filePath, raw, appDataSchema), migratedFrom: null, backupPath: null }
  }

  const v1 = parseWithSchema(filePath, raw, appDataV1Schema)
  const next = migrateV1ToV2(v1)
  const backup = backupPathFor(filePath, now)
  fs.copyFileSync(filePath, backup, fs.constants.COPYFILE_EXCL)
  if (!fs.readFileSync(backup).equals(bytes)) {
    throw new Error(`The backup ${backup} does not match ${filePath}; the file was not migrated.`)
  }
  writeJsonFile(filePath, next)
  return { data: next, migratedFrom: 1, backupPath: backup }
}
