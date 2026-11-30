/**
 * CPU and GPU load the way Task Manager shows them, from Windows performance counters read
 * by ONE long-lived typeperf.exe per group of counters (no PowerShell start per tick):
 *
 *   CPU: \Processor Information(_Total)\% Processor Utility   (what Task Manager's CPU shows
 *        since Windows 10 1709: it accounts for frequency scaling, so it can read above 100 on a
 *        boosting CPU and is capped at 100; systeminformation's "% Processor Time" sits near 100
 *        under game load whatever the clock is)
 *   GPU: \GPU Engine(*)\Utilization Percentage                 (any vendor; used when there is
 *        no nvidia-smi)
 *
 * The English counter paths are turned into this Windows' local names first (pdh.ts), because
 * typeperf only understands local names. If that or typeperf fails, the sampler records WHY and
 * the caller shows it; it never invents a number.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import path from 'node:path'
import type { Readable } from 'node:stream'
import readline from 'node:readline'
import { parseCsvLine } from '../processes/list'
import { t } from '../i18n'

export const CPU_UTILITY_EN = '\\Processor Information(_Total)\\% Processor Utility'
export const GPU_ENGINE_EN = '\\GPU Engine(*)\\Utilization Percentage'

// ---- typeperf output -------------------------------------------------------------------

export type CounterRow = { kind: 'header'; paths: string[] } | { kind: 'values'; values: (number | null)[] }

/** One counter value as typeperf prints it: "12.5", "12,5" (some locales), or blank. */
export function parseCounterValue(raw: string): number | null {
  const t = raw.trim()
  if (t === '') return null
  const v = Number(/^-?\d+,\d+$/.test(t) ? t.replace(',', '.') : t)
  return Number.isFinite(v) ? v : null
}

/**
 * Incremental parser for typeperf's CSV: a header line `"(PDH-CSV 4.0)","\\HOST\Object(x)\Counter",...`
 * and then one line of `"timestamp","value",...` per interval. The timestamp is not read (the arrival
 * time is used), so the date format of the locale does not matter. Other lines ("Exiting, please
 * wait...", blank lines) are ignored.
 */
export class TypeperfParser {
  private columns = 0

  feed(line: string): CounterRow | null {
    const text = line.trim()
    if (!text.startsWith('"')) return null
    const fields = parseCsvLine(text)
    if (fields[0] === '(PDH-CSV 4.0)') {
      this.columns = fields.length
      return { kind: 'header', paths: fields.slice(1) }
    }
    if (this.columns === 0 || fields.length !== this.columns) return null
    return { kind: 'values', values: fields.slice(1).map(parseCounterValue) }
  }
}

// ---- GPU engines -----------------------------------------------------------------------

export interface GpuEngineInstance {
  pid: number
  adapter: string
  engine: string
  type: string
}

const ENGINE_RE = /\(pid_(\d+)_luid_(0x[0-9a-fA-F]+_0x[0-9a-fA-F]+)_phys_(\d+)_eng_(\d+)_engtype_([^)]+)\)/

/** `\\HOST\GPU Engine(pid_123_luid_0x..._0x..._phys_0_eng_0_engtype_3D)\Utilization Percentage` -> its parts. */
export function parseEngineInstance(counterPath: string): GpuEngineInstance | null {
  const m = ENGINE_RE.exec(counterPath)
  if (!m) return null
  return { pid: Number(m[1]), adapter: m[2] as string, engine: `${m[3]}_${m[4]}`, type: m[5] as string }
}

/**
 * The GPU load of the busiest adapter, like Task Manager: for each engine the load of all
 * processes is added (capped at 100), and the adapter's load is its busiest 3D or compute engine.
 * Null when no GPU engine counter is in the list (nothing to show), never a guess.
 */
