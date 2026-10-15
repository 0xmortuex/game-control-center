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
    else if (this.apps.size < MAX_TRACKED_APPS) this.apps.set(key, { name: app === '' ? '(no name)' : app.slice(0, 120), rows: 1 })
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
  if (apps.length === 0) return 'none'
  const shown = apps.slice(0, limit).map((a) => `${a.name} (${a.rows} rows)`)
  const more = apps.length - shown.length
  return more > 0 ? `${shown.join(', ')} and ${more} more` : shown.join(', ')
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
  const base = [`Watching: ${i.exe}`, `PresentMon started ${running} s ago`]
  if (s.rows === 0) {
    const p = s.process
    const counts = [...base, `Frames received from any program: 0`, `Bytes on PresentMon's output: ${s.bytes}`, `CSV header: ${s.headerSeen ? 'received' : 'not received'}`]
    if (p) {
      counts.push(
        p.alive
          ? `PresentMon process: running (PID ${p.pid ?? 'unknown'})`
          : `PresentMon process: exited (exit code ${p.exitCode ?? 'none'}${p.signal ? `, signal ${p.signal}` : ''})`,
        `First output from PresentMon: ${p.firstByteMs === null ? 'none yet' : `after ${Math.round(p.firstByteMs)} ms`}`
      )
    }
    if (i.sinceStartMs < NO_FRAMES_AFTER_MS) {
      return { reason: FPS_REASONS.startingCapture, details: counts, todo: null }
    }
    const tail = s.bytes > 0 && !s.headerSeen ? `, and it wrote ${s.bytes} bytes that are not a CSV table (see the capture log)` : ''
    // PresentMon may print its CSV header only together with the first present event, so a missing
    // header on a running process means the same thing as zero rows: Windows has not delivered an event.
    const long =
      p && !p.alive
        ? `FPS: PresentMon exited (exit code ${p.exitCode ?? 'none'}${p.signal ? `, signal ${p.signal}` : ''}) after ${running} s without reporting a frame from any program${tail}. See the capture log for what it printed.`
        : `FPS: PresentMon is running${p?.pid ? ` (PID ${p.pid})` : ''} but Windows delivered no present events yet: no frame from any program in ${running} s${tail}. A launcher or a loading screen presents nothing; otherwise Windows is not handing it frame events.`
    const reason: FpsReason = {
      short: `no frames (${running} s)`,
      long,
      stage: p && !p.alive ? 'exited' : 'no-rows'
    }
    return {
      reason,
      details: counts,
      todo:
        'Wait until the game is drawing frames, then press "Test FPS capture". If it still reports 0 frames from every program while a game is on screen, close other frame-capture tools (another PresentMon, CapFrameX, FrameView) and check the capture log for what PresentMon printed.'
    }
  }
  if (s.matchedRows === 0) {
    const list = describeApps(s.apps)
    const reason: FpsReason = {
      short: 'other programs only',
      long: `FPS: PresentMon sees frames from ${list}, but none from ${i.exe} or from a program ${i.exe} started. The game's frames come from a different program than the one in your library, or the game is not presenting yet.`,
      stage: 'no-match'
    }
    return {
      reason,
      details: [...base, `Frames received: ${s.rows}`, `None of them from ${i.exe} or from a program it started`, `Programs presenting: ${list}`],
      todo: NO_MATCH_TODO
    }
  }
  if (s.usableFrames === 0) {
    const reason: FpsReason = {
      short: 'frame times unreadable',
      long: `FPS: PresentMon reports ${s.matchedRows} frames for ${i.exe}, but none has a frame time this app can use (NA or zero). The capture log shows the first rows.`,
      stage: 'no-usable'
    }
    return { reason, details: [...base, `Rows for ${i.exe}: ${s.matchedRows}`, 'Rows with a usable frame time: 0'], todo: 'Press "Test FPS capture" and send the capture log with the diagnostics report.' }
  }
  // Frames did arrive; the tracker decides between numbers and "stalled".
  return { reason: FPS_REASONS.stalled, details: [...base, `Rows for ${i.exe}: ${s.matchedRows}`, `Usable frames: ${s.usableFrames}`], todo: null }
}

/**
 * The advice for "frames, but not from the game". A program that the library entry started
 * itself is followed automatically, so what is left is a presenting program that is not one of
 * its children (or whose parent link could not be verified).
 */
const NO_MATCH_TODO =
  `If the game's real program is in the list, the library entry names a launcher or a stub that this app could not follow: it follows a program only when the entry itself started it. Edit the game in your library and use the real program's name. If it is not in the list, the game has not started presenting yet.`

