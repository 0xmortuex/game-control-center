/**
 * The ISP evidence log (isp-evidence.json, its own version). It is separate from netq.json on
 * purpose: that file is the user's configuration, this one is appended to about once a minute
 * while the monitor measures, and a damaged log must never take the user's targets with it.
 */
// isp: begin
import fs from 'node:fs'
import path from 'node:path'
import {
  ISP_FILE,
  ISP_FILE_VERSION,
  ISP_MAX_WINDOWS,
  ISP_PROBLEM_KINDS,
  ISP_WINDOW_MS,
  defaultIspFile,
  ispFileSchema,
  type IspFile,
  type IspWindow
} from '../../shared/isp'
import { NETQ_MIN_SAMPLES_FOR_VERDICT, type NetqTargetData } from '../../shared/netq'
import { InvalidDataFileError, parseWithSchema, writeJsonFile } from '../json-file'
import { qualityStats, verdictFor } from './stats'

/** Upgrade steps keyed by the version they read. Only version 1 exists so far. */
const MIGRATIONS: Record<number, (raw: Record<string, unknown>) => Record<string, unknown>> = {}

export function migrateIspFile(raw: unknown, filePath: string): IspFile {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new InvalidDataFileError(filePath, 'not an object')
  let obj = raw as Record<string, unknown>
  const declared = obj['version']
  if (typeof declared !== 'number' || !Number.isInteger(declared) || declared < 1) throw new InvalidDataFileError(filePath, 'version: missing or not a whole number')
  let version: number = declared
  if (version > ISP_FILE_VERSION) {
    throw new InvalidDataFileError(filePath, `it was written by a newer version of the app (file version ${version}, this app reads ${ISP_FILE_VERSION})`)
  }
  while (version < ISP_FILE_VERSION) {
    const step = MIGRATIONS[version]
    if (!step) throw new InvalidDataFileError(filePath, `no upgrade step from version ${version}`)
    obj = step(obj)
    const next = obj['version']
    if (typeof next !== 'number' || next <= version) throw new InvalidDataFileError(filePath, `the upgrade from version ${version} did not move the version forward`)
    version = next
  }
  return parseWithSchema(filePath, obj, ispFileSchema)
}

export class IspStore {
  private readonly file: string
  constructor(dataDir: string) {
    this.file = path.join(dataDir, ISP_FILE)
  }

  /** A missing file is the defaults; a file that does not match raises (and is never overwritten). */
  read(): IspFile {
    let text: string
    try {
      text = fs.readFileSync(this.file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return defaultIspFile()
      throw err
    }
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch (err) {
      throw new InvalidDataFileError(this.file, `not JSON (${(err as Error).message})`)
    }
    return migrateIspFile(raw, this.file)
  }

  write(file: IspFile): void {
    writeJsonFile(this.file, ispFileSchema.parse(file))
  }
}

// ---- pure evidence rules ---------------------------------------------------------------------

export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

const round1 = (v: number): number => Math.round(v * 10) / 10

/**
 * Close one minute: for every target with enough samples inside [start, start + 1 min), count the
 * window as measured and, when the verdict is a problem, return it as evidence. The same verdict
 * rules as the Quality page (stats.ts) decide, so the report never disagrees with the screen.
 */
export function evaluateMinute(
  targets: readonly Pick<NetqTargetData, 'label' | 'host' | 'port' | 'method' | 'source' | 'gameName' | 'samples'>[],
  startMs: number
): { measured: number; problems: IspWindow[] } {
  const end = startMs + ISP_WINDOW_MS
  let measured = 0
  const problems: IspWindow[] = []
  for (const t of targets) {
    const inside = t.samples.filter((s) => s.at >= startMs && s.at < end)
    if (inside.length < NETQ_MIN_SAMPLES_FOR_VERDICT) continue
    measured++
    const stats = qualityStats(inside)
    const verdict = verdictFor(stats)
    if (!(ISP_PROBLEM_KINDS as readonly string[]).includes(verdict.kind)) continue
    const isGame = t.source === 'game'
    problems.push({
      at: startMs,
      target: isGame ? `${t.host}${t.port === null ? '' : `:${t.port}`}` : t.label,
      host: t.host,
      port: t.port,
      method: t.method,
      game: isGame ? t.gameName : null,
      n: stats.count,
      received: stats.received,
      lossPercent: round1(stats.lossPercent),
      p95: stats.p95 === null ? null : round1(stats.p95),
      jitter: stats.jitter === null ? null : round1(stats.jitter),
      avg: stats.avg === null ? null : round1(stats.avg),
      verdict: verdict.kind as IspWindow['verdict']
    })
  }
  return { measured, problems }
}

/** Add one closed minute to the log and drop what is past the retention or the hard cap. */
export function applyMinute(file: IspFile, startMs: number, result: { measured: number; problems: IspWindow[] }, nowMs: number): IspFile {
  const coverage = { ...file.coverage }
  const day = utcDay(startMs)
  const prev = coverage[day] ?? { windows: 0, problems: 0 }
  coverage[day] = { windows: prev.windows + result.measured, problems: prev.problems + result.problems.length }
  return pruneIsp({ ...file, windows: [...file.windows, ...result.problems], coverage }, nowMs)
}

export function pruneIsp(file: IspFile, nowMs: number): IspFile {
  const cutoff = nowMs - file.retentionDays * 24 * 60 * 60 * 1000
  const cutoffDay = utcDay(cutoff)
  let windows = file.windows.filter((w) => w.at >= cutoff)
  if (windows.length > ISP_MAX_WINDOWS) windows = windows.slice(windows.length - ISP_MAX_WINDOWS)
  const coverage = Object.fromEntries(Object.entries(file.coverage).filter(([day]) => day >= cutoffDay))
  return { ...file, windows, coverage }
}
// isp: end
