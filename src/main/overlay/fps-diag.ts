/**
 * Why there is no FPS number, in specific words, and the proof behind it. Pure: time is passed
 * in, nothing is read from the PC. The admin helper counts what PresentMon writes
 * (src/helper/fps-capture.ts uses StatsAccumulator); the app turns the counts into a diagnosis
 * (noFramesVerdict), a test result (shapeTestResult) and a rolling capture log (CaptureLog).
 *
 * Nothing here produces a number the capture did not measure.
 */
import {
  EMPTY_CAPTURE_STATS,
  type FpsAppSeen,
  type FpsCaptureStats,
  type FpsDiagnosis,
  type FpsStage,
  type FpsTestRaw,
  type FpsTestResult
} from '../../shared/fps-diag'
import { FPS_REASONS, NO_FRAMES_AFTER_MS, type FpsReason } from './fps'
import { fmt, t } from '../i18n'

/** The test capture runs this long. */
export const TEST_SECONDS = 5
export const MAX_LOG_LINES = 200
const MAX_LOG_LINE_CHARS = 400
/** Distinct program names the helper tracks; rows of the rest are only counted. */
const MAX_TRACKED_APPS = 32
/** Programs listed in the stats, most rows first. */
const LISTED_APPS = 10

/** Counts PresentMon's CSV rows per program. Matching is decided by the caller. */
export class StatsAccumulator {
  private rows = 0
  private bytes = 0
  private headerSeen = false
  private matchedRows = 0
  private usableFrames = 0
  private readonly apps = new Map<string, FpsAppSeen>()
  private untracked = 0

  addBytes(n: number): void {
    this.bytes += n
  }

  markHeader(): void {
    this.headerSeen = true
  }

  addRow(app: string, matched: boolean, usable: boolean): void {
    this.rows++
    if (matched) this.matchedRows++
    if (matched && usable) this.usableFrames++
    const key = app.toLowerCase()
    const known = this.apps.get(key)
    if (known) known.rows++
    else if (this.apps.size < MAX_TRACKED_APPS) this.apps.set(key, { name: app === '' ? t('overlay.diag.noName') : app.slice(0, 120), rows: 1 })
    else this.untracked++
  }

  snapshot(): FpsCaptureStats {
    const all = [...this.apps.values()].sort((a, b) => b.rows - a.rows)
    const listed = all.slice(0, LISTED_APPS).map((a) => ({ ...a }))
    const rest = all.slice(LISTED_APPS).reduce((n, a) => n + a.rows, 0)
    return {
      rows: this.rows,
      bytes: this.bytes,
      headerSeen: this.headerSeen,
      matchedRows: this.matchedRows,
      usableFrames: this.usableFrames,
      apps: listed,
      appsOther: rest + this.untracked
    }
  }
}

/** Last lines of everything the capture did, oldest first, with the time each happened. */
export class CaptureLog {
  private readonly lines: string[] = []

  constructor(private readonly max: number = MAX_LOG_LINES) {}

  add(atMs: number, text: string): void {
    // One line each: a control character in what PresentMon printed must not make a second one.
    // eslint-disable-next-line no-control-regex
    const clean = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
    if (clean === '') return
    const time = new Date(atMs).toISOString().slice(11, 19)
    this.lines.push(`${time} ${clean.slice(0, MAX_LOG_LINE_CHARS)}`)
    while (this.lines.length > this.max) this.lines.shift()
  }

  all(): string[] {
    return [...this.lines]
  }

  clear(): void {
    this.lines.length = 0
  }
}

/** "game.exe (1200 rows), launcher.exe (30 rows) and 2 more"; at most `limit` names. */
export function describeApps(apps: readonly FpsAppSeen[], limit = 5): string {
  if (apps.length === 0) return t('overlay.diag.none')
  const shown = apps.slice(0, limit).map((a) => t('overlay.diag.appRows', { name: a.name, count: a.rows }))
  const more = apps.length - shown.length
  return more > 0 ? t('overlay.diag.appsMore', { list: shown.join(', '), count: more }) : shown.join(', ')
}

function seconds(ms: number): number {
  return Math.max(0, Math.round(ms / 1000))
}

export interface NoFramesInput {
  /** The program the capture is for, as the game library names it. */
  exe: string
  /** Time since PresentMon was started. */
  sinceStartMs: number
  /** The helper's latest counts; null when none have arrived. */
  stats: FpsCaptureStats | null
}

export interface NoFramesVerdict {
  reason: FpsReason
  details: string[]
  todo: string | null
}

/**
 * The reason there are no matched frames while a capture runs: still warming up, nothing at all
 * from PresentMon, frames from other programs only, or frames whose time is unreadable.
 * (A game whose frames DID arrive and then stopped is "stalled", which the frame tracker says.)
 */
