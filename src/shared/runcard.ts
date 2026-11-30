/**
 * Run Card: a small, masked, hash-protected report of ONE play session that a person can hand to
 * someone else (a file or a short code) and that the other person can compare with their own run.
 *
 * Everything here is pure (no clock, no files, no Electron). Hashing, the code and the files are in
 * src/main/runcard.
 *
 * Privacy stance (also in the README):
 *  - A card has a FIXED set of fields (RUNCARD_ALLOWED_PATHS). There is no place in it for a path,
 *    a user name, a program list, a device name, an IP address or a window title. Reading a card
 *    refuses any field that is not on the list.
 *  - The person who makes a card sees exactly what goes in and can switch each optional field off.
 *  - Nothing is uploaded and nothing is fetched. Sharing is the person's own copy, paste or file.
 *  - The hash only catches damage and hand edits. It is not a signature: a card cannot prove who
 *    made it or that the numbers are true.
 *  - Later (not built): an optional "share through my own Vex sync worker" could post the same
 *    sealed text to a worker the person runs. The card format needs no change for that; the hook
 *    is `RunCardService.deps` in src/main/runcard/service.ts, which is where a "send" step would go.
 */
import { z } from 'zod'
import { BOTTLENECK_KINDS, CONFIDENCE_LEVELS, type BottleneckKind } from './bottleneck'
import type { I18n, Translate } from './i18n'
import type { SessionRecord } from './sessions'

// runcard: begin

export const RUNCARD_FORMAT = 'gcc-runcard'
export const RUNCARD_VERSION = 1
export const RUNCARD_FILE_SUFFIX = '.gcc-runcard.json'
export const RUNCARD_CODE_PREFIX = 'GCC-RC1-'
/** A code longer than this is refused when made and when read. */
export const MAX_CODE_CHARS = 8192
/** A card file larger than this is refused unread. */
export const MAX_CARD_FILE_BYTES = 65536
/** Imported cards kept on this PC; the oldest is dropped. */
export const MAX_STORED_CARDS = 50
export const RUNCARDS_FILE = 'runcards.json'
export const RUNCARDS_FILE_VERSION = 1

/** Frame-time bins of the histogram: bin i holds frames with EDGES[i-1] <= ms < EDGES[i]; the last bin is open-ended. */
export const HIST_EDGES_MS: readonly number[] = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 14, 16, 18, 20, 25, 30, 35, 40, 50, 60, 80, 120]
export const HIST_BINS = HIST_EDGES_MS.length + 1
/** Bin shares are whole numbers in thousandths of the frames (they add up to about 1000). */
export const HIST_SCALE = 1000

const shortText = z.string().max(80)

export const runCardSchema = z
  .object({
    /** The game's name from the library preset when the profile came from one, else the profile's name. */
    game: z.string().min(1).max(80),
    /** Local date the run started, YYYY-MM-DD (no time of day). */
    date: z.iso.date(),
    durationSec: z.number().int().min(0).max(10_000_000),
    frames: z.number().int().min(0).max(2_000_000_000),
    avgFps: z.number().min(0).max(100000).nullable(),
    low1Fps: z.number().min(0).max(100000).nullable(),
    low01Fps: z.number().min(0).max(100000).nullable(),
    /** HIST_BINS whole numbers (thousandths of frames per bin), or null when left out / no frame data. */
    histogram: z.array(z.number().int().min(0).max(HIST_SCALE)).length(HIST_BINS).nullable(),
    bottleneck: z
      .object({ kind: z.enum(BOTTLENECK_KINDS), confidence: z.number().min(0).max(1), level: z.enum(CONFIDENCE_LEVELS) })
      .strict()
      .nullable(),
    /** Share (0..1) of the lag events whose most likely cause was throttling; null when there were no events. */
    throttleShare: z.number().min(0).max(1).nullable(),
    /** Lag events by kind; null when left out. */
    lag: z
      .object({
        frametime: z.number().int().min(0).max(100000),
        'fps-drop': z.number().int().min(0).max(100000),
        ping: z.number().int().min(0).max(100000)
      })
      .strict()
      .nullable(),
    settings: z
      .object({
        /** Typed by the person who made the card. */
        resolution: shortText.nullable(),
        preset: shortText.nullable(),
        /** Names only. */
        boostPreset: shortText.nullable(),
        tweaks: z.array(shortText).max(12)
      })
      .strict(),
    hardware: z
      .object({
        gpu: z.string().max(120).nullable(),
        cpu: z.string().max(120).nullable(),
        ramGb: z.number().int().min(1).max(4096).nullable(),
        osBuild: shortText.nullable()
      })
      .strict(),
    note: z.string().max(280).nullable()
  })
  .strict()
