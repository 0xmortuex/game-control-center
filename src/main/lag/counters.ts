/**
 * The lag detective's readings from Windows performance counters, through the same long-lived
 * typeperf.exe helper the overlay uses (overlay/counters.ts, native/pdh.ts): no PowerShell start
 * per tick, no new native code.
 *
 *  - one stream for the machine: CPU (total and per core), disk busy time and queue, network bytes
 *    and link speed, free memory, commit charge, Windows' performance limit;
 *  - one stream for programs (CPU and disk bytes per process), read every 2 s and restarted every
 *    20 s so programs that started later get a column;
 *  - GPU load from the existing GpuEngineSampler.
 *
 * Only process NAMES come out of here (the counter instance name, "chrome#3" -> "chrome").
 * A counter Windows does not have is left out and the reading is null: nothing is invented.
 */
import { CounterStream, GpuEngineSampler, STALE_MS, type SamplerDeps, type SpawnFn } from '../overlay/counters'
import { t } from '../i18n'
import type { ProcLoad } from '../../shared/lag-engine'

// ---- the counters ----------------------------------------------------------------------------

export type SystemKey = 'cpu' | 'perfLimit' | 'diskBusy' | 'diskQueue' | 'netBytes' | 'netBandwidth' | 'memAvail' | 'memCommit'
export type ProcessKey = 'procCpu' | 'procIo'

export interface CounterSpec<K extends string> {
  key: K
  en: string
}

export const SYSTEM_COUNTERS: readonly CounterSpec<SystemKey>[] = [
  { key: 'cpu', en: '\\Processor Information(*)\\% Processor Utility' },
  { key: 'perfLimit', en: '\\Processor Information(_Total)\\% Performance Limit' },
  { key: 'diskBusy', en: '\\PhysicalDisk(_Total)\\% Disk Time' },
  { key: 'diskQueue', en: '\\PhysicalDisk(_Total)\\Current Disk Queue Length' },
  { key: 'netBytes', en: '\\Network Interface(*)\\Bytes Total/sec' },
  { key: 'netBandwidth', en: '\\Network Interface(*)\\Current Bandwidth' },
  { key: 'memAvail', en: '\\Memory\\Available MBytes' },
  { key: 'memCommit', en: '\\Memory\\% Committed Bytes In Use' }
]

export const PROCESS_COUNTERS: readonly CounterSpec<ProcessKey>[] = [
  { key: 'procCpu', en: '\\Process(*)\\% Processor Time' },
  { key: 'procIo', en: '\\Process(*)\\IO Data Bytes/sec' }
]

/** The process stream is read this often (seconds); the system stream is read every second. */
export const PROCESS_INTERVAL_SEC = 2
/**
 * The program stream (and the GPU one) is restarted this often so programs that started later get a
 * column. Each restart costs typeperf a few hundred ms of CPU to expand the wildcard, so it is not done
 * more often than this.
 */
export const PROCESS_REFRESH_MS = 30_000
export const GPU_REFRESH_MS = 30_000

// ---- header parsing --------------------------------------------------------------------------

export interface CounterPathParts {
  object: string
  instance: string | null
  counter: string
}

/** `\\HOST\Object(instance)\Counter` or `\Object\Counter` -> its parts; null when it does not look like a counter path. */
export function parseCounterPath(p: string): CounterPathParts | null {
  const m = /^\\\\[^\\]+(\\.+)$|^(\\.+)$/.exec(p)
  const rest = m ? (m[1] ?? m[2]) : null
  if (!rest) return null
  const parts = /^\\([^\\(]+)(?:\(([^)]*)\))?\\(.+)$/.exec(rest)
  if (!parts) return null
  return { object: (parts[1] as string).trim(), instance: parts[2] ?? null, counter: (parts[3] as string).trim() }
}

export interface Column<K extends string> {
  key: K
  instance: string | null
}

/**
 * Which requested counter each typeperf column is. Matching uses the local-language object and
 * counter names (what `localPath` returned for the English path), so it works on any Windows.
 */
export function classifyColumns<K extends string>(header: readonly string[], local: ReadonlyMap<K, string>): (Column<K> | null)[] {
  const wanted: { key: K; object: string; counter: string }[] = []
  for (const [key, path] of local) {
    const p = parseCounterPath(path)
    if (p) wanted.push({ key, object: p.object.toLowerCase(), counter: p.counter.toLowerCase() })
  }
  return header.map((h) => {
    const p = parseCounterPath(h)
    if (!p) return null
    const hit = wanted.find((w) => w.object === p.object.toLowerCase() && w.counter === p.counter.toLowerCase())
    return hit ? { key: hit.key, instance: p.instance } : null
  })
}

// ---- folding one row -------------------------------------------------------------------------

export interface SystemReading {
  cpu: number | null
  cpuMaxCore: number | null
  perfLimit: number | null
  diskBusy: number | null
  diskQueue: number | null
  netBytes: number | null
  netSat: number | null
  memAvailMb: number | null
  memCommitPct: number | null
}

const CORE_INSTANCE = /^\d+,\d+$/

