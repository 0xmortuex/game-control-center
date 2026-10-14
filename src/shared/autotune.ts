/**
 * Self-tuning boost ("Auto-tune"): the schema of the app's own file `autotune.json`, the constants
 * of the trial rules, and the shapes the Boost page and the main process exchange.
 *
 * What it is: for a game the owner opted in, GCC runs measured A/B trials across normal play
 * sessions (one tweak at a time, "on" and "off" sessions alternated in a seeded, balanced order)
 * and keeps only what measurably improves THAT game. Everything it applies goes through the
 * existing advanced boost (snapshot first, put back at exit, crash recovery).
 *
 * Nothing in this file touches the system.
 */
import { z } from 'zod'
import { TWEAKS, tweakIdSchema, type TweakId } from './boost2'

export const AUTOTUNE_FILE = 'autotune.json'
export const AUTOTUNE_VERSION = 1

// ---- the rules (one place, so the page, the log and the tests quote the same numbers) -------------

/** Seconds at the start of a game session that are never measured (loading, shader build, menus). */
export const WARMUP_SECONDS = 90
/** Blocks per arm needed before any verdict (12 blocks of 10 s = 2 minutes of steady play). */
export const DEFAULT_MIN_BLOCKS = 12
export const MIN_BLOCKS_LIMITS = { min: 6, max: 120 } as const
/** Sessions per arm needed before any verdict: blocks inside one session are not independent. */
export const MIN_SESSIONS_PER_ARM = 3
/** A trial stops here: "inconclusive: leave off". */
export const DEFAULT_MAX_SESSIONS_PER_ARM = 10
export const MAX_SESSIONS_LIMITS = { min: 4, max: 20 } as const
/** A session needs this many usable blocks (30 s of steady play) to count as a session. */
export const MIN_SESSION_BLOCKS = 3
/** The other metric may not be lower than this share of its baseline (point estimate). */
export const REGRESSION_TOLERANCE = 0.03
/** A frame longer than this is a stall (alt-tab, loading, disk): the 10 s block is thrown away. */
export const STALL_MS = 250
/** A 10 s block whose frame rate moved by no more than this is held at a limiter (menu, cap, vsync). */
export const FLAT_RANGE_FPS = 1
/** Seconds of a block that need a frame rate of at least MIN_ACTIVE_FPS to count as "playing". */
export const MIN_ACTIVE_SECONDS = 8
export const MIN_ACTIVE_FPS = 10
/** A median GPU load under this is a menu or a loading screen. */
export const MIN_ACTIVE_GPU_LOAD = 8

export const CONFIDENCE_LEVEL = 0.95

// ---- the catalog subset that may be tested -------------------------------------------------------

/**
 * Only tweaks labelled "proven" or "situational" are ever tested, never "placebo" ones, and never
 * tweaks that stay after the game exits (a fullscreen flag only applies at the next start, so
 * an on/off comparison inside one session means nothing).
 */
export const TUNABLE_TWEAKS: readonly TweakId[] = TWEAKS.filter((t) => t.evidence !== 'placebo' && !t.persistent).map((t) => t.id)

export const FAST_UNIT_ID = 'preset:safe'
export const FAST_TWEAKS: readonly TweakId[] = ['power.minProcessor', 'game.ecoQosOff', 'capture.gameDvrOff', 'capture.gameModeOn']

export const unitIdSchema = z.union([tweakIdSchema, z.literal(FAST_UNIT_ID)])
export type UnitId = z.infer<typeof unitIdSchema>

export interface TrialUnit {
  id: UnitId
  title: string
  tweaks: TweakId[]
}

export function trialUnits(mode: TuneMode): TrialUnit[] {
  if (mode === 'fast') return [{ id: FAST_UNIT_ID, title: 'The whole Safe preset against nothing', tweaks: [...FAST_TWEAKS] }]
  return TUNABLE_TWEAKS.map((id) => ({ id, title: TWEAKS.find((t) => t.id === id)?.title ?? id, tweaks: [id] }))
}

// ---- the file --------------------------------------------------------------------------------------

export const TUNE_MODES = ['single', 'fast'] as const
export type TuneMode = (typeof TUNE_MODES)[number]

export const sessionStatSchema = z
  .object({
    at: z.string().max(40),
    /** Usable 10-second blocks of this session. */
    blocks: z.number().int().min(1).max(2000),
    /** Mean of the blocks' 1% low FPS, null when no block had one. */
    fps1Low: z.number().finite().nullable(),
    fpsAvg: z.number().finite().nullable()
  })
  .strict()