export type RunCard = z.infer<typeof runCardSchema>

/** Every field a card may have, as dotted paths. A card with any other field is refused. */
export const RUNCARD_ALLOWED_PATHS: readonly string[] = [
  'game',
  'date',
  'durationSec',
  'frames',
  'avgFps',
  'low1Fps',
  'low01Fps',
  'histogram',
  'bottleneck',
  'bottleneck.kind',
  'bottleneck.confidence',
  'bottleneck.level',
  'throttleShare',
  'lag',
  'lag.frametime',
  'lag.fps-drop',
  'lag.ping',
  'settings',
  'settings.resolution',
  'settings.preset',
  'settings.boostPreset',
  'settings.tweaks',
  'hardware',
  'hardware.gpu',
  'hardware.cpu',
  'hardware.ramGb',
  'hardware.osBuild',
  'note'
]

/** Dotted paths of the object fields of a value (arrays are leaves). */
export function fieldPaths(value: unknown, prefix = ''): string[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return []
  const out: string[] = []
  for (const [k, v] of Object.entries(value)) {
    const p = prefix === '' ? k : `${prefix}.${k}`
    out.push(p, ...fieldPaths(v, p))
  }
  return out
}

export const runCardEnvelopeSchema = z
  .object({
    format: z.literal(RUNCARD_FORMAT),
    version: z.literal(RUNCARD_VERSION),
    appVersion: z.string().max(32),
    createdAt: z.iso.datetime(),
    card: runCardSchema,
    /** SHA-256 over the header and the card (see src/main/runcard/codec.ts). */
    hash: z.string().regex(/^[0-9a-f]{64}$/)
  })
  .strict()
export type RunCardEnvelope = z.infer<typeof runCardEnvelopeSchema>

// ---- what the person may switch off ----------------------------------------------------------

export const RUNCARD_TOGGLES = ['histogram', 'bottleneck', 'lag', 'throttle', 'resolution', 'preset', 'boost', 'tweaks', 'gpu', 'cpu', 'ram', 'os', 'note'] as const
export type CardToggle = (typeof RUNCARD_TOGGLES)[number]
export type CardInclude = Record<CardToggle, boolean>

/*
 * Words that are STORED inside a card are part of the exchange format and stay in English, whatever the
 * app's language: a card is read by other people's apps. They are shown in the reader's language with
 * gameShown() and tweakShown(). The labels of the switches are the catalog keys `runcard.toggle.<id>`.
 */
/** The game name written into a card when the session has none. */
export const UNNAMED_GAME = 'Unnamed game'
/** The names written into a card's tweak list for what the app had on (see appliedNames in main/runcard/service.ts). */
export const APPLIED_NAMES = { boost: 'Game boost', crosshair: 'Crosshair', overlay: 'Overlay' } as const
export const APPLIED_GAMMA_PREFIX = 'Gamma '
export const APPLIED_BYPASS_PREFIX = 'Bypass: '

/** A card's game name on screen. */
export function gameShown(t: Translate, game: string): string {
  return game === UNNAMED_GAME ? t('runcard.unnamedGame') : game
}

