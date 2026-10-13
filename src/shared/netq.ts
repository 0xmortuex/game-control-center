/**
 * Network quality tooling: types and schemas shared by the main process and
 * the Network page. Nothing here touches the system.
 */
import { z } from 'zod'
import { hostSchema, idSchema } from './schemas'
import type { DnsPresetId, PingSample } from './types'

export const NETQ_FILE_VERSION = 1

/** How many targets the monitor holds, and how many game servers one game may list. */
export const NETQ_MAX_TARGETS = 12
export const NETQ_MAX_GAME_SERVERS = 4
/** Samples kept per target (2 minutes at the page's 1 s tick). */
export const NETQ_WINDOW = 120
/** Fewer samples than this give no verdict. */
export const NETQ_MIN_SAMPLES_FOR_VERDICT = 10

const portSchema = z.number().int().min(1).max(65535)

/** A measured target: TCP connect timing to host:port, or the OS ping (ICMP echo). */
export const netqTargetSchema = z
  .object({
    id: idSchema,
    label: z.string().trim().min(1).max(40),
    host: hostSchema,
    method: z.enum(['tcp', 'icmp']),
    /** TCP port; null for ICMP. */
    port: portSchema.nullable()
  })
  .strict()
  .superRefine((t, ctx) => {
    if (t.method === 'tcp' && t.port === null) ctx.addIssue({ code: 'custom', path: ['port'], message: 'a TCP target needs a port' })
    if (t.method === 'icmp' && t.port !== null) ctx.addIssue({ code: 'custom', path: ['port'], message: 'an ICMP target has no port' })
  })
export type NetqTarget = z.infer<typeof netqTargetSchema>

/** What the user types for a target (the id is made by the app). */
export const netqTargetInputSchema = z
  .object({
    label: z.string().trim().min(1).max(40),
    host: hostSchema,
    method: z.enum(['tcp', 'icmp']),
    port: portSchema.nullable()
  })
  .strict()
export type NetqTargetInput = z.infer<typeof netqTargetInputSchema>

/** One "this game's server": a host, plus a TCP port or null to use ping. */
export const netqGameServerSchema = z.object({ host: hostSchema, port: portSchema.nullable() }).strict()
export type NetqGameServer = z.infer<typeof netqGameServerSchema>

export const netqSettingsSchema = z.object({ monitorWhileGame: z.boolean() }).strict()
export type NetqSettings = z.infer<typeof netqSettingsSchema>

export const netqFileSchema = z
  .object({
    version: z.literal(NETQ_FILE_VERSION),
    targets: z.array(netqTargetSchema).min(1).max(NETQ_MAX_TARGETS),
    /** Game id (a game in data.json) -> the hosts the user typed for that game. */
    gameServers: z.record(idSchema, z.array(netqGameServerSchema).max(NETQ_MAX_GAME_SERVERS)),
    settings: netqSettingsSchema
  })
  .strict()
  .superRefine((f, ctx) => {
    const ids = new Set<string>()
    for (const t of f.targets) {
      if (ids.has(t.id)) ctx.addIssue({ code: 'custom', path: ['targets'], message: `target id "${t.id}" appears twice` })
      ids.add(t.id)
    }
  })
export type NetqFile = z.infer<typeof netqFileSchema>

export const DEFAULT_NETQ_TARGETS: NetqTarget[] = [
  { id: 'cloudflare', label: 'Cloudflare', host: '1.1.1.1', method: 'tcp', port: 443 },
  { id: 'google', label: 'Google', host: '8.8.8.8', method: 'tcp', port: 443 },
  { id: 'quad9', label: 'Quad9', host: '9.9.9.9', method: 'tcp', port: 443 }
]
export const DEFAULT_NETQ_IDS: readonly string[] = DEFAULT_NETQ_TARGETS.map((t) => t.id)

export function defaultNetqFile(): NetqFile {
  return { version: NETQ_FILE_VERSION, targets: DEFAULT_NETQ_TARGETS.map((t) => ({ ...t })), gameServers: {}, settings: { monitorWhileGame: false } }
}

// ---- measurement results -------------------------------------------------

export interface QualityStats {
  /** Samples in the window, lost ones included. */
  count: number
  /** Samples that got an answer. */
  received: number
  lossPercent: number
  last: number | null
  min: number | null
  avg: number | null
  max: number | null
  /** Nearest-rank 95th percentile of the answered samples. */
  p95: number | null
  /** Mean absolute difference between consecutive answered samples. */
  jitter: number | null
}

export type VerdictKind = 'unknown' | 'good' | 'fair' | 'spiky' | 'slow' | 'losing'
export interface Verdict {
  kind: VerdictKind
  text: string
}

export interface NetqTargetData {
  id: string
  label: string
  host: string
  method: 'tcp' | 'icmp'
  port: number | null
  source: 'default' | 'custom' | 'game'
  /** Set for source = 'game'. */
  gameName: string | null
  samples: PingSample[]
  stats: QualityStats
  verdict: Verdict
  /** The last probe failed to run at all (not a lost sample): why. */
  error: string | null
}

export interface NetqSnapshot {
  running: boolean
  /** 'page' = the Network page is open; 'game' = "monitor while a game runs"; null = stopped. */
  reason: 'page' | 'game' | null
  intervalMs: number
  windowSize: number
  targets: NetqTargetData[]
  file: NetqFile
  /** Names of the games running now (their servers are in the target list). */
  runningGames: string[]
}

// ---- DNS benchmark ---------------------------------------------------------

export interface DnsBenchRow {
  /** 'cloudflare' | 'google' | 'quad9' | 'isp' | 'current' */
  id: string
  label: string
  servers: string[]
  /** The existing DNS preset this row maps to ('current' has none). */
  presetId: DnsPresetId | null
  rank: number | null
  ok: number
  failed: number
  median: number | null
  avg: number | null
  p95: number | null
  min: number | null
  max: number | null
  /** Why the row was not (fully) measured: no servers known, gave up after repeated failures. */
  note: string | null
}

export interface DnsBenchResult {
  at: number
  names: string[]
  runs: number
  rows: DnsBenchRow[]
  /** Always says the results are from this PC, now. */
  caveat: string
}

// ---- doctor ----------------------------------------------------------------

export type DoctorSeverity = 'problem' | 'warning' | 'info' | 'ok'

export interface DoctorCheck {
  id: 'gateway' | 'internet' | 'dns' | 'https'
  title: string
  status: 'pass' | 'warn' | 'fail' | 'unknown'
  detail: string
}

export interface DoctorSuggestion {
  id: string
  severity: DoctorSeverity
  title: string
  detail: string
}

export interface NetDoctorReport {
  at: number
  checks: DoctorCheck[]
  /** Most important first. */
  suggestions: DoctorSuggestion[]
}