export type SessionStat = z.infer<typeof sessionStatSchema>

const armSchema = z.object({ sessions: z.array(sessionStatSchema).max(MAX_SESSIONS_LIMITS.max) }).strict()
export type Arm = z.infer<typeof armSchema>

export const TUNE_STATUSES = ['testing', 'kept', 'dropped', 'inconclusive'] as const
export type TuneStatus = (typeof TUNE_STATUSES)[number]

export const effectSchema = z
  .object({
    metric: z.enum(['fps1Low', 'fpsAvg']),
    /** on minus off, in fps. */
    diff: z.number().finite(),
    diffPercent: z.number().finite().nullable(),
    ci95: z.tuple([z.number().finite(), z.number().finite()]),
    sessionsOn: z.number().int().min(0),
    sessionsOff: z.number().int().min(0),
    blocksOn: z.number().int().min(0),
    blocksOff: z.number().int().min(0)
  })
  .strict()
export type Effect = z.infer<typeof effectSchema>

export const unitStateSchema = z
  .object({
    status: z.enum(TUNE_STATUSES),
    on: armSchema,
    off: armSchema,
    /** Sessions in which this unit could not be applied (two in a row of them stops the trial). */
    failures: z.number().int().min(0).max(99),
    reason: z.string().max(500).nullable(),
    decidedAt: z.string().max(40).nullable(),
    /** The owner's own decision; it wins over the learned one. */
    override: z.enum(['keep', 'drop']).nullable(),
    effect: effectSchema.nullable()
  })
  .strict()
export type UnitState = z.infer<typeof unitStateSchema>

export const logEntrySchema = z.object({ at: z.string().max(40), text: z.string().max(500) }).strict()
export type LogEntry = z.infer<typeof logEntrySchema>

export const MAX_LOG_ENTRIES = 60
export const MAX_GAMES = 60
export const MAX_UNITS = 12

export const tuneGameSchema = z
  .object({
    enabled: z.boolean(),
    mode: z.enum(TUNE_MODES),
    /** Bumped by "Reset learned settings": a new seed gives a new order. */
    resets: z.number().int().min(0).max(9999),
    seed: z.number().int().min(0).max(0xffffffff),
    minBlocks: z.number().int().min(MIN_BLOCKS_LIMITS.min).max(MIN_BLOCKS_LIMITS.max),
    maxSessionsPerArm: z.number().int().min(MAX_SESSIONS_LIMITS.min).max(MAX_SESSIONS_LIMITS.max),
    units: z.record(z.string().max(40), unitStateSchema).refine((r) => Object.keys(r).length <= MAX_UNITS, 'too many trial units'),
    /** Why a tweak could not be tested the last time (nothing to do on this PC, protected program, ...). */
    skipped: z.record(z.string().max(40), z.string().max(300)).refine((r) => Object.keys(r).length <= MAX_UNITS, 'too many entries'),
    /** Play sessions that gave no usable measurement (too short, menus, no FPS). */
    wasted: z.number().int().min(0).max(100000),
    log: z.array(logEntrySchema).max(MAX_LOG_ENTRIES)
  })
  .strict()
export type TuneGame = z.infer<typeof tuneGameSchema>

export const autotuneFileSchema = z
  .object({
    version: z.literal(AUTOTUNE_VERSION),
    /** The global switch "Pause auto-tuning": no trials anywhere while true. */
    paused: z.boolean(),
    games: z.record(z.string().max(80), tuneGameSchema).refine((r) => Object.keys(r).length <= MAX_GAMES, 'too many games')
  })
  .strict()
export type AutotuneFile = z.infer<typeof autotuneFileSchema>

export function emptyUnit(): UnitState {
  return { status: 'testing', on: { sessions: [] }, off: { sessions: [] }, failures: 0, reason: null, decidedAt: null, override: null, effect: null }
}

/** FNV-1a: the same game id always gives the same seed. */
export function hashString(s: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h >>> 0
}

export function defaultTuneGame(gameId: string): TuneGame {
  return {
    enabled: false,
    mode: 'single',
    resets: 0,
    seed: hashString(`${gameId}#0`),
    minBlocks: DEFAULT_MIN_BLOCKS,
    maxSessionsPerArm: DEFAULT_MAX_SESSIONS_PER_ARM,
    units: {},
    skipped: {},
    wasted: 0,
    log: []
  }
}

