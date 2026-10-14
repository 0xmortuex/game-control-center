/**
 * ISP evidence pack and route doctor: types and schemas shared by the main process and the
 * Network page. Nothing here touches the system.
 */
// isp: begin
import { z } from 'zod'
import { idSchema } from './schemas'

export const ISP_FILE = 'isp-evidence.json'
export const ISP_FILE_VERSION = 1

/** One evidence window is one minute of the live quality monitor's samples for one target. */
export const ISP_WINDOW_MS = 60_000
/** Hard cap on stored problem windows, whatever the retention says (about 500 KB at most). */
export const ISP_MAX_WINDOWS = 5000
export const ISP_RETENTION_OPTIONS = [7, 14, 30, 60, 90] as const
export const ISP_DEFAULT_RETENTION_DAYS = 14

/** Verdict kinds that count as a problem window. 'good', 'fair' and 'unknown' are not kept. */
export const ISP_PROBLEM_KINDS = ['losing', 'spiky', 'slow'] as const
export type IspProblemKind = (typeof ISP_PROBLEM_KINDS)[number]

export const ispWindowSchema = z
  .object({
    /** Start of the minute, epoch ms. */
    at: z.number().int().nonnegative(),
    /** What the Network page calls the target (a game server is shown as host:port, never the game's name). */
    target: z.string().min(1).max(80),
    host: z.string().min(1).max(253),
    port: z.number().int().min(1).max(65535).nullable(),
    method: z.enum(['tcp', 'icmp']),
    /** The game this server belongs to, or null. Only the report's opt-in switch ever prints it. */
    game: z.string().min(1).max(60).nullable(),
    /** Samples in the minute, lost ones included, and how many were answered. */
    n: z.number().int().min(1).max(600),
    received: z.number().int().min(0).max(600),
    lossPercent: z.number().min(0).max(100),
    p95: z.number().nonnegative().nullable(),
    jitter: z.number().nonnegative().nullable(),
    avg: z.number().nonnegative().nullable(),
    verdict: z.enum(ISP_PROBLEM_KINDS)
  })
  .strict()
export type IspWindow = z.infer<typeof ispWindowSchema>

/** Per UTC day: how many windows were measured and how many of them showed a problem. */
export const ispCoverageSchema = z.object({ windows: z.number().int().nonnegative(), problems: z.number().int().nonnegative() }).strict()
export type IspCoverage = z.infer<typeof ispCoverageSchema>

export const ispFileSchema = z
  .object({
    version: z.literal(ISP_FILE_VERSION),
    retentionDays: z.number().int().min(1).max(90),
    windows: z.array(ispWindowSchema).max(ISP_MAX_WINDOWS),
    coverage: z.record(z.string().regex(/^\d{4}-\d{2}-\d{2}$/), ispCoverageSchema)
  })
  .strict()
  .superRefine((f, ctx) => {
    for (const [day, c] of Object.entries(f.coverage)) {
      if (c.problems > c.windows) ctx.addIssue({ code: 'custom', path: ['coverage', day], message: 'more problem windows than windows' })
    }
  })
export type IspFile = z.infer<typeof ispFileSchema>

export function defaultIspFile(): IspFile {
  return { version: ISP_FILE_VERSION, retentionDays: ISP_DEFAULT_RETENTION_DAYS, windows: [], coverage: {} }
}

// ---- route doctor ---------------------------------------------------------------------------

export type RouteTool = 'tracert' | 'pathping'
export type RouteZone = 'home' | 'isp' | 'internet' | 'unknown'
export type AddressClass = 'private' | 'cgnat' | 'linklocal' | 'loopback' | 'public'

export interface RouteHop {
  hop: number
  /** null = this hop never answered. */
  address: string | null
  /** The three tracert answers in ms (null = lost). Empty for pathping. */
  rtts: (number | null)[]
  /** Typical round trip to this hop in ms; null when it never answered. */
  medianMs: number | null
  /**
   * Percent of probes lost from here back to the PC. tracert: of 3. pathping: the "Source to here"
   * column over the test (25 or more probes).
   */
  lossPercent: number | null
  /** How many probes that percentage is out of. */
  probes: number | null
  zone: RouteZone
}

export type RouteVerdictKind = 'fine' | 'real-loss' | 'real-latency' | 'suspect-loss' | 'transient' | 'inconclusive'

export interface RouteVerdict {
  kind: RouteVerdictKind
  /** One plain sentence. */
  headline: string
  /** More plain sentences: where, how sure, what to do. */
  detail: string[]
  /** Where the persistent problem starts, or null. */
  startHop: number | null
  zone: RouteZone | null
  /** pathping's 25 probes per hop support a firmer statement than tracert's 3. */
  confidence: 'low' | 'medium'
}

export interface RouteResult {
  at: number
  tool: RouteTool
  /** The host that was traced (what the user picked). */
  host: string
  /** The address the trace was heading for, when it could be read. */
  destination: string | null
  reachedDestination: boolean
  hops: RouteHop[]
  verdict: RouteVerdict
  /** Always states the ICMP rate-limit caveat. */
  caveat: string
  /** Seconds the tool ran. */
  seconds: number
}

export const ROUTE_CAVEAT =
  'Routers in the middle of the route often answer these probes slowly, or drop most of them on purpose, while forwarding your real traffic normally. Only loss or delay that continues all the way to the destination counts as real.'

// ---- snapshot, requests ----------------------------------------------------------------------

export interface IspDay {
  /** UTC date, YYYY-MM-DD. */
  day: string
  windows: number
  problems: number
}

export interface IspSnapshot {
  retentionDays: number
  retentionOptions: readonly number[]
  /** Stored problem windows (all of them, not the shown ones). */
  problemWindows: number
  /** Windows measured (good and bad) inside the retention period. */
  measuredWindows: number
  days: IspDay[]
  /** Newest first, at most 60. */
  recent: IspWindow[]
  /** Targets a route check can be run against. */
  targets: { id: string; label: string; host: string }[]
  /** 'tracert' or 'pathping' while one is running. */
  routeRunning: RouteTool | null
  routes: { tracert: RouteResult | null; pathping: RouteResult | null }
}

export const routeRequestSchema = z.object({ targetId: idSchema, mode: z.enum(['quick', 'long']) }).strict()
export type RouteRequest = z.infer<typeof routeRequestSchema>

export const ISP_REPORT_FORMATS = ['markdown', 'text', 'html'] as const
export type IspReportFormat = (typeof ISP_REPORT_FORMATS)[number]

const typed = (max: number) =>
  z
    .string()
    .max(max)
    // eslint-disable-next-line no-control-regex
    .refine((s) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(s), 'control characters are not allowed')

export const ispReportOptionsSchema = z
  .object({
    format: z.enum(ISP_REPORT_FORMATS),
    /** Typed by the user; blank by default. */
    name: typed(80),
    accountNumber: typed(40),
    notes: typed(600),
    includeGames: z.boolean()
  })
  .strict()
export type IspReportOptions = z.infer<typeof ispReportOptionsSchema>

export interface IspReportResult {
  path: string
  format: IspReportFormat
  lines: number
  /** What the masking pass hid (it never lists the values). */
  masked: string[]
}
// isp: end
