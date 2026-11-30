/**
 * The ISP evidence service. It owns no timer and no probe: it listens to the Quality monitor's
 * `update` event (the one ping loop the app has) and, once a minute, turns the samples of the
 * minute that just ended into evidence. The route doctor and the report run only when asked.
 */
// isp: begin
import fs from 'node:fs'
import {
  ISP_RETENTION_OPTIONS,
  ISP_WINDOW_MS,
  type IspFile,
  type IspReportOptions,
  type IspReportResult,
  type IspSnapshot,
  type RouteRequest,
  type RouteResult,
  type RouteTool
} from '../../shared/isp'
import type { NetDoctorReport, NetqTargetData } from '../../shared/netq'
import type { RedactOptions } from '../doctor/redact'
import { buildIspReport } from './isp-report'
import { IspStore, applyMinute, evaluateMinute, pruneIsp, utcDay } from './isp-store'
import { RouteCancelledError, RouteParseError, buildPathpingResult, buildTracertResult, type RouteRunner } from './route'
import { routeFailureMessage, type RouteFailure } from '../../shared/friendly'
import { t } from '../i18n'

/**
 * The kind of a route failure, from the error's class. Only "unresolved" looks at text: tracert's own
 * output, quoted in the parse error, which says it could not resolve the name (English Windows wording;
 * on another Windows language it stays "unreadable", which is still true).
 */
function routeFailureKind(err: unknown): RouteFailure {
  if (err instanceof RouteCancelledError) return 'cancelled'
  if (err instanceof RouteParseError) return /Unable to resolve|could not resolve/i.test(err.message) ? 'unresolved' : 'unreadable'
  return 'failed'
}

export interface IspDeps {
  dataDir: string
  /** The targets the monitor has samples for right now (the same data the Quality page shows). */
  targets: () => NetqTargetData[]
  /** The doctor's checks, run at report time. */
  runChecks: () => Promise<NetDoctorReport>
  runRoute: RouteRunner
  /** The Save dialog; null = cancelled. */
  pickSavePath: (opts: { title: string; defaultName: string; filterName: string; extensions: string[] }) => Promise<string | null>
  identity: RedactOptions
  gameNames: () => string[]
  appName: string
  appVersion: string
  now?: () => number
  reportError: (message: string) => void
  log: (line: string) => void
}

const FORMATS = {
  markdown: { ext: 'md', filter: 'Markdown file' },
  text: { ext: 'txt', filter: 'Text file' },
  html: { ext: 'html', filter: 'Web page' }
} as const

export class IspService {
  private readonly store: IspStore
  private file: IspFile | null = null
  private openMinute: number | null = null
  private errorReported = false
  private routeAbort: AbortController | null = null
  private routeTool: RouteTool | null = null
  private readonly routes: { tracert: RouteResult | null; pathping: RouteResult | null } = { tracert: null, pathping: null }

  constructor(private readonly deps: IspDeps) {
    this.store = new IspStore(deps.dataDir)
  }

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  private load(): IspFile {
    if (this.file) return this.file
    this.file = this.store.read()
    return this.file
  }

  private save(next: IspFile): void {
    this.store.write(next)
    this.file = next
  }

  /**
   * Called on every monitor update (about once a second). Cheap: it only works when a new minute
   * began. A log that cannot be read is reported once and never overwritten.
   */
  observe(): void {
    const now = this.now()
    const minute = Math.floor(now / ISP_WINDOW_MS)
    if (this.openMinute === null) {
      this.openMinute = minute
      return
    }
    if (minute <= this.openMinute) return
    const closing = this.openMinute
    this.openMinute = minute
    try {
      const result = evaluateMinute(this.deps.targets(), closing * ISP_WINDOW_MS)
      if (result.measured === 0) return
      this.save(applyMinute(this.load(), closing * ISP_WINDOW_MS, result, now))
    } catch (err) {
      if (!this.errorReported) {
        this.errorReported = true
        this.deps.reportError(`ISP evidence: ${(err as Error).message}`)
      }
    }
  }