/** What to try for a stage that has no counts of its own; null when nothing needs doing. */
export function todoForStage(stage: FpsStage): string | null {
  switch (stage) {
    case 'hidden':
      return 'Show the overlay (hotkey or the button on the Overlay page); the capture runs only while it is shown.'
    case 'no-game':
      return 'Start a game from your library. The capture starts by itself and follows the game.'
    case 'safe-mode':
      return 'Start the app normally: safe mode keeps the admin helper off.'
    case 'helper-missing':
      return 'Set up the admin helper in Settings. PresentMon needs administrator rights to read Windows frame events.'
    case 'helper-waiting':
      return 'The helper is starting. If this stays, open Settings and check the helper.'
    case 'helper-error':
      return 'Open Settings and restart or set up the admin helper again.'
    case 'launch-failed':
      return 'Read the reason above, then check the "FPS capture (PresentMon)" row of the Doctor. Hiding and showing the overlay tries again.'
    case 'exited':
      return 'Press "Test FPS capture" while the game is on screen, and read the capture log for what PresentMon printed. Hiding and showing the overlay starts it again.'
    case 'stalled':
      return 'Frames arrived and then stopped: the game is paused, minimised, on a loading screen or closed. They come back when it draws again.'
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
    const t = (lines[i] ?? '').trim()
    if (t !== '') return t
  }
  return null
}

function hintForPresentMonMessage(text: string): string {
  if (/elevated|administrator|access is denied|access denied|privilege/i.test(text)) {
    return 'PresentMon needs administrator rights. Set the admin helper up again in Settings (the helper must show "elevated").'
  }
  if (/already running|trace session|session/i.test(text)) {
    return 'Another trace session is in the way. Close other frame-capture tools (another PresentMon, CapFrameX, FrameView), or restart the helper from Settings.'
  }
  return 'Read the capture log for what PresentMon printed, then close other frame-capture tools and run the test again.'
}

/**
 * The result of a test capture in words. `gameStillRunning` is the app's own check after the
 * test: a game that closed during the five seconds is reported as that, not as "no frames".
 */
export function shapeTestResult(raw: FpsTestRaw, gameStillRunning: boolean): FpsTestResult {
  const s = raw.stats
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
    const why = raw.startError ?? 'it did not start'
    return {
      ...base,
      verdict: 'not-started',
      summary: `PresentMon did not start: ${why}`,
      todo: 'The admin helper could not run PresentMon (see the reason above). Set the helper up again in Settings and check the "FPS capture (PresentMon)" row of the Doctor.'
    }
  }
  if (raw.endedEarly) {
    return {
      ...base,
      verdict: 'exited',
      summary: `PresentMon started and then ended by itself after ${s.rows} frames (exit code ${raw.exitCode ?? 'none'})${lastErr ? `: ${lastErr}` : '.'}`,
      todo: hintForPresentMonMessage(lastErr ?? '')
    }
  }
  if (!gameStillRunning) {
    return {
      ...base,
      verdict: 'game-exited',
      summary: `${raw.exe} closed during the test, so the result says nothing about FPS capture.`,
      todo: 'Run the test again while the game is running.'
    }
  }
  if (s.rows === 0) {
    return {
      ...base,
      verdict: 'no-rows',
      summary: `PresentMon was running${s.process?.pid ? ` (PID ${s.process.pid})` : ''} for ${raw.seconds} s but Windows delivered no present events: 0 frames from any program (${s.bytes} bytes of output, CSV header ${s.headerSeen ? 'received' : 'not received'}${s.process ? `, first output ${s.process.firstByteMs === null ? 'never' : `after ${Math.round(s.process.firstByteMs)} ms`}` : ''}).`,
      todo:
        'Make sure the game is past its launcher and loading screen and is drawing frames, then test again. If it stays at 0 while the game is on screen, close other frame-capture tools and read the capture log.'
    }
  }
  if (s.matchedRows === 0) {
    const list = describeApps(s.apps)
    return {
      ...base,
      verdict: 'no-match',
      summary: `PresentMon saw ${s.rows} frames from: ${list}. None came from ${raw.exe} or from a program it started.`,
      todo: `If the game's real program is in that list, edit the game in your library and use that program's name: ${raw.exe} may be a launcher or a stub that this app could not follow (it follows a program only when ${raw.exe} itself started it). If it is not in the list, the game was not presenting during the test.`
    }
  }
  if (s.usableFrames === 0 || raw.avgFps === null) {
    return {
      ...base,
      verdict: 'no-usable',
      summary: `PresentMon reported ${s.matchedRows} frames for ${raw.exe}, but none had a usable frame time.`,
      todo: 'Save a diagnostics report and send it with the capture log.'
    }
  }
  const child = s.followed?.[0]
  return {
    ...base,
    verdict: 'ok',
    summary: `FPS capture works: ${s.usableFrames} frames from ${child ? `${child.name} (started by ${raw.exe})` : raw.exe} in ${raw.seconds} s, about ${Math.round(raw.avgFps)} FPS on average.`,
    todo: 'Nothing to do. If the overlay still says it has no FPS, hide and show the overlay to start the live capture again.'
  }
}