export function foldSystemRow(values: readonly (number | null)[], columns: readonly (Column<SystemKey> | null)[]): SystemReading {
  const out: SystemReading = { cpu: null, cpuMaxCore: null, perfLimit: null, diskBusy: null, diskQueue: null, netBytes: null, netSat: null, memAvailMb: null, memCommitPct: null }
  const cores: number[] = []
  let cpuTotal: number | null = null
  const bytes = new Map<string, number>()
  const bandwidth = new Map<string, number>()
  columns.forEach((col, i) => {
    const v = values[i]
    if (!col || v === null || v === undefined || !Number.isFinite(v)) return
    switch (col.key) {
      case 'cpu':
        if (col.instance === '_Total') cpuTotal = v
        else if (col.instance !== null && CORE_INSTANCE.test(col.instance)) cores.push(v)
        break
      case 'perfLimit':
        out.perfLimit = Math.max(0, v)
        break
      case 'diskBusy':
        out.diskBusy = Math.min(100, Math.max(0, v))
        break
      case 'diskQueue':
        out.diskQueue = Math.max(0, v)
        break
      case 'netBytes':
        if (col.instance !== null) bytes.set(col.instance, Math.max(0, v))
        break
      case 'netBandwidth':
        if (col.instance !== null) bandwidth.set(col.instance, v)
        break
      case 'memAvail':
        out.memAvailMb = Math.max(0, v)
        break
      case 'memCommit':
        out.memCommitPct = Math.max(0, v)
        break
    }
  })
  const total = cpuTotal ?? (cores.length > 0 ? cores.reduce((a, b) => a + b, 0) / cores.length : null)
  if (total !== null) out.cpu = Math.min(100, Math.max(0, total))
  if (cores.length > 0) out.cpuMaxCore = Math.min(100, Math.max(0, Math.max(...cores)))
  // The busiest adapter, not the sum: a virtual adapter on top of the physical one counts the same bytes twice.
  let top = 0
  let sat = 0
  for (const [inst, b] of bytes) {
    top = Math.max(top, b)
    const bw = bandwidth.get(inst)
    if (bw !== undefined && bw > 0) sat = Math.max(sat, Math.min(100, (b * 8 * 100) / bw))
  }
  if (bytes.size > 0) {
    out.netBytes = top
    out.netSat = bandwidth.size > 0 ? sat : null
  }
  return out
}

