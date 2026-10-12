/**
 * Live ping to the configured targets, once per second, only while someone
 * is looking (the Network page, the dashboard or the overlay subscribe).
 */
import { EventEmitter } from 'node:events'
import type { PingTarget } from '../../shared/schemas'
import type { NetworkTargetData, PingSample } from '../../shared/types'
import type { Scheduler } from '../processes/watcher'
import { computeStats, pushSample } from './ping'

export interface PingMonitorDeps {
  ping: (host: string) => Promise<number | null>
  scheduler: Scheduler
  intervalMs?: number
  maxSamples?: number
  now?: () => number
}

export class PingMonitor extends EventEmitter<{ samples: [NetworkTargetData[]]; error: [Error] }> {
  private targets: PingTarget[] = []
  private buffers = new Map<string, PingSample[]>()
  private inFlight = new Set<string>()
  private subscribers = 0
  private handle: unknown = null

  constructor(private readonly deps: PingMonitorDeps) {
    super()
  }

  setTargets(targets: readonly PingTarget[]): void {
    this.targets = [...targets]
    const keep = new Set(targets.map((t) => t.id))
    for (const id of [...this.buffers.keys()]) if (!keep.has(id)) this.buffers.delete(id)
  }

  subscribe(): void {
    this.subscribers++
    if (this.handle === null) {
      this.handle = this.deps.scheduler.setInterval(() => void this.tick(), this.deps.intervalMs ?? 1000)
      void this.tick()
    }
  }

  unsubscribe(): void {
    this.subscribers = Math.max(0, this.subscribers - 1)
    if (this.subscribers === 0 && this.handle !== null) {
      this.deps.scheduler.clearInterval(this.handle)
      this.handle = null
    }
  }

  isRunning(): boolean {
    return this.handle !== null
  }

  data(): NetworkTargetData[] {
    return this.targets.map((t) => {
      const samples = this.buffers.get(t.id) ?? []
      return { id: t.id, label: t.label, host: t.host, samples, stats: computeStats(samples) }
    })
  }

  /** One round of pings (public for tests). Targets still waiting from the last round are skipped. */
  async tick(): Promise<void> {
    const now = (this.deps.now ?? Date.now)()
    await Promise.all(
      this.targets
        .filter((t) => !this.inFlight.has(t.id))
        .map(async (t) => {
          this.inFlight.add(t.id)
          try {
            const ms = await this.deps.ping(t.host)
            this.buffers.set(t.id, pushSample(this.buffers.get(t.id) ?? [], { at: now, ms }, this.deps.maxSamples ?? 120))
          } catch (err) {
            this.emit('error', err instanceof Error ? err : new Error(String(err)))
          } finally {
            this.inFlight.delete(t.id)
          }
        })
    )
    this.emit('samples', this.data())
  }
}
