/**
 * "Extras": the startup manager, per-game display refresh rate and the notification centre.
 * The shapes the main process and the pages share, plus the data-file schemas. No runtime code
 * beyond schemas and constants, so the renderer bundle stays free of Node modules.
 *
 * Each data file here has its OWN version (like sessions.json); none of them touches data.json.
 */
import { z } from 'zod'
import { i18nFor, type Translate } from './i18n'

/** True when the text holds a control character (below U+0020). */
export function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) < 32) return true
  return false
}

// ---- startup manager ------------------------------------------------------------------

export const STARTUP_SOURCES = ['hkcu-run', 'hklm-run', 'hklm-run32', 'user-folder', 'common-folder'] as const
export type StartupSource = (typeof STARTUP_SOURCES)[number]

/** Where a start-up entry lives, in words ("Your Startup folder"). */
export function startupSourceLabel(source: StartupSource, t: Translate): string {
  return t(`assist.startup.source.${source}`)
}

/**
 * English labels, built from the English catalog, for the Tools page until it passes its translator
 * to startupSourceLabel (src/renderer/src/pages/ToolsStartup.tsx belongs to the "tools" area).
 */
export const STARTUP_SOURCE_LABELS: Record<StartupSource, string> = Object.fromEntries(STARTUP_SOURCES.map((s) => [s, startupSourceLabel(s, i18nFor('en').t)])) as Record<StartupSource, string>


export type StartupImpact = 'high' | 'medium' | 'low' | 'unknown'

export interface StartupEntry {
  /** `${source}:${name}`; the id the page sends back. */
  id: string
  source: StartupSource
  name: string
  /** The command line (registry) or the shortcut / file name (folder). */
  command: string
  /** The program file the command starts, when it could be worked out. */
  path: string | null
  /** Company name from the file's version info; null when there is none or the file could not be read. */
  publisher: string | null
  enabled: boolean
  /** Only HKCU and the user's own Startup folder can be changed without administrator rights. */
  canChange: boolean
  readOnlyReason: string | null
  impact: StartupImpact
  /** A plain sentence; says "rough guide, not measured" for known apps and that nothing is known otherwise. */
  impactNote: string
  /** This is Game Control Center's own entry. */
  isSelf: boolean
}

export interface StartupChange {
  id: string
  /** ISO time of the change. */
  at: string
  entryId: string
  name: string
  source: StartupSource
  /** The StartupApproved bytes before the change as hex; null = the value did not exist (Windows treats that as enabled). */
  previousHex: string | null
  /** The bytes that were written, as hex. */
  nextHex: string
  /** True when the change was already undone. */
  undone: boolean
}

export interface StartupList {
  entries: StartupEntry[]
  /** Newest first. */
  changes: StartupChange[]
  /** Reading some source failed: the rest is still shown. */
  problems: string[]
  safeMode: boolean
}

export const STARTUP_FILE = 'startup.json'
export const STARTUP_FILE_VERSION = 1
export const MAX_STARTUP_CHANGES = 100

const hexSchema = z.string().regex(/^(?:[0-9a-f]{2})+$/, 'hex bytes').max(128)
export const startupChangeSchema = z
  .object({
    id: z.string().min(1).max(64),
    at: z.iso.datetime(),
    entryId: z.string().min(1).max(600),
    name: z.string().min(1).max(520),
    source: z.enum(STARTUP_SOURCES),
    previousHex: hexSchema.nullable(),
    nextHex: hexSchema,
    undone: z.boolean()
  })
  .strict()

export const startupFileSchema = z
  .object({
    version: z.literal(STARTUP_FILE_VERSION),
    changes: z.array(startupChangeSchema).max(MAX_STARTUP_CHANGES)
  })
  .strict()
export type StartupFile = z.infer<typeof startupFileSchema>

// ---- display refresh rate ----------------------------------------------------------------

export interface DisplayModeInfo {
  width: number
  height: number
  bitsPerPixel: number
  refreshHz: number
}

export interface DisplayActiveChange {
  gameId: string
  gameName: string
  /** The mode before the change, kept so it can be put back (also after a crash). */
  previous: DisplayModeInfo
  appliedHz: number
}

export interface DisplayState {
  /** The primary display's current mode. */
  current: DisplayModeInfo
  /** Refresh rates (Hz) the display offers at the CURRENT resolution and colour depth. */
  supportedHz: number[]
  /** The wanted refresh rate per game id; a game without an entry keeps the display as it is. */
  perGame: Record<string, number>
  /** A game's refresh rate is applied right now. */
  active: DisplayActiveChange | null
  /** Why there is no usable answer (the modes could not be read), or null. */
  problem: string | null
  safeMode: boolean
}

export const DISPLAY_FILE = 'display.json'
export const DISPLAY_FILE_VERSION = 1
export const MAX_DISPLAY_GAMES = 200

const modeSchema = z
  .object({
    width: z.number().int().min(1).max(100000),
    height: z.number().int().min(1).max(100000),
    bitsPerPixel: z.number().int().min(1).max(64),
    refreshHz: z.number().int().min(1).max(2000)
  })
  .strict()

export const displayFileSchema = z
  .object({
    version: z.literal(DISPLAY_FILE_VERSION),
    perGame: z.record(z.string().min(1).max(64), z.number().int().min(24).max(1000)),
    active: z
      .object({
        gameId: z.string().min(1).max(64),
        gameName: z.string().min(1).max(120),
        previous: modeSchema,
        appliedHz: z.number().int().min(1).max(2000)
      })
      .strict()
      .nullable()
  })
  .strict()
export type DisplayFile = z.infer<typeof displayFileSchema>

// ---- notification centre ----------------------------------------------------------------

export const NOTICE_KINDS = ['problem', 'restore', 'helper', 'cleaner', 'boost', 'info'] as const
export type NoticeKind = (typeof NOTICE_KINDS)[number]
export const MAX_NOTICES = 50

export const noticeSchema = z
  .object({
    id: z.string().min(1).max(64),
    at: z.iso.datetime(),
    kind: z.enum(NOTICE_KINDS),
    title: z.string().min(1).max(200),
    body: z.string().max(600),
    read: z.boolean()
  })
  .strict()
export type Notice = z.infer<typeof noticeSchema>

export const NOTIFICATIONS_FILE = 'notifications.json'
export const NOTIFICATIONS_FILE_VERSION = 1

export const notificationsFileSchema = z
  .object({
    version: z.literal(NOTIFICATIONS_FILE_VERSION),
    /** Oldest first; the newest MAX_NOTICES are kept. */
    items: z.array(noticeSchema).max(MAX_NOTICES)
  })
  .strict()
export type NotificationsFile = z.infer<typeof notificationsFileSchema>

export interface NotificationsSnapshot {
  /** Newest first. */
  items: Notice[]
  unread: number
  loadError: string | null
}
