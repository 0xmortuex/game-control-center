/**
 * Per-logical-processor CPU load and total disk activity for the Bottleneck coach, from ONE extra
 * long-lived typeperf (own process, started and stopped with the other overlay counters):
 *
 *   \Processor Information(*)\% Processor Utility   (one column per logical processor; the busiest
 *        one is what tells "one thread is maxed" from "the whole CPU is busy")
 *   \PhysicalDisk(_Total)\% Disk Time               (disk busy; can exceed 100, shown capped)
 *
 * If the disk counter cannot be resolved the stream runs without it and says so; nothing is
 * guessed. The first CPU column of the group totals ("0,_Total") and "_Total" are not cores.
 */
import { CounterStream, RESTART_BACKOFF_MS, STALE_MS, type Reading, type SamplerDeps } from './counters'

// bottleneck: begin

export const CORE_UTILITY_EN = '\\Processor Information(*)\\% Processor Utility'
export const DISK_TIME_EN = '\\PhysicalDisk(_Total)\\% Disk Time'

const CORE_INSTANCE = /\((\d+),(\d+)\)\\[^\\]*$/

/** Busiest logical processor (capped at 100) from the header paths and one row of values. Null when no core column is present. */
export function maxCoreFromColumns(paths: readonly string[], values: readonly (number | null)[], diskColumn: boolean): { maxCore: number | null; cores: number; disk: number | null } {
  const last = paths.length - 1
  let max: number | null = null
  let cores = 0
  for (let i = 0; i < paths.length; i++) {
    if (diskColumn && i === last) continue
    if (!CORE_INSTANCE.test(paths[i] as string)) continue
    cores++
    const v = values[i]
    if (v === null || v === undefined) continue
    max = Math.max(max ?? 0, Math.min(100, Math.max(0, v)))
  }
  const dv = diskColumn ? values[last] : null
  const disk = dv === null || dv === undefined ? null : Math.min(100, Math.max(0, dv))
  return { maxCore: max === null ? null : Math.round(max), cores, disk: disk === null ? null : Math.round(disk) }
}

export class CoreLoadSampler {
  private stream: CounterStream | null = null
  private maxCore: Reading | null = null
  private disk: Reading | null = null
  private problem: string | null = null
  private startedAt = -Infinity
  private unresolvable = false
  private diskIncluded = false
  /** Why the disk column is missing, when it is. */
  diskWhy: string | null = null
  coreCount = 0

  constructor(private readonly deps: SamplerDeps) {}

  get failure(): string | null {
    return this.problem
  }

  /** Call once per tick: starts typeperf, and again (at most every 10 s) if it ended. */
  start(): void {
    if (this.unresolvable || this.stream?.running) return
    const now = this.deps.now()
    if (now - this.startedAt < RESTART_BACKOFF_MS) return
    this.startedAt = now
    this.problem = null
    const paths: string[] = []
    try {
      paths.push(this.deps.localPath(CORE_UTILITY_EN))
    } catch (err) {
      this.unresolvable = true
      this.problem = `the per-core CPU counter could not be resolved for this Windows language: ${(err as Error).message}`
      return
    }
    this.diskIncluded = false
    this.diskWhy = null
    try {
      paths.push(this.deps.localPath(DISK_TIME_EN))
      this.diskIncluded = true
    } catch (err) {
      this.diskWhy = `the disk counter could not be resolved for this Windows language: ${(err as Error).message}`
    }
    this.stream = new CounterStream(
      {
        onValues: (values, headerPaths) => {
          const r = maxCoreFromColumns(headerPaths, values, this.diskIncluded)
          const at = this.deps.now()
          this.coreCount = r.cores
          if (r.maxCore !== null) this.maxCore = { at, value: r.maxCore }
          if (r.disk !== null) this.disk = { at, value: r.disk }
        },
        onProblem: (m) => {
          this.problem = m
        }
      },
      this.deps.spawnFn,
      this.deps.exe
    )
    this.stream.start(paths)
  }

  stop(): void {
    this.stream?.stop()
    this.stream = null
    this.maxCore = null
    this.disk = null
  }

  readMaxCore(): number | null {
    if (!this.maxCore || this.deps.now() - this.maxCore.at > STALE_MS) return null
    return this.maxCore.value
  }

  readDisk(): number | null {
    if (!this.disk || this.deps.now() - this.disk.at > STALE_MS) return null
    return this.disk.value
  }
}

// bottleneck: end