  snapshot(): IspSnapshot {
    const file = pruneIsp(this.load(), this.now())
    const days = Object.keys(file.coverage)
      .sort()
      .map((day) => ({ day, windows: (file.coverage[day] as { windows: number }).windows, problems: (file.coverage[day] as { problems: number }).problems }))
    return {
      retentionDays: file.retentionDays,
      retentionOptions: ISP_RETENTION_OPTIONS,
      problemWindows: file.windows.length,
      measuredWindows: days.reduce((n, d) => n + d.windows, 0),
      days,
      recent: [...file.windows].reverse().slice(0, 60),
      targets: this.deps.targets().map((t) => ({ id: t.id, label: t.label, host: t.host })),
      routeRunning: this.routeTool,
      routes: { ...this.routes }
    }
  }

  setRetention(days: number): IspSnapshot {
    if (!(ISP_RETENTION_OPTIONS as readonly number[]).includes(days)) throw new Error(t('network.isp.retentionError', { options: ISP_RETENTION_OPTIONS.join(', '), days }))
    const file = this.load()
    this.save(pruneIsp({ ...file, retentionDays: days }, this.now()))
    return this.snapshot()
  }

  /** Remove every stored window and the per-day counts. The retention choice stays. */
  clear(): IspSnapshot {
    const file = this.load()
    this.save({ ...file, windows: [], coverage: {} })
    return this.snapshot()
  }

  // ---- route doctor ---------------------------------------------------------------------------

  /**
   * A failure is raised with its kind in front ("[route:busy] ..."), so the page can word it without
   * reading the message itself (see routeFailureMessage in shared/friendly.ts).
   */
  async runRoute(req: RouteRequest): Promise<RouteResult> {
    if (this.routeAbort) throw new Error(routeFailureMessage('busy', t('network.route.busyError')))
    const target = this.deps.targets().find((x) => x.id === req.targetId)
    if (!target) throw new Error(routeFailureMessage('failed', t('network.route.noTarget', { id: req.targetId })))
    const tool: RouteTool = req.mode === 'quick' ? 'tracert' : 'pathping'
    const abort = new AbortController()
    this.routeAbort = abort
    this.routeTool = tool
    const t0 = this.now()
    try {
      const text = await this.deps.runRoute(tool, target.host, abort.signal)
      if (abort.signal.aborted) throw new RouteCancelledError(t('network.route.cancelledError'))
      const seconds = Math.max(0, Math.round((this.now() - t0) / 1000))
      const result = tool === 'tracert' ? buildTracertResult(text, target.host, this.now(), seconds) : buildPathpingResult(text, target.host, this.now(), seconds)
      this.routes[tool] = result
      return result
    } catch (err) {
      throw new Error(routeFailureMessage(routeFailureKind(err), (err as Error).message), { cause: err })
    } finally {
      this.routeAbort = null
      this.routeTool = null
    }
  }

  /** True when a run was stopped. */
  cancelRoute(): boolean {
    if (!this.routeAbort) return false
    this.routeAbort.abort()
    return true
  }

  // ---- the report -----------------------------------------------------------------------------

  async makeReport(options: IspReportOptions): Promise<IspReportResult | null> {
    const file = pruneIsp(this.load(), this.now())
    const doctor = await this.deps.runChecks()
    const now = new Date(this.now())
    const built = buildIspReport({
      now,
      appName: this.deps.appName,
      appVersion: this.deps.appVersion,
      retentionDays: file.retentionDays,
      windows: file.windows,
      coverage: file.coverage,
      routes: [this.routes.tracert, this.routes.pathping].filter((r): r is RouteResult => r !== null),
      checks: doctor.checks,
      options,
      identity: this.deps.identity,
      gameNames: this.deps.gameNames()
    })
    const f = FORMATS[options.format]
    const target = await this.deps.pickSavePath({
      title: 'Save the report for my internet provider',
      defaultName: `internet-problem-report-${utcDay(this.now())}.${f.ext}`,
      filterName: f.filter,
      extensions: [f.ext]
    })
    if (target === null) return null
    fs.writeFileSync(target, built.text, 'utf8')
    this.deps.log('isp: report written')
    return { path: target, format: options.format, lines: built.text.split(/\r?\n/).length, masked: built.masked }
  }
}

// isp: end
