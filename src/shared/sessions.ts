/**
 * Play-session history: the data file (sessions.json), the shapes the page and the main process
 * exchange, and the argument schemas of the sessions:* IPC channels.
 *
 * Everything here is stored in the app's OWN file, sessions.json, with its own version. It never
 * touches data.json or its migrations, and nothing in it leaves the machine.
 */
import { z } from 'zod'
import { gammaPresetIdSchema } from './schemas'

export const SESSIONS_FILE = 'sessions.json'
export const SESSIONS_FILE_VERSION = 1
/** The history keeps this many finished sessions; the oldest are dropped. */
export const MAX_SESSIONS = 500
/** Games can run side by side; this only bounds the file. */
export const MAX_ACTIVE_SESSIONS = 20
export const MAX_PROBLEMS = 10

const isoSchema = z.iso.datetime()
const textSchema = z.string().max(300)

/** What was on while the game ran (the union of what was seen when it started and when it ended). */
export const appliedSchema = z
  .object({
    bypass: z.object({ profileName: z.string().max(60), byGame: z.boolean() }).strict().nullable(),
    boost: z.boolean(),
    gamma: gammaPresetIdSchema.exclude(['off']).nullable(),
    crosshair: z.boolean(),
    overlay: z.boolean()
  })
  .strict()
export type Applied = z.infer<typeof appliedSchema>

export function emptyApplied(): Applied {
  return { bypass: null, boost: false, gamma: null, crosshair: false, overlay: false }
}

export const RESTORE_STATES = ['clean', 'problems', 'recovered'] as const
export const END_REASONS = ['game-exited', 'app-quit', 'recovered'] as const

export const sessionSchema = z
  .object({
    id: z.string().min(1).max(64),
    gameId: z.string().min(1).max(64),
    gameName: z.string().min(1).max(120),
    exe: z.string().min(1).max(128),
    startedAt: isoSchema,
    endedAt: isoSchema,
    durationMs: z.number().int().min(0),
    applied: appliedSchema,
    /** clean = everything put back; problems = a step failed; recovered = the app ended without restoring and the next start did it. */
    restore: z.enum(RESTORE_STATES),
    endReason: z.enum(END_REASONS),
    problems: z.array(textSchema).max(MAX_PROBLEMS),
    notes: z.array(textSchema).max(MAX_PROBLEMS),
    /** The PC clock went backwards while the game ran, so this duration is 0 and the times are not reliable. */
    clockWarning: z.boolean()
  })
  .strict()
export type SessionRecord = z.infer<typeof sessionSchema>

export const activeSessionSchema = z
  .object({
    id: z.string().min(1).max(64),
    gameId: z.string().min(1).max(64),
    gameName: z.string().min(1).max(120),
    exe: z.string().min(1).max(128),
    startedAt: isoSchema,
    /** Written about once a minute, so a crash still leaves an end time for "recovered at next start". */
    lastSeenAt: isoSchema,
    applied: appliedSchema
  })
  .strict()
export type ActiveSession = z.infer<typeof activeSessionSchema>

export const sessionsFileSchema = z
  .object({
    version: z.literal(SESSIONS_FILE_VERSION),
    sessions: z.array(sessionSchema).max(MAX_SESSIONS),
    active: z.array(activeSessionSchema).max(MAX_ACTIVE_SESSIONS)
  })
  .strict()
export type SessionsFile = z.infer<typeof sessionsFileSchema>

export function createDefaultSessionsFile(): SessionsFile {
  return { version: SESSIONS_FILE_VERSION, sessions: [], active: [] }
}

/** What the Sessions page receives. `sessions` is newest first. */
export interface SessionsSnapshot {
  sessions: SessionRecord[]
  active: ActiveSession[]
  /** Why the history cannot be used or changed (the file on disk could not be understood), or null. */
  loadError: string | null
  max: number
  safeMode: boolean
}