export function gpuLoadFromEngines(paths: readonly string[], values: readonly (number | null)[]): number | null {
  const perEngine = new Map<string, number>()
  let seen = false
  for (let i = 0; i < paths.length; i++) {
    const inst = parseEngineInstance(paths[i] as string)
    if (!inst) continue
    seen = true
    if (!/^(3D|Compute)/i.test(inst.type)) continue
    const v = values[i]
    if (v === null || v === undefined) continue
    const key = `${inst.adapter}|${inst.engine}`
    perEngine.set(key, (perEngine.get(key) ?? 0) + v)
  }
  if (!seen) return null
  let best = 0
  for (const v of perEngine.values()) best = Math.max(best, Math.min(100, v))
  return Math.round(best)
}

// ---- the long-lived typeperf -----------------------------------------------------------

export type SpawnFn = (file: string, args: string[]) => ChildProcess

export function typeperfExe(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'typeperf.exe')
}

const realSpawn: SpawnFn = (file, args) => spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })

export interface CounterStreamHandlers {
  onHeader?: (paths: string[]) => void
  onValues: (values: (number | null)[], paths: string[]) => void
  /** typeperf ended without being asked to (or never started). The text says why. */
  onProblem: (message: string) => void
}

/** One typeperf process streaming the given counters once per `intervalSec`. */
export class CounterStream {
  private child: ChildProcess | null = null
  private paths: string[] = []
  /** Children this stream stopped on purpose (their exit is not a problem). */
  private readonly stoppedOnPurpose = new WeakSet<ChildProcess>()

  constructor(
    private readonly handlers: CounterStreamHandlers,
    private readonly spawnFn: SpawnFn = realSpawn,
    private readonly exe: string = typeperfExe()
  ) {}

  get running(): boolean {
    return this.child !== null
  }

  start(counterPaths: readonly string[], intervalSec = 1): void {
    if (this.child) throw new Error('typeperf is already running for this stream')
    const child = this.spawnFn(this.exe, [...counterPaths, '-si', String(intervalSec)])
    this.child = child
    const parser = new TypeperfParser()
    let stderrTail = ''
    child.once('exit', (code) => {
      if (this.child === child) this.child = null
      if (!this.stoppedOnPurpose.has(child)) {
        const error = stderrTail.trim()
        const exit = code ?? t('overlay.counter.none')
        this.handlers.onProblem(error ? t('overlay.counter.stoppedErr', { code: exit, error }) : t('overlay.counter.stopped', { code: exit }))
      }
    })
    child.once('error', (err) => {
      if (this.child === child) this.child = null
      this.handlers.onProblem(t('overlay.counter.notStarted', { message: err.message }))
    })
    child.stderr?.on('data', (d: Buffer | string) => {
      stderrTail = (stderrTail + d.toString()).slice(-400)
    })
    const out = child.stdout as Readable | null
    if (out) {
      readline.createInterface({ input: out }).on('line', (line) => {
        if (this.child !== child) return
        const row = parser.feed(line)
        if (!row) return
        if (row.kind === 'header') {
          this.paths = row.paths
          this.handlers.onHeader?.(row.paths)
        } else {
          this.handlers.onValues(row.values, this.paths)
        }
      })
    }
  }

  /** Stop the process this stream started (by its handle: never by name). Safe to call twice. */
  stop(): void {
    const child = this.child
    if (!child) return
    this.child = null
    this.stoppedOnPurpose.add(child)
    child.kill()
  }
}

// ---- samplers --------------------------------------------------------------------------

export interface Reading {
  at: number
  value: number
}

export interface SamplerDeps {
  /** English counter path -> this Windows' local path. Raises when the counter does not exist. */
  localPath: (english: string) => string
  now: () => number
  spawnFn?: SpawnFn
  exe?: string
}

/** A reading older than this is not shown (typeperf produces one per second). */
export const STALE_MS = 5000
/** After typeperf ended on its own, wait this long before starting it again. */
export const RESTART_BACKOFF_MS = 10_000

/** CPU load as "% Processor Utility", capped at 100. */
export class CpuUtilitySampler {
  private stream: CounterStream | null = null
  private last: Reading | null = null
  /** The same reading before the cap at 100 (Utility is above 100 while the CPU runs faster than its base clock). */
  private lastRaw: Reading | null = null
  private problem: string | null = null
  private startedAt = -Infinity
  /** Resolving the counter name failed: that does not get better by trying again. */
  private unresolvable = false