/** One entry of a card's tweak list on screen: the app's own names in the reader's language, anything else as written. */
export function tweakShown(t: Translate, name: string): string {
  if (name === APPLIED_NAMES.boost) return t('runcard.applied.boost')
  if (name === APPLIED_NAMES.crosshair) return t('runcard.applied.crosshair')
  if (name === APPLIED_NAMES.overlay) return t('runcard.applied.overlay')
  if (name.startsWith(APPLIED_GAMMA_PREFIX)) return t('runcard.applied.gamma', { level: name.slice(APPLIED_GAMMA_PREFIX.length) })
  if (name.startsWith(APPLIED_BYPASS_PREFIX)) return t('runcard.applied.bypass', { profile: name.slice(APPLIED_BYPASS_PREFIX.length) })
  return name
}

/** Everything is on by default; the person turns off what they do not want to share. */
export function defaultInclude(): CardInclude {
  return Object.fromEntries(RUNCARD_TOGGLES.map((t) => [t, true])) as CardInclude
}

export const cardIncludeSchema = z
  .object({
    histogram: z.boolean(),
    bottleneck: z.boolean(),
    lag: z.boolean(),
    throttle: z.boolean(),
    resolution: z.boolean(),
    preset: z.boolean(),
    boost: z.boolean(),
    tweaks: z.boolean(),
    gpu: z.boolean(),
    cpu: z.boolean(),
    ram: z.boolean(),
    os: z.boolean(),
    note: z.boolean()
  })
  .strict()

/** The card with every switched-off field blanked. Pure; the same function makes the preview and the file. */
export function applyInclude(card: RunCard, include: CardInclude): RunCard {
  return {
    ...card,
    histogram: include.histogram ? card.histogram : null,
    bottleneck: include.bottleneck ? card.bottleneck : null,
    lag: include.lag ? card.lag : null,
    throttleShare: include.throttle ? card.throttleShare : null,
    settings: {
      resolution: include.resolution ? card.settings.resolution : null,
      preset: include.preset ? card.settings.preset : null,
      boostPreset: include.boost ? card.settings.boostPreset : null,
      tweaks: include.tweaks ? card.settings.tweaks : []
    },
    hardware: {
      gpu: include.gpu ? card.hardware.gpu : null,
      cpu: include.cpu ? card.hardware.cpu : null,
      ramGb: include.ram ? card.hardware.ramGb : null,
      osBuild: include.os ? card.hardware.osBuild : null
    },
    note: include.note ? card.note : null
  }
}

// ---- text that must not carry private things ----------------------------------------------------

