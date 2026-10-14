/**
 * Reader and query API. Streams day files in 64 KB chunks, so no more than one chunk plus one line
 * is ever held for a file. Lines that are not complete JSON objects of the right shape (a torn last
 * line, a half-written row) are skipped and counted. Kinds this code does not know are kept as they
 * are; nothing here rewrites a file.
 */
import fs from 'node:fs'
import { dayOf, listDays, type DayFile } from './files'
import type { PcbbEvent } from './types'

const CHUNK_BYTES = 64 * 1024

export interface ReadStats {
  /** Lines that were not complete events. */
  skipped: number
}

export interface EventQuery {
  /** Inclusive. */
  from?: Date | string
  /** Exclusive. */
  to?: Date | string
  kinds?: readonly string[]
  /** Exact, case-insensitive. */
  game?: string
  sessionId?: string
  src?: string
  /** Most events returned (default 1000). */
  limit?: number
  /** Newest first (the limit then keeps the NEWEST events). */
  newestFirst?: boolean
}

export interface QueryResult {
  events: PcbbEvent[]
  /** More matched than `limit`. */
  truncated: boolean
  skipped: number
}

function asEvent(raw: unknown): PcbbEvent | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  if (typeof o['v'] !== 'number' || typeof o['id'] !== 'string' || typeof o['t'] !== 'string') return null
  if (typeof o['src'] !== 'string' || typeof o['kind'] !== 'string') return null
  if (Number.isNaN(Date.parse(o['t']))) return null
  if (o['data'] === null || typeof o['data'] !== 'object' || Array.isArray(o['data'])) return null
  return o as unknown as PcbbEvent
}

/** Every complete event of one file, in file order. Reads in chunks. */
export function* iterateFile(file: string, stats: ReadStats = { skipped: 0 }): Generator<PcbbEvent> {
  let fd: number
  try {
    fd = fs.openSync(file, 'r')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
    throw err
  }
  try {
    const chunk = Buffer.alloc(CHUNK_BYTES)
    let rest: Buffer = Buffer.alloc(0)
    const parse = function* (bytes: Buffer): Generator<PcbbEvent> {
      if (bytes.length === 0 || (bytes.length === 1 && bytes[0] === 0x0d)) return
      try {
        const ev = asEvent(JSON.parse(bytes.toString('utf8')))
        if (ev) yield ev
        else stats.skipped++
      } catch {
        stats.skipped++
      }
    }
    for (;;) {
      const n = fs.readSync(fd, chunk, 0, CHUNK_BYTES, null)
      if (n === 0) break
      const data: Buffer = rest.length === 0 ? chunk.subarray(0, n) : Buffer.concat([rest, chunk.subarray(0, n)])
      let start = 0
      for (let i = data.indexOf(0x0a, start); i !== -1; i = data.indexOf(0x0a, start)) {
        yield* parse(data.subarray(start, i))
        start = i + 1
      }
      // Copy: `data` may be a view of the reusable chunk buffer.
      rest = Buffer.from(data.subarray(start))
    }
    // A last line without a newline: kept when it is complete, skipped (torn) when it is not.
    yield* parse(rest)
  } finally {
    fs.closeSync(fd)
  }
}

function toMs(v: Date | string | undefined): number | null {
  if (v === undefined) return null
  const ms = v instanceof Date ? v.getTime() : Date.parse(v)
  if (Number.isNaN(ms)) throw new Error(`PC Black Box query: "${String(v)}" is not a valid date.`)
  return ms
}

function matcher(q: EventQuery): (e: PcbbEvent) => boolean {
  const from = toMs(q.from)
  const to = toMs(q.to)
  const kinds = q.kinds && q.kinds.length > 0 ? new Set(q.kinds) : null
  const game = q.game?.toLowerCase()
  return (e) => {
    const t = Date.parse(e.t)
    if (from !== null && t < from) return false
    if (to !== null && t >= to) return false
    if (kinds && !kinds.has(e.kind)) return false
    if (game !== undefined && (e.game ?? '').toLowerCase() !== game) return false
    if (q.sessionId !== undefined && e.sessionId !== q.sessionId) return false
    if (q.src !== undefined && e.src !== q.src) return false
    return true
  }
}

/** The day files that can hold events of the query's time range (by UTC day), oldest first. */
function daysFor(dir: string, q: EventQuery): DayFile[] {
  const from = toMs(q.from)
  const to = toMs(q.to)
  const first = from === null ? null : dayOf(from)
  const last = to === null ? null : dayOf(to)
  return listDays(dir).filter((d) => (first === null || d.day >= first) && (last === null || d.day <= last))
}