  constructor(private readonly deps: SamplerDeps) {}

  /** Why there is no reading, or null while it works. */
  get failure(): string | null {
    return this.problem
  }

  /** Call once per tick: starts typeperf, and starts it again (at most every 10 s) if it ended. */
  start(): void {
    if (this.unresolvable || this.stream?.running) return
    const now = this.deps.now()
    if (now - this.startedAt < RESTART_BACKOFF_MS) return
    this.startedAt = now
    this.problem = null
    let localPath: string
    try {
      localPath = this.deps.localPath(CPU_UTILITY_EN)
    } catch (err) {
      this.unresolvable = true
      this.problem = t('overlay.counter.cpuUnresolved', { message: (err as Error).message })
      return
    }
    this.stream = new CounterStream(
      {
        onValues: (values) => {
          const v = values[0]
          if (v !== null && v !== undefined) {
            const at = this.deps.now()
            this.last = { at, value: Math.min(100, Math.max(0, v)) }
            this.lastRaw = { at, value: Math.max(0, v) }
          }
        },
        onProblem: (m) => {
          this.problem = m
        }
      },
      this.deps.spawnFn,
      this.deps.exe
    )
    this.stream.start([localPath])
  }

  stop(): void {
    this.stream?.stop()
    this.stream = null
    this.last = null
    this.lastRaw = null
  }

  read(): number | null {
    if (!this.last || this.deps.now() - this.last.at > STALE_MS) return null
    return Math.round(this.last.value)
  }

  /** The reading before the cap at 100, null when there is no fresh one. */
  readRaw(): number | null {
    if (!this.lastRaw || this.deps.now() - this.lastRaw.at > STALE_MS) return null
    return Math.round(this.lastRaw.value)
  }
}

/**
 * GPU load from the engine counters. typeperf expands `(*)` once when it starts, and a process
 * that starts using the GPU later has no column, so the stream is restarted every
 * `refreshMs` to pick new processes up (the last reading is kept meanwhile, within STALE_MS).
 */
export class GpuEngineSampler {
  private stream: CounterStream | null = null
  private last: Reading | null = null
  private problem: string | null = null
  private startedAt = 0
  private localPath: string | null = null
  /** The engines list had no GPU engine at all. */
  private noEngines = false
  private unresolvable = false

  constructor(
    private readonly deps: SamplerDeps,
    private readonly refreshMs = 10_000
  ) {}

  get failure(): string | null {
    return this.problem
  }

  get hasNoEngines(): boolean {
    return this.noEngines
  }

  /** Call once per tick: starts the stream, and restarts it when it is time to look for new processes. */
  tick(): void {
    if (this.unresolvable) return
    const now = this.deps.now()
    const running = this.stream?.running === true
    if (running && now - this.startedAt < this.refreshMs) return
    // Ended on its own: wait before starting it again.
    if (!running && this.stream !== null && now - this.startedAt < RESTART_BACKOFF_MS) return
    this.stream?.stop()
    this.stream = null
    if (this.localPath === null) {
      try {
        this.localPath = this.deps.localPath(GPU_ENGINE_EN)
      } catch (err) {
        this.unresolvable = true
        this.problem = t('overlay.counter.gpuUnresolved', { message: (err as Error).message })
        return
      }
    }
    this.problem = null
    this.startedAt = now
    this.stream = new CounterStream(
      {
        onHeader: (paths) => {
          this.noEngines = !paths.some((p) => parseEngineInstance(p) !== null)
        },
        onValues: (values, paths) => {
          const load = gpuLoadFromEngines(paths, values)
          if (load !== null) this.last = { at: this.deps.now(), value: load }
        },
        onProblem: (m) => {
          this.problem = m
        }
      },
      this.deps.spawnFn,
      this.deps.exe
    )
    this.stream.start([this.localPath])
  }

  stop(): void {
    this.stream?.stop()
    this.stream = null
    this.last = null
  }

  read(): number | null {
    if (!this.last || this.deps.now() - this.last.at > STALE_MS) return null
    return this.last.value
  }
}
