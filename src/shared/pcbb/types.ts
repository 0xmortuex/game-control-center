/**
 * PC Black Box: the event shape every writer and reader agrees on. No Node and no Electron imports
 * here, so the renderer (and Vex) can import the types.
 */

/** The version written into every line. A reader keeps lines of a newer version (it cannot know what changed). */
export const PCBB_VERSION = 1

/** Who wrote a line. Closed list; a reader keeps a value it does not know. */
export const SOURCES = ['gcc', 'vex'] as const
export type PcbbSource = (typeof SOURCES)[number]

/**
 * The closed vocabulary (version 1). New kinds are added here and in registry.ts; an old reader keeps
 * a kind it does not know and never rewrites it.
 */
export const EVENT_KINDS = [
  'game.start',
  'game.stop',
  'boost.apply',
  'boost.restore',
  'net.verdict',
  'perf.hitch',
  'perf.throttle',
  'perf.tabcost',
  'system.update',
  'download.finish',
  'tab.sleep',
  'health.change',
  'note'
] as const
export type PcbbKind = (typeof EVENT_KINDS)[number]

export function isKnownKind(kind: string): kind is PcbbKind {
  return (EVENT_KINDS as readonly string[]).includes(kind)
}

/**
 * A pointer into the store that OWNS the facts: a Black Box line carries the id, never a copy of the
 * owner's payload. `file` is a file name only (sessions.json, journal.json, notifications.json).
 */
export interface PcbbRef {
  file: string
  id: string
}

/** One line of an events-YYYY-MM-DD.ndjson file. */
export interface PcbbEvent {
  v: number
  /** ULID-like: sorts by time, unique across processes. */
  id: string
  /** ISO 8601, UTC, with milliseconds. */
  t: string
  src: string
  /** One of EVENT_KINDS, or a kind a newer writer added. */
  kind: string
  /** Game display name (a name, never a path). */
  game?: string
  /** The owner's session id (sessions.json) when the event happened inside a play session. */
  sessionId?: string
  data: Record<string, unknown>
  ref?: PcbbRef
}

/** What a caller hands to the writer. Everything not listed in the kind's schema is dropped. */
export interface PcbbEventInput {
  kind: PcbbKind
  game?: string
  sessionId?: string
  data?: Record<string, unknown>
  ref?: PcbbRef
  /** Default: now. */
  t?: Date | string
}

export type AppendResult = { ok: true; id: string } | { ok: false; reason: string }

/** The most one line may hold. Below the size at which concurrent appends are expected to stay whole. */
export const MAX_LINE_BYTES = 4096

export const EVENTS_FILE_PATTERN = /^events-(\d{4})-(\d{2})-(\d{2})\.ndjson$/
