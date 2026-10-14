/**
 * Polls the process list and reports when a watched exe starts (its first
 * process appears) or exits (its last process is gone). The lister and the
 * timer are injected so tests drive it with fakes.
 */
import type { ProcessInfo } from './list'

export interface WatchEvent {
  type: 'started' | 'exited'
  /** Watched exe name as configured. */
  exe: string
  /** PIDs of that exe (in the new snapshot for "started", the old one for "exited"). */
  pids: number[]
}

/** Watched exe name -> its PIDs in a snapshot. */
export function matchWatched(processes: readonly ProcessInfo[], watched: ReadonlyMap<string, string>): Map<string, number[]> {
  const out = new Map<string, number[]>()
  for (const p of processes) {
    const name = watched.get(p.name.toLowerCase())
    if (!name) continue
    const list = out.get(name)
    if (list) list.push(p.pid)
    else out.set(name, [p.pid])
  }
  return out
}

/** Start/exit events between two snapshots (prev = null means "first look": everything running counts as started). */
export function diffWatched(
  prev: readonly ProcessInfo[] | null,
  next: readonly ProcessInfo[],
  watched: ReadonlyMap<string, string>
): WatchEvent[] {
  const before = prev ? matchWatched(prev, watched) : new Map<string, number[]>()
  const after = matchWatched(next, watched)
  const events: WatchEvent[] = []
  for (const [exe, pids] of before) {
    if (!after.has(exe)) events.push({ type: 'exited', exe, pids })
  }
  for (const [exe, pids] of after) {
    if (!before.has(exe)) events.push({ type: 'started', exe, pids })
  }
  return events
}

export interface Scheduler {
  setInterval(fn: () => void, ms: number): unknown
  clearInterval(handle: unknown): void
}

export const realScheduler: Scheduler = {
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (h) => clearInterval(h as NodeJS.Timeout)
}

export interface WatcherOptions {
  list: () => Promise<ProcessInfo[]>
  intervalMs: number
  scheduler: Scheduler
  onEvent: (event: WatchEvent) => void
  onSnapshot?: (processes: ProcessInfo[]) => void
  /** Called once per outage, after FAILURES_BEFORE_REPORT polls in a row failed (each already retried once). */
  onError: (error: Error) => void
  /** Wait before the one immediate retry of a failed poll (default 500 ms). Tests inject a fake. */
  retryDelayMs?: number
  delay?: (ms: number) => Promise<void>
}

/** A busy PC or a virus scan makes tasklist fail now and then; that is not worth telling the user. */
export const FAILURES_BEFORE_REPORT = 3

export class ProcessWatcher {
  private watched = new Map<string, string>() // lower-case -> configured name
  private prev: ProcessInfo[] | null = null
  private handle: unknown = null
  private busy = false
  private failures = 0
  private reported = false

  constructor(private readonly opts: WatcherOptions) {}

  /** Replace the watched names. Names already running are not re-announced. */
  setWatched(exeNames: readonly string[]): void {
    const next = new Map(exeNames.map((n) => [n.toLowerCase(), n]))
    if (this.prev) {
      // Newly added names that are already running count as started now.
      const added = new Map([...next].filter(([k]) => !this.watched.has(k)))
      for (const ev of diffWatched(null, this.prev, added)) this.opts.onEvent(ev)
    }
    this.watched = next
  }

  /** Watched exe names running in the latest snapshot, with their PIDs. */
  running(): Map<string, number[]> {
    return this.prev ? matchWatched(this.prev, this.watched) : new Map()
  }

  latest(): ProcessInfo[] | null {
    return this.prev
  }

  start(): void {
    if (this.handle !== null) return
    this.handle = this.opts.scheduler.setInterval(() => void this.tick(), this.opts.intervalMs)
    void this.tick()
  }

  stop(): void {
    if (this.handle === null) return
    this.opts.scheduler.clearInterval(this.handle)
    this.handle = null
  }

  /** One poll. Public so tests can step it. Overlapping polls are skipped. */
  async tick(): Promise<void> {
    if (this.busy) return
    this.busy = true
    try {
      let next: ProcessInfo[]
      try {
        next = await this.opts.list()
      } catch {
        // One quick retry; a transient failure then never shows.
        await (this.opts.delay ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms))))(this.opts.retryDelayMs ?? 500)
        next = await this.opts.list()
      }
      this.failures = 0
      this.reported = false
      const events = diffWatched(this.prev, next, this.watched)
      this.prev = next
      this.opts.onSnapshot?.(next)
      for (const ev of events) this.opts.onEvent(ev)
    } catch (err) {
      // Keep the previous list for this tick; report only a lasting outage, once.
      this.failures++
      if (this.failures >= FAILURES_BEFORE_REPORT && !this.reported) {
        this.reported = true
        const cause = err instanceof Error ? err.message : String(err)
        this.opts.onError(new Error(`could not read the process list ${this.failures} times in a row: ${cause}`))
      }
    } finally {
      this.busy = false
    }
  }
}