const SCRUB_PATTERNS: readonly RegExp[] = [
  /[A-Za-z]:[\\/][^\s"'<>|]*/g, // C:\Users\..., D:/games
  /\\\\[^\s"'<>|]+/g, // \\server\share
  /%[A-Za-z_]+%[\\/][^\s"'<>|]*/g, // %APPDATA%\...
  /\b\d{1,3}(?:\.\d{1,3}){3}\b/g, // IPv4
  /\b(?:[0-9A-Fa-f]{1,4}:){3,7}[0-9A-Fa-f]{1,4}\b/g, // IPv6-looking
  /\b[0-9A-Fa-f]{2}(?:[:-][0-9A-Fa-f]{2}){5}\b/g, // MAC
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, // e-mail
  /\bhttps?:\/\/\S+/gi // links
]

/** True when the text has a path, address, e-mail or link in it (a card read from someone else is refused for that). */
export function looksPrivate(text: string): boolean {
  return SCRUB_PATTERNS.some((re) => text.search(re) >= 0)
}

/** Masks paths, addresses, e-mails and links in text a person typed. Returns the text and whether anything was masked. */
export function scrubText(text: string): { text: string; changed: boolean } {
  let t = Array.from(text, (ch) => (ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127 ? ' ' : ch)).join('')
  for (const re of SCRUB_PATTERNS) t = t.replace(re, '<removed>')
  t = t.replace(/\s+/g, ' ').trim()
  return { text: t, changed: t !== text.replace(/\s+/g, ' ').trim() }
}

// ---- making a card from a session ------------------------------------------------------------------

export interface HardwareInfo {
  gpu: string | null
  cpu: string | null
  ramGb: number | null
  osBuild: string | null
}

export interface CardUserInput {
  resolution: string
  preset: string
  note: string
}

export const cardUserInputSchema = z
  .object({ resolution: z.string().max(80), preset: z.string().max(80), note: z.string().max(280) })
  .strict()

export interface BuildCardInput {
  session: SessionRecord
  /** Library preset name when known; otherwise the profile's own name is used. */
  gameLabel: string | null
  hardware: HardwareInfo
  user: CardUserInput
  boostPreset: string | null
  tweaks: readonly string[]
  /** The run's frame-time histogram (HIST_BINS thousandths) when the summary has one. */
  histogram: readonly number[] | null
  /** Masks private words in typed text (the Doctor's redactor); identity in tests. */
  redact: (text: string) => string
}

function clean(text: string, max: number, redact: (t: string) => string): string | null {
  const s = scrubText(redact(text)).text.slice(0, max).trim()
  return s === '' ? null : s
}

/** The full card for a session (every field filled that has data). Switch-offs are applied after, by applyInclude. */
export function buildCard(input: BuildCardInput): RunCard {
  const { session: s, redact } = input
  const sum = s.summary
  const incidents = s.incidents ?? []
  const lag = { frametime: 0, 'fps-drop': 0, ping: 0 }
  let throttled = 0
  for (const i of incidents) {
    lag[i.kind]++
    if (i.causes[0]?.kind === 'throttle') throttled++
  }
  const v = sum?.bottleneck ?? null
  const tweaks: string[] = []
  for (const t of input.tweaks) {
    const c = clean(t, 80, redact)
    if (c !== null && !tweaks.includes(c)) tweaks.push(c)
    if (tweaks.length >= 12) break
  }
  const localDate = new Date(s.startedAt)
  const date = `${localDate.getFullYear()}-${String(localDate.getMonth() + 1).padStart(2, '0')}-${String(localDate.getDate()).padStart(2, '0')}`
  return {
    game: clean(input.gameLabel ?? s.gameName, 80, redact) ?? UNNAMED_GAME,
    date,
    durationSec: Math.max(0, Math.round(s.durationMs / 1000)),
    frames: sum?.frames ?? 0,
    avgFps: sum?.avgFps ?? null,
    low1Fps: sum?.low1Fps ?? null,
    low01Fps: sum?.low01Fps ?? null,
    histogram: input.histogram ? [...input.histogram] : null,
    bottleneck: v ? { kind: v.kind, confidence: Math.round(v.confidence * 100) / 100, level: v.level } : null,
    throttleShare: incidents.length > 0 ? Math.round((throttled / incidents.length) * 100) / 100 : null,
    lag: sum ? lag : null,
    settings: {
      resolution: clean(input.user.resolution, 80, redact),
      preset: clean(input.user.preset, 80, redact),
      boostPreset: input.boostPreset === null ? null : clean(input.boostPreset, 80, redact),
      tweaks
    },
    hardware: {
      gpu: input.hardware.gpu === null ? null : clean(input.hardware.gpu, 120, redact),
      cpu: input.hardware.cpu === null ? null : clean(input.hardware.cpu, 120, redact),
      ramGb: input.hardware.ramGb,
      osBuild: input.hardware.osBuild === null ? null : clean(input.hardware.osBuild, 80, redact)
    },
    note: clean(input.user.note, 280, redact)
  }
}

/** Bin index of a frame time. */
export function histBin(ms: number): number {
  for (let i = 0; i < HIST_EDGES_MS.length; i++) if (ms < (HIST_EDGES_MS[i] as number)) return i
  return HIST_EDGES_MS.length
}

/** Thousandth shares per bin from raw counts (`counts[i]` frames in bin i). Null when there are none. */
export function sharesFromCounts(counts: readonly number[]): number[] | null {
  const total = counts.reduce((a, b) => a + b, 0)
  if (total <= 0) return null
  const out = counts.map((c) => Math.round((c * HIST_SCALE) / total))
  // Rounding can push one bin to 1001; keep the schema's bound.
  return out.map((n) => Math.min(HIST_SCALE, Math.max(0, n)))
}

// ---- comparing two cards ------------------------------------------------------------------------------

export interface CompareRow {
  label: string
  mine: string
  theirs: string
  /** A plain sentence about the difference, or null when the row is just two values. */
  note: string | null
}

export interface Comparison {
  rows: CompareRow[]
  /** Sentences at the top, most important first. */
  cautions: string[]
  /** True only when the same game, the same hardware class and a run long enough to mean something. */
  fair: boolean
  sameGame: boolean
  hardware: 'same' | 'different' | 'unknown'
  /** Histogram shares for the overlay (null when either card has none). */
  histogram: { mine: number[]; theirs: number[] } | null
  settingDifferences: string[]
}

const NOISE_FRACTION = 0.05
const SHORT_RUN_SEC = 300

function norm(s: string | null): string {
  return (s ?? '').toLowerCase().replace(/\s+/g, ' ').trim()
}

type CardI18n = Pick<I18n, 't' | 'fmt'>

/** A one-decimal number ("60.5", "60,5" in Turkish). */
export function oneDecimal(i: CardI18n, v: number): string {
  return i.fmt.number(v, { minimumFractionDigits: 1, maximumFractionDigits: 1, useGrouping: false })
}

function fps(i: CardI18n, v: number | null): string {
  return v === null ? i.t('runcard.notRecorded') : i.t('runcard.fps', { n: oneDecimal(i, v) })
}

export function minutes(t: Translate, sec: number): string {
  if (sec < 90) return t('runcard.sec', { n: sec })
  return t('runcard.min', { n: Math.round(sec / 60) })
}

function pctDifference(i: CardI18n, mine: number, theirs: number): string {
  if (mine <= 0) return i.t('runcard.cannotCompare')
  const d = (theirs - mine) / mine
  if (Math.abs(d) < NOISE_FRACTION) return i.t('runcard.aboutSame')
  const p = i.fmt.percent(Math.round(Math.abs(d) * 100))
  return d > 0 ? i.t('runcard.higher', { pct: p }) : i.t('runcard.lower', { pct: p })
}

export function verdictText(t: Translate, c: RunCard): string {
  if (!c.bottleneck) return t('runcard.notRecorded')
  const k: BottleneckKind = c.bottleneck.kind
  return t('runcard.verdict', { kind: t(`runcard.limit.${k}`), level: t(`runcard.level.${c.bottleneck.level}`) })
}

export function hardwareText(t: Translate, c: RunCard): string {
  const parts = [c.hardware.gpu, c.hardware.cpu, c.hardware.ramGb === null ? null : t('runcard.ramGb', { n: c.hardware.ramGb }), c.hardware.osBuild].filter((p): p is string => p !== null)
  return parts.length === 0 ? t('runcard.leftOut') : parts.join(' / ')
}

function settingsText(t: Translate, c: RunCard): string {
  const parts = [c.settings.resolution, c.settings.preset, c.settings.boostPreset ? t('runcard.boostSetting', { preset: c.settings.boostPreset }) : null].filter((p): p is string => p !== null)
  return parts.length === 0 ? t('runcard.leftOut') : parts.join(', ')
}

/** The lag events of a card by kind, or "not recorded". */
export function lagText(t: Translate, c: RunCard): string {
  return c.lag ? t('runcard.lagKinds', { frametime: c.lag.frametime, fpsDrop: c.lag['fps-drop'], ping: c.lag.ping }) : t('runcard.notRecorded')
}

/** Compare a friend's card (theirs) with one of your own runs (mine). The wording never calls an unfair comparison a win. */
export function compareCards(i18n: CardI18n, mine: RunCard, theirs: RunCard): Comparison {
  const { t } = i18n
  const cautions: string[] = []
  const sameGame = norm(mine.game) === norm(theirs.game)
  if (!sameGame) cautions.push(t('runcard.caution.games', { mine: gameShown(t, mine.game), theirs: gameShown(t, theirs.game) }))

  let hardware: Comparison['hardware']
  const gpuKnown = mine.hardware.gpu !== null && theirs.hardware.gpu !== null
  const cpuKnown = mine.hardware.cpu !== null && theirs.hardware.cpu !== null
  if (!gpuKnown && !cpuKnown) {
    hardware = 'unknown'
    cautions.push(t('runcard.caution.noHardware'))
  } else if ((gpuKnown && norm(mine.hardware.gpu) !== norm(theirs.hardware.gpu)) || (cpuKnown && norm(mine.hardware.cpu) !== norm(theirs.hardware.cpu))) {
    hardware = 'different'
    cautions.push(t('runcard.caution.hardware'))
  } else {
    hardware = 'same'
  }
  if (hardware === 'same' && (!gpuKnown || !cpuKnown)) {
    hardware = 'unknown'
    cautions.push(t('runcard.caution.partHardware'))
  }

  const shortRun = mine.durationSec < SHORT_RUN_SEC || theirs.durationSec < SHORT_RUN_SEC
  cautions.push(t('runcard.caution.noisy'))
  if (shortRun) cautions.push(t('runcard.caution.short', { limit: minutes(t, SHORT_RUN_SEC), mine: minutes(t, mine.durationSec), theirs: minutes(t, theirs.durationSec) }))

  const fair = sameGame && hardware === 'same' && !shortRun
  const fpsNote = (a: number | null, b: number | null): string | null => (a === null || b === null ? null : fair ? pctDifference(i18n, a, b) : t('runcard.notFair', { diff: pctDifference(i18n, a, b) }))

  const rows: CompareRow[] = [
    { label: t('runcard.row.game'), mine: gameShown(t, mine.game), theirs: gameShown(t, theirs.game), note: sameGame ? null : t('runcard.note.differentGames') },
    { label: t('runcard.row.date'), mine: mine.date, theirs: theirs.date, note: null },
    { label: t('runcard.row.length'), mine: minutes(t, mine.durationSec), theirs: minutes(t, theirs.durationSec), note: shortRun ? t('runcard.note.shortRun') : null },
    { label: t('runcard.row.avgFps'), mine: fps(i18n, mine.avgFps), theirs: fps(i18n, theirs.avgFps), note: fpsNote(mine.avgFps, theirs.avgFps) },
    { label: t('runcard.row.low1'), mine: fps(i18n, mine.low1Fps), theirs: fps(i18n, theirs.low1Fps), note: fpsNote(mine.low1Fps, theirs.low1Fps) },
    { label: t('runcard.row.low01'), mine: fps(i18n, mine.low01Fps), theirs: fps(i18n, theirs.low01Fps), note: fpsNote(mine.low01Fps, theirs.low01Fps) },
    {
      label: t('runcard.row.limit'),
      mine: verdictText(t, mine),
      theirs: verdictText(t, theirs),
      note: mine.bottleneck && theirs.bottleneck ? (mine.bottleneck.kind === theirs.bottleneck.kind ? t('runcard.note.sameLimit') : t('runcard.note.otherLimit')) : null
    },
    { label: t('runcard.row.lag'), mine: lagText(t, mine), theirs: lagText(t, theirs), note: null },
    {
      label: t('runcard.row.throttle'),
      mine: mine.throttleShare === null ? t('runcard.noLagToJudge') : t('runcard.throttleShare', { pct: i18n.fmt.percent(Math.round(mine.throttleShare * 100)) }),
      theirs: theirs.throttleShare === null ? t('runcard.noLagToJudge') : t('runcard.throttleShare', { pct: i18n.fmt.percent(Math.round(theirs.throttleShare * 100)) }),
      note: null
    },
    {
      label: t('runcard.row.hardware'),
      mine: hardwareText(t, mine),
      theirs: hardwareText(t, theirs),
      note: hardware === 'same' ? t('runcard.note.sameClass') : hardware === 'different' ? t('runcard.note.differentHardware') : t('runcard.note.cannotTell')
    },
    { label: t('runcard.row.settings'), mine: settingsText(t, mine), theirs: settingsText(t, theirs), note: null }
  ]

  const settingDifferences: string[] = []
  const diffText = (label: string, a: string | null, b: string | null): void => {
    if (norm(a) !== norm(b)) settingDifferences.push(t('runcard.diff.setting', { label, mine: a ?? t('runcard.diff.nothingEntered'), theirs: b ?? t('runcard.diff.nothingEntered') }))
  }
  diffText(t('runcard.diff.resolution'), mine.settings.resolution, theirs.settings.resolution)
  diffText(t('runcard.diff.preset'), mine.settings.preset, theirs.settings.preset)
  diffText(t('runcard.diff.boost'), mine.settings.boostPreset, theirs.settings.boostPreset)
  const mineT = new Set(mine.settings.tweaks)
  const theirT = new Set(theirs.settings.tweaks)
  const onlyTheirs = [...theirT].filter((x) => !mineT.has(x))
  const onlyMine = [...mineT].filter((x) => !theirT.has(x))
  if (onlyTheirs.length > 0) settingDifferences.push(t('runcard.diff.onlyTheirs', { list: onlyTheirs.map((x) => tweakShown(t, x)).join(', ') }))
  if (onlyMine.length > 0) settingDifferences.push(t('runcard.diff.onlyMine', { list: onlyMine.map((x) => tweakShown(t, x)).join(', ') }))

  return {
    rows,
    cautions,
    fair,
    sameGame,
    hardware,
    histogram: mine.histogram && theirs.histogram ? { mine: mine.histogram, theirs: theirs.histogram } : null,
    settingDifferences
  }
}

// ---- stored (imported) cards ---------------------------------------------------------------------------

export interface StoredCard {
  id: string
  importedAt: string
  /** How it arrived: a pasted code or a file. */
  via: 'code' | 'file'
  envelope: RunCardEnvelope
}

export const storedCardSchema = z
  .object({
    id: z.string().min(1).max(64),
    importedAt: z.iso.datetime(),
    via: z.enum(['code', 'file']),
    envelope: runCardEnvelopeSchema
  })
  .strict()

export const runcardsFileSchema = z
  .object({ version: z.literal(RUNCARDS_FILE_VERSION), cards: z.array(storedCardSchema).max(MAX_STORED_CARDS) })
  .strict()
export type RunCardsFile = z.infer<typeof runcardsFileSchema>

export function createDefaultRunCardsFile(): RunCardsFile {
  return { version: RUNCARDS_FILE_VERSION, cards: [] }
}

/** What "Share this run" shows before anything is written. */
export interface CardPrepared {
  sessionId: string
  /** Every field filled; the page applies the switches with applyInclude. */
  card: RunCard
  /** The user-typed defaults (empty on first use). */
  user: CardUserInput
  /** Why the card is thin, when it is (no frame data, ...). */
  notes: string[]
}

export interface CardMade {
  envelope: RunCardEnvelope
  /** The compact code, or null when it would be over the size limit. */
  code: string | null
  codeProblem: string | null
  fileText: string
}

export interface CardImportResult {
  card: StoredCard
  /** True when the same card (same hash) was already stored and nothing was added. */
  duplicate: boolean
}

// runcard: end
