/**
 * Play-session history: the data file (sessions.json), the shapes the page and the main process
 * exchange, and the argument schemas of the sessions:* IPC channels.
 *
 * Everything here is stored in the app's OWN file, sessions.json, with its own version. It never
 * touches data.json or its migrations, and nothing in it leaves the machine.
 */
import { z } from 'zod'
import { gammaPresetIdSchema } from './schemas'
// bottleneck: begin
import { verdictSchema } from './bottleneck'
// bottleneck: end
import { defaultLagSettings, lagIncidentSchema, lagSettingsSchema, MAX_INCIDENTS_PER_SESSION, type LagSettings } from './lag' // lag

export const SESSIONS_FILE = 'sessions.json'
// throttle: begin
import { throttleSummarySchema } from './throttle'
// throttle: end

export const SESSIONS_FILE_VERSION = 5 // throttle: 4 -> 5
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

/**
 * What the frame capture saw while the game ran (version 2). Every number is null when there was
 * no data for it: no FPS capture (overlay hidden, helper not set up) or too few frames.
 */
export const sessionSummarySchema = z
  .object({
    /** Frames the numbers are based on. */
    frames: z.number().int().min(0),
    avgFps: z.number().min(0).max(100000).nullable(),
    /** FPS of the slowest 1% of the frames; null under 100 frames. */
    low1Fps: z.number().min(0).max(100000).nullable(),
    /** FPS of the slowest 0.1% of the frames; null under 1000 frames. */
    low01Fps: z.number().min(0).max(100000).nullable(),
    /** Frames that took over 3 times the recent average and over 20 ms. */
    spikes: z.number().int().min(0),
    maxFrametimeMs: z.number().min(0).max(1000000).nullable(),
    /** Mean CPU / GPU load in percent over the readings taken while the overlay was shown. */
    avgCpuLoad: z.number().min(0).max(100).nullable(),
    avgGpuLoad: z.number().min(0).max(100).nullable(),
    // bottleneck: begin (version 3)
    /** What limited the game (Bottleneck coach); null/absent when the run was too short or had no samples. */
    bottleneck: verdictSchema.nullable().optional(),
    // bottleneck: end
    // throttle: begin (version 4)
    /** Why clocks fell (Throttle view); null/absent when there was too little play or no readings. */
    throttle: throttleSummarySchema.nullable().optional(),
    // throttle: end
    // runcard: begin
    /**
     * Frame-time histogram for the Run Card: 24 whole numbers, thousandths of the frames per
     * bin (see HIST_EDGES_MS in runcard.ts). Optional and unversioned: older sessions have none.
     */
    histogram: z.array(z.number().int().min(0).max(1000)).length(24).optional()
    // runcard: end
  })
  .strict()
export type SessionSummary = z.infer<typeof sessionSummarySchema>

// regress: begin
/**
 * Facts read ONCE when the game started, so a later "what changed?" can compare sessions. Optional and
 * unversioned (sessions.json stays at version 5): older sessions have none. A value that could not be
 * read is absent, never guessed.
 */
export const sessionContextSchema = z
  .object({
    /** Windows' graphics driver version string of the first adapter. */
    gpuDriver: z.string().min(1).max(40).optional(),
    /** os.release() (Windows build string). */
    osBuild: z.string().min(1).max(40).optional(),
    /** The game program file: size in bytes and last-modified time (ISO). A patch or reinstall changes them. */
    exeSize: z.number().int().min(0).optional(),
    exeModified: isoSchema.optional(),
    /** Name of the Windows power plan that was active. */
    powerPlan: z.string().min(1).max(60).optional(),
    /** Refresh rate of the primary display in Hz. */
    refreshHz: z.number().int().min(1).max(1000).optional()
  })
  .strict()
export type SessionContext = z.infer<typeof sessionContextSchema>
// regress: end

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
    clockWarning: z.boolean(),
    /** Frame and load summary; null when no frame data was captured (version 2). */
    summary: sessionSummarySchema.nullable(),
    /** Lag events the lag detective explained during this session (version 3; absent when there were none). */
    incidents: z.array(lagIncidentSchema).max(MAX_INCIDENTS_PER_SESSION).optional(), // lag
    /** What the PC looked like when the game started (regress: optional, absent on older sessions). */
    context: sessionContextSchema.optional() // regress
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
    active: z.array(activeSessionSchema).max(MAX_ACTIVE_SESSIONS),
    /** The lag detective's switches (version 3). */
    lag: lagSettingsSchema // lag
  })
  .strict()
export type SessionsFile = z.infer<typeof sessionsFileSchema>

export function createDefaultSessionsFile(): SessionsFile {
  return { version: SESSIONS_FILE_VERSION, sessions: [], active: [], lag: defaultLagSettings() }
}

/** What the Sessions page receives. `sessions` is newest first. */
export interface SessionsSnapshot {
  sessions: SessionRecord[]
  active: ActiveSession[]
  /** Why the history cannot be used or changed (the file on disk could not be understood), or null. */
  loadError: string | null
  max: number
  safeMode: boolean
  /** The lag detective's switches. */
  lag: LagSettings // lag
}
