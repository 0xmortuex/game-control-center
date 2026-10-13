/**
 * The live quality monitor. It measures only while someone asked for it:
 * the Network page is open ("page" demand) or the user turned on "monitor
 * while a game runs" and a game is running ("game" demand). With neither,
 * there is no timer at all.
 *
 * Memory is bounded: at most `maxTargets` targets with `maxSamples` samples
 * each, and a target that is still waiting for its last probe is skipped.
 */
import { EventEmitter } from 'node:events'
import { NETQ_MAX_TARGETS, NETQ_WINDOW, type NetqTargetData } from '../../shared/netq'
import type { PingSample } from '../../shared/types'
import type { Scheduler } from '../processes/watcher'
import { qualityStats, verdictFor } from './stats'

export interface MonitorTarget {
  id: string
  label: string
  host: string
  method: 'tcp' | 'icmp'
  port: number | null
  source: 'default' | 'custom' | 'game'
  gameName: string | null
}

export const PAGE_INTERVAL_MS = 1000
/** While gaming the monitor takes a sample every 2 s so it costs less than the game notices. */
export const GAME_INTERVAL_MS = 2000

export interface QualityMonitorDeps {
  probe: (target: MonitorTarget) => Promise<number | null>
  scheduler: Scheduler
  now?: () => number
  maxSamples?: number
  maxTargets?: number
}

export class QualityMonitor extends EventEmitter<{ update: [] }> {
  private targets: MonitorTarget[] = []
  private buffers = new Map<string, PingSample[]>()
  private errors = new Map<string, string>()
  private inFlight = new Set<string>()
  private page = false
  private game = false
  private handle: unknown = null
  private handleMs = 0

  constructor(private readonly deps: QualityMonitorDeps) {
    super()
  }

  get maxSamples(): number {
    return this.deps.maxSamples ?? NETQ_WINDOW
  }

  setTargets(targets: readonly MonitorTarget[]): void {
    const max = this.deps.maxTargets ?? NETQ_MAX_TARGETS + 16
    if (targets.length > max) throw new Error(`The quality monitor holds at most ${max} targets, got ${targets.length}.`)
    this.targets = [...targets]
    const keep = new Set(targets.map((t) => t.id))
    for (const id of [...this.buffers.keys()]) if (!keep.has(id)) this.buffers.delete(id)
    for (const id of [...this.errors.keys()]) if (!keep.has(id)) this.errors.delete(id)
  }

  /** Forget the samples of a target whose host or port changed under the same id. */
  resetTarget(id: string): void {
    this.buffers.delete(id)
    this.errors.delete(id)
  }

  setDemand(demand: { page: boolean; game: boolean }): void {
    this.page = demand.page
    this.game = demand.game
    const want = this.page || this.game
    const ms = this.page ? PAGE_INTERVAL_MS : GAME_INTERVAL_MS
    if (this.handle !== null && (!want || ms !== this.handleMs)) this.stopTimer()
    if (want && this.handle === null) {
      this.handle = this.deps.scheduler.setInterval(() => void this.tick(), ms)
      this.handleMs = ms
      void this.tick()
    }
  }

  isRunning(): boolean {
    return this.handle !== null
  }

  reason(): 'page' | 'game' | null {
    if (this.handle === null) return null
    return this.page ? 'page' : 'game'
  }

  intervalMs(): number {
    return this.handle === null ? 0 : this.handleMs
  }

  /** Stop every timer. Safe to call twice. */
  dispose(): void {
    this.page = false
    this.game = false
    this.stopTimer()
  }

  private stopTimer(): void {
    if (this.handle !== null) this.deps.scheduler.clearInterval(this.handle)
    this.handle = null
    this.handleMs = 0
  }

  data(): NetqTargetData[] {
    return this.targets.map((t) => {
      const samples = this.buffers.get(t.id) ?? []
      const stats = qualityStats(samples)
      return {
        id: t.id,
        label: t.label,
        host: t.host,
        method: t.method,
        port: t.port,
        source: t.source,
        gameName: t.gameName,
        samples: [...samples],
        stats,
        verdict: verdictFor(stats),
        error: this.errors.get(t.id) ?? null
      }
    })
  }

  /** One round of probes (public for tests). */
  async tick(): Promise<void> {
    const now = (this.deps.now ?? Date.now)()
    await Promise.all(
      this.targets
        .filter((t) => !this.inFlight.has(t.id))
        .map(async (t) => {
          this.inFlight.add(t.id)
          try {
            const ms = await this.deps.probe(t)
            if (!this.targets.some((x) => x.id === t.id && x.host === t.host && x.port === t.port && x.method === t.method)) return // removed or changed while waiting
            const next = [...(this.buffers.get(t.id) ?? []), { at: now, ms }]
            this.buffers.set(t.id, next.length > this.maxSamples ? next.slice(next.length - this.maxSamples) : next)
            this.errors.delete(t.id)
          } catch (err) {
            this.errors.set(t.id, err instanceof Error ? err.message : String(err))
          } finally {
            this.inFlight.delete(t.id)
          }
        })
    )
    this.emit('update')
  }
}
