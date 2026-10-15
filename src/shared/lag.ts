/**
 * Lag detective: the shapes it stores and exchanges. An incident is one lag event (a frame-time
 * spike, an FPS drop or a ping spike) with a plain-English verdict and the few seconds of readings
 * around it.
 *
 * Everything is stored inside the play session's record in sessions.json (optional `incidents`
 * field, sessions.json version 3). Process NAMES only: no command lines, no paths. Nothing here
 * leaves the machine.
 */
import { z } from 'zod'

/** The recorder keeps this many seconds of readings; an incident is cut out of them. */
export const LAG_WINDOW_SECONDS = 90
/** An incident shows this many seconds before the event and this many after it. */
export const LAG_BEFORE_SECONDS = 10
export const LAG_AFTER_SECONDS = 5
/** Most incidents kept for one session; further ones are counted but not stored. */
export const MAX_INCIDENTS_PER_SESSION = 30
/** Most incidents kept in the whole history; the oldest sessions lose theirs first. */
export const MAX_INCIDENTS_TOTAL = 1000
/** Points per timeline series: 10 s before + the event + 5 s after, with room for a clock rounding. */
export const MAX_TIMELINE_POINTS = 18

// flight: begin
/** Points of the long frame-time series kept with an incident (one per 3 s of the 90 s window). */
export const MAX_LONG_POINTS = 32
export const LONG_STEP_SECONDS = 3
/** The Black Box neighbourhood: this many seconds either side of an incident. */
export const NEIGHBOURHOOD_SECONDS = 120
// flight: end

export const LAG_SENSITIVITIES =['low', 'normal', 'high'] as const
export type LagSensitivity = (typeof LAG_SENSITIVITIES)[number]

export const lagSettingsSchema = z
  .object({
    enabled: z.boolean(),
    sensitivity: z.enum(LAG_SENSITIVITIES)
  })
  .strict()
export type LagSettings = z.infer<typeof lagSettingsSchema>

export function defaultLagSettings(): LagSettings {
  return { enabled: true, sensitivity: 'normal' }
}

export const LAG_KINDS = ['frametime', 'fps-drop', 'ping'] as const
export type LagKind = (typeof LAG_KINDS)[number]

export const LAG_CAUSES = ['disk', 'cpu-process', 'cpu-bound', 'gpu-bound', 'memory', 'network', 'throttle'] as const
export type LagCauseKind = (typeof LAG_CAUSES)[number]

/** dominant = one clear cause; probable = the best of several; nothing-obvious = nothing readable moved. */
export const LAG_VERDICTS = ['dominant', 'probable', 'nothing-obvious'] as const
export type LagVerdict = (typeof LAG_VERDICTS)[number]

const seriesSchema = z.array(z.number().min(-1).max(10_000_000).nullable()).max(MAX_TIMELINE_POINTS)

export const lagIncidentSchema = z
  .object({
    id: z.string().min(1).max(64),
    /** When it happened (the PC clock). */
    at: z.iso.datetime(),
    kind: z.enum(LAG_KINDS),
    /** The reading at its worst and what was normal just before it. Frame time and ping in ms, FPS in frames per second. */
    value: z.number().min(0).max(10_000_000),
    normal: z.number().min(0).max(10_000_000).nullable(),
    /** How long it lasted in seconds (1 for a single hitch). */
    seconds: z.number().int().min(1).max(3600),
    verdict: z.enum(LAG_VERDICTS),
    headline: z.string().max(240),
    details: z.array(z.string().max(220)).max(5),
    causes: z
      .array(
        z
          .object({
            kind: z.enum(LAG_CAUSES),
            score: z.number().min(0).max(1),
            text: z.string().max(200),
            // flight: begin (optional, so sessions.json stays at version 4 and older incidents still load)
            /** How sure the analysis is, 0..1: the score shared out between the causes and capped when one reading alone points at it. */
            confidence: z.number().min(0).max(1).optional(),
            /** The readings behind it, one short line each ("CPU 'TiWorker' 38% for 6 s"). Process names only. */
            evidence: z.array(z.string().max(140)).max(3).optional()
            // flight: end
          })
          .strict()
      )
      .max(4),
    /** Programs that were busiest while it happened (the game and this app are left out). Names only. */
    suspects: z
      .array(z.object({ name: z.string().min(1).max(64), what: z.enum(['cpu', 'disk']), share: z.number().min(0).max(100) }).strict())
      .max(5),
    suggestion: z.string().max(260).nullable(),
    timeline: z
      .object({
        /** Seconds of the first point relative to the event (negative = before). */
        startOffset: z.number().int().min(-LAG_WINDOW_SECONDS).max(0),
        frametimeMs: seriesSchema,
        fps: seriesSchema,
        pingMs: seriesSchema,
        cpu: seriesSchema,
        gpu: seriesSchema,
        disk: seriesSchema
      })
      .strict(),
    // flight: begin (the flight recorder's extra context; optional)
    context: z
      .object({
        /** The longest frame of every 3 s over the whole recorded window (about 90 s), oldest first. */
        frametimeLongMs: z.array(z.number().min(0).max(10_000_000).nullable()).max(MAX_LONG_POINTS),
        /** Seconds of the first long point relative to the event (negative = before). */
        longStartOffset: z.number().int().min(-LAG_WINDOW_SECONDS - 10).max(0),
        /** Same points and offset as `timeline`: the graphics card clock as a percent of its maximum, and the CPU's "% performance limit". */
        gpuClockPct: seriesSchema,
        perfLimit: seriesSchema
      })
      .strict()
      .optional()
    // flight: end
  })
  .strict()
export type LagIncident = z.infer<typeof lagIncidentSchema>

// flight: begin (export and Black Box neighbourhood: shapes exchanged over IPC)
export const lagExportRequestSchema = z
  .object({ sessionId: z.string().min(1).max(64), incidentId: z.string().min(1).max(64).optional() })
  .strict()
export type LagExportRequest = z.infer<typeof lagExportRequestSchema>

export const lagNeighbourhoodRequestSchema = z.object({ sessionId: z.string().min(1).max(64), incidentId: z.string().min(1).max(64) }).strict()
export type LagNeighbourhoodRequest = z.infer<typeof lagNeighbourhoodRequestSchema>

export interface LagExportResult {
  /** False when the person cancelled the save dialog. */
  saved: boolean
  path: string | null
  incidents: number
}

export interface LagNeighbourLine {
  t: string
  kind: string
  title: string
  detail: string | null
}

export interface LagNeighbourhood {
  /** False when the Black Box is switched off, so an empty list is not read as "nothing happened". */
  blackBoxOn: boolean
  windowSeconds: number
  events: LagNeighbourLine[]
  // culprit: begin
  /** A browser tab that Vex measured as busy at that time (a cause candidate, never stored with the incident). */
  tabCause?: LagTabCause | null
  // culprit: end
}

// culprit: begin
export interface LagTabCause {
  host: string
  cpuPct: number
  text: string
  confidence: number
  evidence: string[]
}
// culprit: end
// flight: end

/** What the app shows live while a game runs (the overlay page badge). */
export interface LagLiveGame {
  gameId: string
  gameName: string
  /** Incidents so far this session (counted when they happen, even if the verdict is still being written). */
  events: number
  lastHeadline: string | null
  lastAt: string | null
}

export interface LagLive {
  enabled: boolean
  sensitivity: LagSensitivity
  games: LagLiveGame[]
  /** Average and worst time one once-a-second reading took (ms), measured. Null before the first one. */
  overheadMs: { avg: number; max: number } | null
  /** Why the readings are partly or fully missing, or null. */
  problem: string | null
}