// ---- what the page sees ----------------------------------------------------------------------------------

export type TuneRowState = 'keeping' | 'dropped' | 'testing' | 'inconclusive' | 'unavailable'

export interface TuneRow {
  unit: UnitId
  title: string
  tweaks: TweakId[]
  state: TuneRowState
  /** One plain line: "+4.2% 1% low (...)", "no clear difference", "Testing: 2 on, 3 off sessions". */
  text: string
  /** The decision is the owner's, not the learned one. */
  overridden: 'keep' | 'drop' | null
  sessionsOn: number
  sessionsOff: number
  blocksOn: number
  blocksOff: number
  effect: Effect | null
  kept: boolean
}

export interface TuneCurrentTrial {
  unit: UnitId | null
  title: string | null
  arm: 'on' | 'off' | null
  /** What is applied right now in this session (the kept tweaks, plus the one under test in an "on" session). */
  applied: TweakId[]
  secondsSinceStart: number
  warmupLeft: number
  blocks: number
  rejected: Record<string, number>
  note: string | null
}

export interface TuneSnapshot {
  gameId: string
  gameName: string
  enabled: boolean
  mode: TuneMode
  paused: boolean
  minBlocks: number
  maxSessionsPerArm: number
  /** "Off", "Paused", "Learning 3/7 tweaks", "Done". */
  stateLabel: string
  decided: number
  total: number
  done: boolean
  rows: TuneRow[]
  log: LogEntry[]
  current: TuneCurrentTrial | null
  wasted: number
  /** The kept tweaks (what "Apply what it learned now" applies). */
  kept: TweakId[]
  fpsReady: boolean
  gameRunning: boolean
  explanation: string
  caveat: string
  loadError: string | null
}

export const tuneGamePatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    mode: z.enum(TUNE_MODES).optional(),
    minBlocks: z.number().int().min(MIN_BLOCKS_LIMITS.min).max(MIN_BLOCKS_LIMITS.max).optional(),
    maxSessionsPerArm: z.number().int().min(MAX_SESSIONS_LIMITS.min).max(MAX_SESSIONS_LIMITS.max).optional()
  })
  .strict()
export type TuneGamePatch = z.infer<typeof tuneGamePatchSchema>

export const tuneOverrideSchema = z.enum(['keep', 'drop', 'auto'])
export type TuneOverride = z.infer<typeof tuneOverrideSchema>

export const EXPLANATION =
  'Auto-tune tries one tweak at a time. In one play session the tweak is on, in the next it is off, in an order that was shuffled once (so time of day and the map even out). It only counts the steady part of a session: the first 90 seconds, menus, frame rates held at a cap and stalls are thrown away. A tweak is kept only when its 1% low (or average FPS) is clearly better, by at least 2% and 1 fps, with the 95% range above zero and no loss in the other number. It is dropped when the data rules out a gain worth having. Everything it changes goes through the advanced boost, so it is read back first and put back when the game exits.'

export const TUNE_CAVEAT =
  'Frame rates are noisy: the scene, the map, background tasks and temperature move them from one session to the next. A few sessions can not prove a small difference, so a trial needs several sessions per side (at least 3, up to 10) and may end as "inconclusive: leave off". A percentage is only shown with the number of sessions and 10-second blocks behind it.'

/** Every number the page shows about an effect carries its sample sizes; without them it shows none. */
export function effectLabel(e: Effect | null): string {
  if (!e) return 'no measurement yet'
  const sizes = [e.sessionsOn, e.sessionsOff, e.blocksOn, e.blocksOff]
  if (sizes.some((n) => !Number.isFinite(n) || n < 1)) return 'no number shown: the sample sizes are missing'
  const name = e.metric === 'fps1Low' ? '1% low' : 'average FPS'
  const r = (n: number): string => (Math.round(n * 10) / 10).toString()
  const signed = (n: number): string => `${n >= 0 ? '+' : ''}${r(n)}`
  const pct = e.diffPercent === null ? '' : `${signed(e.diffPercent)}% `
  return `${pct}${name} (${signed(e.diff)} fps, 95% range ${signed(e.ci95[0])} to ${signed(e.ci95[1])} fps; ${e.sessionsOn} sessions / ${e.blocksOn} blocks on, ${e.sessionsOff} sessions / ${e.blocksOff} blocks off)`
}