export function noFramesVerdict(i: NoFramesInput): NoFramesVerdict {
  const s = i.stats ?? EMPTY_CAPTURE_STATS
  const running = seconds(i.sinceStartMs)
  const n = (v: number): string => fmt().number(v)
  const base = [t('overlay.diag.watching', { exe: i.exe }), t('overlay.diag.startedAgo', { seconds: n(running) })]
  if (s.rows === 0) {
    const p = s.process
    const exit = p
      ? p.signal
        ? t('overlay.diag.exitCodeSignal', { code: p.exitCode ?? t('overlay.diag.none'), signal: p.signal })
        : t('overlay.diag.exitCode', { code: p.exitCode ?? t('overlay.diag.none') })
      : ''
    const counts = [
      ...base,
      t('overlay.diag.framesAny'),
      t('overlay.diag.bytesOut', { bytes: n(s.bytes) }),
      s.headerSeen ? t('overlay.diag.headerReceived') : t('overlay.diag.headerNotReceived')
    ]
    if (p) {
      counts.push(
        p.alive ? t('overlay.diag.processRunning', { pid: p.pid ?? t('overlay.diag.unknown') }) : t('overlay.diag.processExited', { exit }),
        p.firstByteMs === null ? t('overlay.diag.firstOutputNone') : t('overlay.diag.firstOutputAfter', { ms: n(Math.round(p.firstByteMs)) })
      )
    }
    if (i.sinceStartMs < NO_FRAMES_AFTER_MS) {
      return { reason: FPS_REASONS.startingCapture, details: counts, todo: null }
    }
    const junk = s.bytes > 0 && !s.headerSeen
    // PresentMon may print its CSV header only together with the first present event, so a missing
    // header on a running process means the same thing as zero rows: Windows has not delivered an event.
    const long =
      p && !p.alive
        ? junk
          ? t('overlay.diag.exitedLongBytes', { exit, seconds: n(running), bytes: n(s.bytes) })
          : t('overlay.diag.exitedLong', { exit, seconds: n(running) })
        : junk
          ? t('overlay.diag.runningLongBytes', { pid: p?.pid ? t('overlay.diag.pidPart', { pid: p.pid }) : '', seconds: n(running), bytes: n(s.bytes) })
          : t('overlay.diag.runningLong', { pid: p?.pid ? t('overlay.diag.pidPart', { pid: p.pid }) : '', seconds: n(running) })
    const reason: FpsReason = {
      short: t('overlay.diag.noFramesShort', { seconds: n(running) }),
      long,
      stage: p && !p.alive ? 'exited' : 'no-rows'
    }
    return {
      reason,
      details: counts,
      todo: t('overlay.diag.noRowsTodo')
    }
  }
  if (s.matchedRows === 0) {
    const list = describeApps(s.apps)
    const reason: FpsReason = {
      short: t('overlay.diag.otherOnlyShort'),
      long: t('overlay.diag.otherOnlyLong', { list, exe: i.exe }),
      stage: 'no-match'
    }
    return {
      reason,
      details: [...base, t('overlay.diag.framesReceived', { rows: n(s.rows) }), t('overlay.diag.noneFromGame', { exe: i.exe }), t('overlay.diag.programsPresenting', { list })],
      todo: t('overlay.diag.noMatchTodo')
    }
  }
  if (s.usableFrames === 0) {
    const reason: FpsReason = {
      short: t('overlay.diag.unreadableShort'),
      long: t('overlay.diag.unreadableLong', { rows: n(s.matchedRows), exe: i.exe }),
      stage: 'no-usable'
    }
    return { reason, details: [...base, t('overlay.diag.rowsFor', { exe: i.exe, rows: n(s.matchedRows) }), t('overlay.diag.usableZero')], todo: t('overlay.diag.unreadableTodo') }
  }
  // Frames did arrive; the tracker decides between numbers and "stalled".
  return {
    reason: FPS_REASONS.stalled,
    details: [...base, t('overlay.diag.rowsFor', { exe: i.exe, rows: n(s.matchedRows) }), t('overlay.diag.usableFrames', { frames: n(s.usableFrames) })],
    todo: null
  }
}

/**
 * The advice for "frames, but not from the game". A program that the library entry started
 * itself is followed automatically, so what is left is a presenting program that is not one of
 * its children (or whose parent link could not be verified).
 */

/** What to try for a stage that has no counts of its own; null when nothing needs doing. */
export function todoForStage(stage: FpsStage): string | null {
  switch (stage) {
    case 'hidden':
    case 'no-game':
    case 'safe-mode':
    case 'helper-missing':
    case 'helper-waiting':
    case 'helper-error':
    case 'launch-failed':
    case 'exited':
    case 'stalled':
      return t(`overlay.todo.${stage}`)
    case 'starting':
    case 'no-rows':
    case 'no-match':
    case 'no-usable':
    case 'ok':
      return null
  }
}

