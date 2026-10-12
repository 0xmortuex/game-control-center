/**
 * bypass-extra.json: the data this feature owns, in its OWN file next to
 * data.json with its own schema and version. It never touches data.json, so
 * the shared data migrations are not involved.
 *
 *  - bundle:          what was imported (files, hashes, where from)
 *  - hostlistHistory: the last 10 hostlist edits, with the text before each
 *  - autostart:       the profile the owner chose for the logon task
 */
import { z } from 'zod'
import { idSchema } from '../../shared/schemas'
import { HOSTLIST_HISTORY_LIMIT } from '../../shared/zapret'
import { readJsonFile, writeJsonFile } from '../json-file'

export const BYPASS_EXTRA_VERSION = 1

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/, 'sha256: 64 lowercase hex characters')

export const bundleFileRecordSchema = z.object({
  name: z.string().min(1).max(128),
  role: z.enum(['program', 'library', 'driver', 'hostlist']),
  sizeBytes: z.number().int().nonnegative(),
  sha256: sha256Schema,
  version: z.string().max(100).nullable()
})

export const bundleRecordSchema = z.object({
  importedAt: z.string().min(1),
  sourceDir: z.string().min(3).max(520),
  destDir: z.string().min(3).max(520),
  files: z.array(bundleFileRecordSchema).min(1).max(200),
  versions: z.object({
    zapretFromFolderName: z.string().max(40).nullable(),
    winws: z.string().max(100).nullable(),
    windivert: z.string().max(100).nullable()
  })
})

export const hostlistHistoryEntrySchema = z.object({
  id: z.string().min(1).max(40),
  at: z.string().min(1),
  list: z.string().regex(/^[A-Za-z0-9._-]{1,64}\.txt$/),
  label: z.string().min(1).max(200),
  /** The whole file text before the edit (the editor refuses files too large to keep). */
  before: z.string().max(300_000),
  /** Hash of the file right after the edit; undo refuses when the file has changed since. */
  afterSha256: sha256Schema
})

export const bypassExtraSchema = z.object({
  version: z.literal(BYPASS_EXTRA_VERSION),
  bundle: bundleRecordSchema.nullable(),
  hostlistHistory: z.array(hostlistHistoryEntrySchema).max(HOSTLIST_HISTORY_LIMIT),
  autostart: z.object({ profileId: idSchema, registeredAt: z.string().min(1) }).nullable()
})
export type BypassExtra = z.infer<typeof bypassExtraSchema>
export type HostlistHistoryEntry = z.infer<typeof hostlistHistoryEntrySchema>

export function defaultBypassExtra(): BypassExtra {
  return { version: BYPASS_EXTRA_VERSION, bundle: null, hostlistHistory: [], autostart: null }
}

/** Loads and saves bypass-extra.json. A file that is not valid throws (nothing is silently reset). */
export class ExtraStore {
  private data: BypassExtra

  constructor(private readonly filePath: string) {
    this.data = readJsonFile(filePath, bypassExtraSchema) ?? defaultBypassExtra()
  }

  get(): BypassExtra {
    return this.data
  }

  update(change: (d: BypassExtra) => BypassExtra): BypassExtra {
    const next = bypassExtraSchema.parse(change(this.data))
    writeJsonFile(this.filePath, next)
    this.data = next
    return next
  }
}