/** Stream matching events oldest first, without keeping them. */
export function* iterateEvents(dir: string, q: EventQuery = {}, stats: ReadStats = { skipped: 0 }): Generator<PcbbEvent> {
  const ok = matcher(q)
  for (const day of daysFor(dir, q)) {
    for (const e of iterateFile(day.file, stats)) if (ok(e)) yield e
  }
}

function byTime(a: PcbbEvent, b: PcbbEvent): number {
  const d = Date.parse(a.t) - Date.parse(b.t)
  return d !== 0 ? d : a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/** Matching events, bounded by `limit`. Memory is bounded by the limit, not by the folder. */
export function queryEvents(dir: string, q: EventQuery = {}): QueryResult {
  const limit = Math.max(1, Math.min(q.limit ?? 1000, 50_000))
  const stats: ReadStats = { skipped: 0 }
  const ok = matcher(q)
  const days = daysFor(dir, q)
  let truncated = false
  if (!q.newestFirst) {
    const out: PcbbEvent[] = []
    for (const day of days) {
      const inDay: PcbbEvent[] = []
      for (const e of iterateFile(day.file, stats)) {
        if (!ok(e)) continue
        inDay.push(e)
        // Keep only the oldest `limit` of this day: memory stays bounded by the limit.
        if (inDay.length > limit * 2) {
          inDay.sort(byTime)
          inDay.length = limit
          truncated = true
        }
      }
      inDay.sort(byTime)
      for (const e of inDay) {
        if (out.length >= limit) {
          truncated = true
          break
        }
        out.push(e)
      }
      if (truncated) break
    }
    return { events: out, truncated, skipped: stats.skipped }
  }
  // Newest first: walk days from the newest; per day keep only the newest `limit` (a ring).
  const out: PcbbEvent[] = []
  for (let i = days.length - 1; i >= 0 && out.length < limit; i--) {
    const ring: PcbbEvent[] = []
    let matched = 0
    for (const e of iterateFile((days[i] as DayFile).file, stats)) {
      if (!ok(e)) continue
      matched++
      ring.push(e)
      if (ring.length > limit * 2) ring.splice(0, ring.length - limit)
    }
    ring.sort(byTime).reverse()
    for (const e of ring) {
      if (out.length >= limit) {
        truncated = true
        break
      }
      out.push(e)
    }
    if (matched > ring.length) truncated = true
  }
  return { events: out, truncated, skipped: stats.skipped }
}

/**
 * The events within `windowMs` before and after `at`, closest first.
 * (What was happening around a stutter, a crash, a driver update.)
 */
export function eventsAround(dir: string, at: Date | string, windowMs: number, opts: Pick<EventQuery, 'kinds' | 'game' | 'sessionId' | 'src' | 'limit'> = {}): PcbbEvent[] {
  const center = toMs(at) as number
  const r = queryEvents(dir, { ...opts, from: new Date(center - windowMs), to: new Date(center + windowMs + 1), limit: opts.limit ?? 200 })
  return [...r.events].sort((a, b) => Math.abs(Date.parse(a.t) - center) - Math.abs(Date.parse(b.t) - center))
}

export interface GameAggregate {
  game: string
  /** Number of each kind seen for this game. */
  counts: Record<string, number>
  sessions: number
  /** Sum of game.stop durations. */
  playMs: number
  first: string
  last: string
}

/** Per-game totals, streamed (nothing is held but the totals). Events without a game are skipped. */
export function aggregateByGame(dir: string, q: Omit<EventQuery, 'limit' | 'newestFirst'> = {}): GameAggregate[] {
  const by = new Map<string, GameAggregate>()
  for (const e of iterateEvents(dir, q)) {
    if (!e.game) continue
    let a = by.get(e.game)
    if (!a) {
      a = { game: e.game, counts: {}, sessions: 0, playMs: 0, first: e.t, last: e.t }
      by.set(e.game, a)
    }
    a.counts[e.kind] = (a.counts[e.kind] ?? 0) + 1
    if (e.t < a.first) a.first = e.t
    if (e.t > a.last) a.last = e.t
    if (e.kind === 'game.stop') {
      a.sessions++
      const ms = e.data['durationMs']
      if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) a.playMs += ms
    }
  }
  return [...by.values()].sort((x, y) => (x.last < y.last ? 1 : -1))
}

export interface StoreStats {
  files: number
  bytes: number
  oldestDay: string | null
  newestDay: string | null
}

export function storeStats(dir: string): StoreStats {
  const days = listDays(dir)
  return {
    files: days.length,
    bytes: days.reduce((n, d) => n + d.bytes, 0),
    oldestDay: days[0]?.day ?? null,
    newestDay: days[days.length - 1]?.day ?? null
  }
}
