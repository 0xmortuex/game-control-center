/**
 * PC Black Box in Game Control Center: the app's own small settings file (blackbox.json), and the
 * shapes the Sessions page and Settings exchange with the main process.
 *
 * The EVENTS are not here: they live in the shared per-user folder (%LOCALAPPDATA%\PCBlackBox),
 * written by src/shared/pcbb. Only the on/off switch and the retention choice are stored with the
 * rest of this app's data files.
 */
import { z } from 'zod'
import type { PcbbEvent } from './pcbb/types'

export const BLACKBOX_FILE = 'blackbox.json'
export const BLACKBOX_FILE_VERSION = 1

export const DEFAULT_RETENTION_DAYS = 90
export const DEFAULT_MAX_MEGABYTES = 200

export const blackBoxFileSchema = z
  .object({
    version: z.literal(BLACKBOX_FILE_VERSION),
    /** Default ON. Off = nothing is appended; what is already there stays until cleared. */
    enabled: z.boolean(),
    retentionDays: z.number().int().min(1).max(3650),
    maxMegabytes: z.number().int().min(10).max(5000)
  })
  .strict()
export type BlackBoxFile = z.infer<typeof blackBoxFileSchema>

export function createDefaultBlackBoxFile(): BlackBoxFile {
  return { version: BLACKBOX_FILE_VERSION, enabled: true, retentionDays: DEFAULT_RETENTION_DAYS, maxMegabytes: DEFAULT_MAX_MEGABYTES }
}

export const blackBoxSettingsPatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    retentionDays: z.number().int().min(1).max(3650).optional(),
    maxMegabytes: z.number().int().min(10).max(5000).optional()
  })
  .strict()
export type BlackBoxSettingsPatch = z.infer<typeof blackBoxSettingsPatchSchema>

export interface BlackBoxSnapshot {
  settings: Pick<BlackBoxFile, 'enabled' | 'retentionDays' | 'maxMegabytes'>
  /** The folder the events are in (shown so the owner knows where to look). */
  dir: string
  files: number
  bytes: number
  oldestDay: string | null
  newestDay: string | null
  /** UTC days that have a file, newest first. */
  days: string[]
  /** Why blackbox.json cannot be changed, or null. */
  loadError: string | null
  /** The first failed append of this run, or null. */
  writeProblem: string | null
  safeMode: boolean
}

export const blackBoxQuerySchema = z
  .object({
    from: z.iso.datetime().nullable(),
    to: z.iso.datetime().nullable(),
    game: z.string().max(120).nullable(),
    kinds: z.array(z.string().max(40)).max(20),
    limit: z.number().int().min(1).max(2000)
  })
  .strict()
export type BlackBoxQuery = z.infer<typeof blackBoxQuerySchema>

export interface BlackBoxEvents {
  events: PcbbEvent[]
  truncated: boolean
  /** Games seen in the same time range (for the filter). */
  games: string[]
  /** Lines that were not readable events and were skipped. */
  skipped: number
}

/** What the Doctor row and the diagnostics need. */
export interface BlackBoxFacts {
  enabled: boolean
  dir: string
  files: number
  bytes: number
  oldestDay: string | null
  retentionDays: number
  maxMegabytes: number
  writeProblem: string | null
  loadError: string | null
}
