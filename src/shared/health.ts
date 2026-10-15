/**
 * Hardware health watchdog: the shapes the main process and the Doctor page share, and
 * health.json (one small reading per day, at most 90 days, so "your SSD wear went from 3% to
 * 5% in a month" is possible). No Node or Electron imports here.
 *
 * Nothing in this feature changes anything on the PC: every reading is a read-only query and every
 * item says what it means for games and what the person can do. Nothing is fixed for them.
 */
import { z } from 'zod'

export const HEALTH_FILE = 'health.json'
export const HEALTH_FILE_VERSION = 1
/** Most daily readings kept. The oldest are dropped first. */
export const HEALTH_MAX_DAYS = 90
/** The Windows event log is read back this many days. */
export const HEALTH_EVENT_WINDOW_DAYS = 30
/** Automatic reads happen at most this often (when the Doctor is opened or the app starts). */
export const HEALTH_AUTO_INTERVAL_MS = 24 * 60 * 60 * 1000
/** A manual "Read again" within this time of the last read shows the last result instead of querying again. */
export const HEALTH_MANUAL_GAP_MS = 60 * 1000

export const HEALTH_VERDICTS = ['ok', 'watch', 'act', 'unavailable'] as const
export type HealthVerdict = (typeof HEALTH_VERDICTS)[number]

export const HEALTH_VERDICT_LABELS: Record<HealthVerdict, string> = {
  ok: 'OK',
  watch: 'Watch',
  act: 'Act soon',
  unavailable: 'Not available'
}

export const HEALTH_GROUPS = ['drive', 'space', 'memory', 'power', 'storage-errors', 'gpu', 'battery', 'temperature'] as const
export type HealthGroup = (typeof HEALTH_GROUPS)[number]

export const HEALTH_GROUP_LABELS: Record<HealthGroup, string> = {
  drive: 'Drives',
  space: 'Free space',
  memory: 'Memory and hardware errors',
  power: 'Unexpected shutdowns',
  'storage-errors': 'Drive errors in the Windows log',
  gpu: 'Graphics driver resets',
  battery: 'Battery',
  temperature: 'Temperature'
}

export interface HealthItem {
  /** Stable id: "disk-0", "space-D", "whea", "shutdowns", "storage-errors", "gpu-resets", "battery", "temperature". */
  id: string
  group: HealthGroup
  title: string
  verdict: HealthVerdict
  /** What was read, in plain words. */
  reading: string
  /** What it means for games. */
  meaning: string
  /** What the person can do (never done for them), or null when there is nothing to do. */
  todo: string | null
  /** True when a reading is missing because Windows only gives it to an administrator. */
  needsAdmin: boolean
}

export interface HealthReport {
  /** ISO time of the read these items came from; null when nothing was read yet. */
  at: string | null
  items: HealthItem[]
  /** Sentences such as "Samsung SSD 870 EVO: wear went from 3% to 5% in 30 days". */
  trend: string[]
  /** Days of readings kept so far. */
  daysKept: number
  /** True when this call ran the queries; false when it returned the last stored read. */
  ranNow: boolean
  /** Why the last stored read was shown instead of a fresh one (rate limit), or null. */
  throttled: string | null
  /** Where the facts came from: this PC or a test fixture (safe mode only). */
  source: 'windows' | 'fixture'
  /** Why health.json could not be used, or null. The items above are still read. */
  fileProblem: string | null
  /** Things the read could not do, in words (a query timed out, a reading needs administrator rights). */
  notes: string[]
}

// ---- health.json -----------------------------------------------------------------

const clip = (n: number) => z.string().max(n)
const dayString = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
const reading = z.number().finite().min(0).max(1e12)

export const healthItemSchema = z
  .object({
    id: clip(40),
    group: z.enum(HEALTH_GROUPS),
    title: clip(120),
    verdict: z.enum(HEALTH_VERDICTS),
    reading: clip(400),
    meaning: clip(500),
    todo: clip(500).nullable(),
    needsAdmin: z.boolean()
  })
  .strict()

export const healthDaySchema = z
  .object({
    day: dayString,
    /** Per physical disk (key = Windows device id). The model name, not a serial number. */
    disks: z
      .record(
        z.string().max(16),
        z
          .object({
            name: clip(80),
            wearPct: z.number().min(0).max(100).nullable(),
            tempC: z.number().min(-50).max(200).nullable(),
            readErrors: reading.nullable(),
            writeErrors: reading.nullable()
          })
          .strict()
      )
      .refine((r) => Object.keys(r).length <= 16, 'too many disks'),
    /** Free space as a percent, per drive letter ("C"). */
    freePct: z.record(z.string().regex(/^[A-Z]$/), z.number().min(0).max(100)),
    /** Counts over the last 30 days of the Windows log; null when that query failed. */
    events: z
      .object({
        whea: reading.nullable(),
        shutdowns: reading.nullable(),
        storage: reading.nullable(),
        gpuResets: reading.nullable()
      })
      .strict(),
    batteryWearPct: z.number().min(0).max(100).nullable(),
    zoneTempC: z.number().min(-50).max(200).nullable()
  })
  .strict()
export type HealthDay = z.infer<typeof healthDaySchema>

export const healthFileSchema = z
  .object({
    version: z.literal(HEALTH_FILE_VERSION),
    /** ISO time of the last read (rate limiting). */
    lastRunAt: z.string().max(40).nullable(),
    /** The verdict per item at the last read, to tell what changed. */
    verdicts: z.record(z.string().max(40), z.enum(HEALTH_VERDICTS)).refine((r) => Object.keys(r).length <= 64, 'too many items'),
    /** The items of the last read, so the page has something to show before the next read. */
    latest: z.array(healthItemSchema).max(64),
    /** Oldest first, one per day, at most HEALTH_MAX_DAYS. */
    days: z.array(healthDaySchema).max(HEALTH_MAX_DAYS)
  })
  .strict()
  .superRefine((f, ctx) => {
    for (let i = 1; i < f.days.length; i++) {
      const a = f.days[i - 1]
      const b = f.days[i]
      if (a && b && a.day >= b.day) ctx.addIssue({ code: 'custom', path: ['days', i, 'day'], message: `days must be strictly increasing (${a.day} then ${b.day})` })
    }
  })
export type HealthFile = z.infer<typeof healthFileSchema>

export function createDefaultHealthFile(): HealthFile {
  return { version: HEALTH_FILE_VERSION, lastRunAt: null, verdicts: {}, latest: [], days: [] }
}