/** "chrome#3" -> "chrome". */
export function processBaseName(instance: string): string {
  return instance.replace(/#\d+$/, '')
}

const SKIP_INSTANCES = new Set(['_total', 'idle'])
export const PROCESS_TOP_CPU = 8
export const PROCESS_TOP_IO = 6

/**
 * Per-program load from one process row. CPU is turned into percent of the whole machine (the
 * counter is percent of one core). Programs in `exclude` (the game, this app, the readers) are
 * left out. The busiest by CPU and by disk bytes are kept; everything else is dropped.
 */
export function foldProcessRow(values: readonly (number | null)[], columns: readonly (Column<ProcessKey> | null)[], cores: number, exclude: (lowerName: string) => boolean): ProcLoad[] {
  const per = new Map<string, { cpu: number; io: number }>()
  columns.forEach((col, i) => {
    const v = values[i]
    if (!col || col.instance === null || v === null || v === undefined || !Number.isFinite(v)) return
    if (SKIP_INSTANCES.has(col.instance.toLowerCase())) return
    const name = processBaseName(col.instance)
    if (exclude(name.toLowerCase())) return
    const e = per.get(name) ?? { cpu: 0, io: 0 }
    if (col.key === 'procCpu') e.cpu += Math.max(0, v) / Math.max(1, cores)
    else e.io += Math.max(0, v)
    per.set(name, e)
  })
  const all = [...per.entries()].map(([name, m]) => ({ name, cpu: Math.round(m.cpu * 10) / 10, ioBps: Math.round(m.io) }))
  const byCpu = all
    .filter((p) => p.cpu >= 0.5)
    .sort((a, b) => b.cpu - a.cpu)
    .slice(0, PROCESS_TOP_CPU)
  const byIo = all
    .filter((p) => p.ioBps >= 64 * 1024)
    .sort((a, b) => b.ioBps - a.ioBps)
    .slice(0, PROCESS_TOP_IO)
  const seen = new Set<string>()
  const out: ProcLoad[] = []
  for (const p of [...byCpu, ...byIo]) {
    if (seen.has(p.name)) continue
    seen.add(p.name)
    out.push(p)
  }
  return out
}

// ---- the live source -------------------------------------------------------------------------

export interface LagCounterDeps extends SamplerDeps {
  /** Logical cores, to turn per-core process percent into machine percent. */
  cores: number
  /** Programs to leave out (lowercase base name, no .exe). */
  exclude: () => (lowerName: string) => boolean
  /** Said once per distinct message. */
  onProblem: (message: string) => void
  /** Reports the time spent handling one row (ms), for the overhead measurement. */
  onCost?: (ms: number) => void
  perf?: () => number
  /** Overrides of the restart intervals (tests and measurements). */
  processRefreshMs?: number
  gpuRefreshMs?: number
}

interface Stamped<T> {
  at: number
  value: T
}

export class LagCounterSource {
  private sys: CounterStream | null = null
  private proc: CounterStream | null = null
  private sysCols: (Column<SystemKey> | null)[] = []
  private procCols: (Column<ProcessKey> | null)[] = []
  private sysLocal = new Map<SystemKey, string>()
  private procLocal = new Map<ProcessKey, string>()
  private sysPaths: string[] = []
  private procPaths: string[] = []
  private lastSys: Stamped<SystemReading> | null = null
  private lastProcs: Stamped<ProcLoad[]> | null = null
  private procStartedAt = -Infinity
  private sysStartedAt = -Infinity
  private resolved = false
  private told = new Set<string>()
  private readonly gpu: GpuEngineSampler
  private running = false
  private readonly perf: () => number

  constructor(private readonly d: LagCounterDeps) {
    this.perf = d.perf ?? ((): number => performance.now())
    this.gpu = new GpuEngineSampler(d, d.gpuRefreshMs ?? GPU_REFRESH_MS)
  }

  private tell(message: string): void {
    if (this.told.has(message)) return
    this.told.add(message)
    this.d.onProblem(message)
  }

  private resolve(): void {
    if (this.resolved) return
    this.resolved = true
    for (const c of SYSTEM_COUNTERS) {
      try {
        const local = this.d.localPath(c.en)
        this.sysLocal.set(c.key, local)
        this.sysPaths.push(local)
      } catch (err) {
        // A counter this Windows does not have: that reading stays empty, the others still work.
        this.tell(t('blackbox.main.lagProblem', { detail: (err as Error).message }))
      }
    }
    for (const c of PROCESS_COUNTERS) {
      try {
        const local = this.d.localPath(c.en)
        this.procLocal.set(c.key, local)
        this.procPaths.push(local)
      } catch (err) {
        this.tell(t('blackbox.main.lagProblem', { detail: (err as Error).message }))
      }
    }
  }

  /** Call once per second while a game runs: starts the streams, and restarts the program stream on schedule. */
  tick(): void {
    this.running = true
    this.resolve()
    const now = this.d.now()
    if (this.sysPaths.length > 0 && !this.sys?.running && now - this.sysStartedAt >= 10_000) {
      this.sysStartedAt = now
      this.sys = new CounterStream(
        {
          onHeader: (paths) => {
            this.sysCols = classifyColumns(paths, this.sysLocal)
          },
          onValues: (values) => {
            const t0 = this.perf()
            this.lastSys = { at: this.d.now(), value: foldSystemRow(values, this.sysCols) }
            this.d.onCost?.(this.perf() - t0)
          },
          onProblem: (m) => this.tell(t('blackbox.main.lagMachine', { detail: m }))
        },
        this.d.spawnFn,
        this.d.exe
      )
      this.sys.start(this.sysPaths, 1)
    }
    const procRunning = this.proc?.running === true
    const procAge = now - this.procStartedAt
    const refresh = this.d.processRefreshMs ?? PROCESS_REFRESH_MS
    // Running: restart on schedule to pick up new programs. Ended on its own: wait 10 s before trying again.
    if (this.procPaths.length > 0 && (procRunning ? procAge >= refresh : procAge >= 10_000)) {
      this.proc?.stop()
      this.procStartedAt = now
      this.proc = new CounterStream(
        {
          onHeader: (paths) => {
            this.procCols = classifyColumns(paths, this.procLocal)
          },
          onValues: (values) => {
            const t0 = this.perf()
            this.lastProcs = { at: this.d.now(), value: foldProcessRow(values, this.procCols, this.d.cores, this.d.exclude()) }
            this.d.onCost?.(this.perf() - t0)
          },
          onProblem: (m) => this.tell(t('blackbox.main.lagPrograms', { detail: m }))
        },
        this.d.spawnFn,
        this.d.exe
      )
      this.proc.start(this.procPaths, PROCESS_INTERVAL_SEC)
    }
    this.gpu.tick()
  }

  stop(): void {
    this.running = false
    this.sys?.stop()
    this.proc?.stop()
    this.sys = null
    this.proc = null
    this.gpu.stop()
    this.lastSys = null
    this.lastProcs = null
    this.sysStartedAt = -Infinity
    this.procStartedAt = -Infinity
  }

  get isRunning(): boolean {
    return this.running
  }

  /** Turn the program stream off (the overhead guard does this when reading gets too costly). */
  stopPrograms(): void {
    this.proc?.stop()
    this.proc = null
    this.procPaths = []
    this.lastProcs = null
  }

  system(): SystemReading | null {
    if (!this.lastSys || this.d.now() - this.lastSys.at > STALE_MS) return null
    return this.lastSys.value
  }

  /** Program loads, held for up to 3 reads (6 s) because the program stream ticks every 2 s. */
  programs(): ProcLoad[] {
    if (!this.lastProcs || this.d.now() - this.lastProcs.at > STALE_MS + 2000) return []
    return this.lastProcs.value
  }

  gpuLoad(): number | null {
    return this.gpu.read()
  }
}

export type { SpawnFn }
