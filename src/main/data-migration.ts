/**
 * Opens data.json and brings an older file up to the current version.
 *
 * Version 1 (before the game library) becomes version 2 by adding an empty `library` section.
 * Version 2 becomes version 3 by adding the crosshair section: default crosshair settings and an
 * empty list of saved crosshairs. A version 1 file goes through both steps at once.
 *
 * Before anything is rewritten, the old file is copied byte for byte to `data.json.v<N>.bak`
 * (N = the version the file had; never overwritten: a second backup gets a time stamp), and the
 * copy is checked. If anything fails the original file is left alone and the error is raised.
 */
import fs from 'node:fs'
import { t } from './i18n'
import {
  APP_DATA_VERSION,
  appDataSchema,
  appDataV1Schema,
  appDataV2Schema,
  DEFAULT_CROSSHAIR_SETTINGS,
  type AppData,
  type AppDataV1,
  type AppDataV2
} from '../shared/schemas'
import { InvalidDataFileError, parseWithSchema, writeJsonFile } from './json-file'

export interface LoadedAppData {
  data: AppData
  /** Version the file had before it was migrated, or null when it was already current. */
  migratedFrom: number | null
  backupPath: string | null
}

export function migrateV1ToV2(v1: AppDataV1): AppDataV2 {
  return appDataV2Schema.parse({ ...v1, version: 2, library: { confirmedExes: {} } })
}

export function migrateV2ToV3(v2: AppDataV2): AppData {
  return appDataSchema.parse({
    ...v2,
    version: APP_DATA_VERSION,
    settings: { ...v2.settings, crosshair: { ...DEFAULT_CROSSHAIR_SETTINGS } },
    crosshairs: []
  })
}

function backupPathFor(filePath: string, fromVersion: number, now: () => number): string {
  const first = `${filePath}.v${fromVersion}.bak`
  return fs.existsSync(first) ? `${filePath}.v${fromVersion}-${now()}.bak` : first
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
    throw new InvalidDataFileError(filePath, t('main.data.notJson', { error: (err as Error).message }))
  }
  const version = typeof raw === 'object' && raw !== null ? (raw as { version?: unknown }).version : undefined
  if (version !== 1 && version !== 2) {
    return { data: parseWithSchema(filePath, raw, appDataSchema), migratedFrom: null, backupPath: null }
  }

  const next =
    version === 1
      ? migrateV2ToV3(migrateV1ToV2(parseWithSchema(filePath, raw, appDataV1Schema)))
      : migrateV2ToV3(parseWithSchema(filePath, raw, appDataV2Schema))
  const backup = backupPathFor(filePath, version, now)
  fs.copyFileSync(filePath, backup, fs.constants.COPYFILE_EXCL)
  if (!fs.readFileSync(backup).equals(bytes)) {
    throw new Error(t('main.data.backupMismatch', { backup, file: filePath }))
  }
  writeJsonFile(filePath, next)
  return { data: next, migratedFrom: version, backupPath: backup }
}
