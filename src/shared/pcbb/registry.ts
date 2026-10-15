/**
 * The kind registry: one zod schema per kind of event (version 1). Fields not listed are stripped
 * on write; long text is shortened, not refused. A line that cannot satisfy its schema is not written
 * (the writer reports that once per run; it never throws into the caller).
 *
 * What these schemas hold is deliberately small: a pointer (`ref` on the event) plus the few numbers
 * a query needs without opening the owner's file. The owner's store keeps the payload.
 */
import { z } from 'zod'
import { EVENT_KINDS, type PcbbKind } from './types'

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s
}
const text = (n: number) => z.string().transform((s) => clip(s, n))
const count = z.number().finite().min(0).max(1e15)

/** The few numbers/labels worth having in the line itself. */
const SCHEMAS = {
  /** A game session began. The session record itself lives in sessions.json (ref). */
  'game.start': z.object({ exe: text(128), applied: z.array(text(24)).max(8).optional() }),
  /** A game session ended. Frame summary and bottleneck verdict stay in sessions.json (ref). */
  'game.stop': z.object({
    durationMs: z.number().int().min(0).max(1e12),
    endReason: z.enum(['game-exited', 'app-quit', 'recovered']),
    restore: z.enum(['clean', 'problems', 'recovered'])
  }),
  /** A change was made to this PC. The before/after live in journal.json (ref). */
  'boost.apply': z.object({ source: text(24), label: text(120) }),
  /** A change was put back (or the attempt failed). */
  'boost.restore': z.object({ source: text(24), ok: z.boolean() }),
  /** A network check or DNS benchmark reached a verdict. netq.json keeps settings only, so this is the record. */
  'net.verdict': z.object({
    check: z.enum(['doctor', 'dns-bench', 'monitor']),
    verdict: z.enum(['ok', 'warn', 'problem']),
    headline: text(160),
    best: text(60).optional()
  }),
  /** A frame-time spike worth remembering (lag detective). */
  'perf.hitch': z.object({
    ms: count,
    cause: text(80).optional(),
    // flight: begin (the lag detective's ranked causes, compact; the full incident stays in sessions.json via `ref`)
    what: z.enum(['frametime', 'fps-drop', 'ping']).optional(),
    seconds: count.optional(),
    verdict: z.enum(['dominant', 'probable', 'nothing-obvious']).optional(),
    causes: z
      .array(z.object({ kind: text(16), confidence: z.number().min(0).max(1).optional(), text: text(100) }))
      .max(3)
      .optional()
    // flight: end
  }),
  // culprit: begin
  /**
   * Which browser tab was busy (Vex; at most one line a minute, only during a game or when a site stands out).
   * Host names only: a private or Tor row carries no name and no tab count, whatever the writer sent.
   */
  'perf.tabcost': z.object({
    windowMs: z.number().int().min(0).max(1e9),
    spanMs: z.number().int().min(0).max(1e9),
    totalCpuSec: count,
    cpuMeasured: z.boolean(),
    verdict: z.enum(['ok', 'notable', 'heavy']),
    top: z
      .array(
        z
          .object({
            kind: z.enum(['site', 'panel', 'extension', 'system', 'workers', 'unknown', 'private', 'closed']),
            name: text(80).optional(),
            cpuPct: count,
            cpuShare: z.number().min(0).max(1),
            memMB: count,
            tabs: z.number().int().min(0).max(1000)
          })
          .transform((r) => (r.kind === 'private' || r.kind === 'unknown' || r.kind === 'closed' ? { ...r, name: undefined, tabs: 0 } : r))
      )
      .max(5)
  }),
  // culprit: end
  /** Windows throttled a process. */
  'perf.throttle': z.object({ process: text(80), reason: text(120).optional() }),
  /** OS build, GPU driver or app version differs from the last start. */
  'system.update': z.object({
    changes: z.array(z.object({ field: text(24), from: text(80).nullable(), to: text(80).nullable() })).min(1).max(8)
  }),
  /** A download finished (Vex). File name only. */
  'download.finish': z.object({ file: text(120), bytes: count.optional() }),
  /** Tabs were put to sleep (Vex). A host name at most, never a URL. */
  'tab.sleep': z.object({ site: text(80).optional(), count: count.optional() }),
  /** The hardware health watchdog saw an item move between OK / Watch / Act soon (the daily trend lives in health.json). */
  'health.change': z.object({
    item: text(80),
    group: text(24),
    from: z.enum(['ok', 'watch', 'act', 'unavailable']).nullable(),
    to: z.enum(['ok', 'watch', 'act']),
    reading: text(200)
  }),
  /** A message the owner can read. */
  note: z.object({ text: text(200), level: z.enum(['info', 'warn', 'problem']).optional() })
} satisfies Record<PcbbKind, z.ZodType>

/** The only thing the public API says about a schema, so a consumer needs no zod types. */
export interface PcbbKindSchema {
  safeParse(value: unknown): { success: true; data: Record<string, unknown> } | { success: false; error: { message: string } }
}

export const KIND_SCHEMAS: Readonly<Record<PcbbKind, PcbbKindSchema>> = SCHEMAS as unknown as Record<PcbbKind, PcbbKindSchema>

export function kindList(): readonly PcbbKind[] {
  return EVENT_KINDS
}

// ---- masking ---------------------------------------------------------------------

const URL_RE = /\b(?:https?|wss?|ftp):\/\/[^\s"'<>]+/gi
/** A Windows path (drive or UNC): directory segments may hold spaces, the last segment ends at a space. */
const PATH_RE = /(?:[A-Za-z]:[\\/]|\\\\[^\\/\s]+[\\/])(?:[^\\/:*?"<>|\r\n]+[\\/])*[^\s\\/:*?"<>|]*/g

/** URLs become <url>; a path keeps only its last segment (a file name). */
export function maskText(input: string): string {
  return input.replace(URL_RE, '<url>').replace(PATH_RE, (m) => {
    const last = m.split(/[\\/]/).pop() ?? ''
    return last === '' ? '<folder>' : last
  })
}

/** Mask every string inside a plain value (arrays and objects are walked; depth is bounded). */
export function maskValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return maskText(value)
  if (depth > 4) return undefined
  if (Array.isArray(value)) return value.slice(0, 64).map((v) => maskValue(v, depth + 1))
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 64)) out[k] = maskValue(v, depth + 1)
    return out
  }
  return value
}