/** The diagnosis of a capture with a plain reason (no counts needed). */
export function plainDiagnosis(reason: FpsReason, details: string[] = [], todo: string | null = null): FpsDiagnosis {
  return { stage: reason.stage, headline: reason.long, details, todo }
}

/** A line of stderr that most likely says what went wrong. */
export function lastMeaningfulLine(lines: readonly string[]): string | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = (lines[i] ?? '').trim()
    if (line !== '') return line
  }
  return null
}

function hintForPresentMonMessage(text: string): string {
  if (/elevated|administrator|access is denied|access denied|privilege/i.test(text)) {
    return t('overlay.hint.elevated')
  }
  if (/already running|trace session|session/i.test(text)) {
    return t('overlay.hint.session')
  }
  return t('overlay.hint.other')
}

/**
 * The result of a test capture in words. `gameStillRunning` is the app's own check after the
 * test: a game that closed during the five seconds is reported as that, not as "no frames".
 */
export function shapeTestResult(raw: FpsTestRaw, gameStillRunning: boolean): FpsTestResult {
  const s = raw.stats
  const n = (v: number): string => fmt().number(v)
  const base = {
    exe: raw.exe,
    seconds: raw.seconds,
    started: raw.spawned,
    exitCode: raw.exitCode,
    rows: s.rows,
    bytes: s.bytes,
    frames: s.usableFrames,
    avgFps: raw.avgFps,
    apps: s.apps,
    stderr: raw.stderr
  }
  const lastErr = lastMeaningfulLine(raw.stderr) ?? lastMeaningfulLine(raw.preamble)
  if (!raw.spawned || raw.startError !== null) {
    const why = raw.startError ?? t('overlay.test.didNotStart')
    return {
      ...base,
      verdict: 'not-started',
      summary: t('overlay.test.notStarted', { why }),
      todo: t('overlay.test.notStartedTodo')
    }
  }
  if (raw.endedEarly) {
    return {
      ...base,
      verdict: 'exited',
      summary: lastErr
        ? t('overlay.test.endedErr', { rows: n(s.rows), code: raw.exitCode ?? t('overlay.diag.none'), error: lastErr })
        : t('overlay.test.ended', { rows: n(s.rows), code: raw.exitCode ?? t('overlay.diag.none') }),
      todo: hintForPresentMonMessage(lastErr ?? '')
    }
  }
  if (!gameStillRunning) {
    return {
      ...base,
      verdict: 'game-exited',
      summary: t('overlay.test.gameExited', { exe: raw.exe }),
      todo: t('overlay.test.gameExitedTodo')
    }
  }
  if (s.rows === 0) {
    return {
      ...base,
      verdict: 'no-rows',
      summary: t('overlay.test.noRows', {
        pid: s.process?.pid ? t('overlay.diag.pidPart', { pid: s.process.pid }) : '',
        seconds: n(raw.seconds),
        bytes: n(s.bytes),
        header: s.headerSeen ? t('overlay.test.headerReceived') : t('overlay.test.headerNotReceived'),
        firstOutput: s.process
          ? s.process.firstByteMs === null
            ? t('overlay.test.firstOutputNever')
            : t('overlay.test.firstOutputAfter', { ms: n(Math.round(s.process.firstByteMs)) })
          : ''
      }),
      todo: t('overlay.test.noRowsTodo')
    }
  }
  if (s.matchedRows === 0) {
    const list = describeApps(s.apps)
    return {
      ...base,
      verdict: 'no-match',
      summary: t('overlay.test.noMatch', { rows: n(s.rows), list, exe: raw.exe }),
      todo: t('overlay.test.noMatchTodo', { exe: raw.exe })
    }
  }
  if (s.usableFrames === 0 || raw.avgFps === null) {
    return {
      ...base,
      verdict: 'no-usable',
      summary: t('overlay.test.noUsable', { rows: n(s.matchedRows), exe: raw.exe }),
      todo: t('overlay.test.noUsableTodo')
    }
  }
  const child = s.followed?.[0]
  return {
    ...base,
    verdict: 'ok',
    summary: child
      ? t('overlay.test.okChild', { frames: n(s.usableFrames), child: child.name, exe: raw.exe, seconds: n(raw.seconds), fps: n(Math.round(raw.avgFps)) })
      : t('overlay.test.ok', { frames: n(s.usableFrames), exe: raw.exe, seconds: n(raw.seconds), fps: n(Math.round(raw.avgFps)) }),
    todo: t('overlay.test.okTodo')
  }
}
