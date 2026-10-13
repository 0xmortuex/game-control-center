/**
 * The shapes the FPS capture diagnostics share between the admin helper, the main process and
 * the pages. Data only, no runtime code, so the renderer bundle stays free of Node modules.
 */

/** One program PresentMon reported frames for, and how many CSV rows it had. */
export interface FpsAppSeen {
  name: string
  rows: number
}

/**
 * What the helper counted on PresentMon's output since the capture started. Counted on every
 * row of the CSV, before the rows of other programs are thrown away.
 */
export interface FpsCaptureStats {
  /** Data rows (frames) of any program. */
  rows: number
  /** Bytes PresentMon wrote to stdout. */
  bytes: number
  /** The CSV header line (the one that names the Application column) was received. */
  headerSeen: boolean
  /** Rows that belong to the game (by program name or by PID). */
  matchedRows: number
  /** Matched rows that carried a usable frame time (not NA, not zero). */
  usableFrames: number
  /** The programs with the most rows, most first. */
  apps: FpsAppSeen[]
  /** Rows of programs that did not fit in `apps`. */
  appsOther: number
}

export const EMPTY_CAPTURE_STATS: FpsCaptureStats = { rows: 0, bytes: 0, headerSeen: false, matchedRows: 0, usableFrames: 0, apps: [], appsOther: 0 }

/** Where a capture is, in the order a person would check things. */
export type FpsStage =
  | 'hidden'
  | 'no-game'
  | 'safe-mode'
  | 'helper-missing'
  | 'helper-waiting'
  | 'helper-error'
  | 'launch-failed'
  | 'starting'
  | 'exited'
  | 'no-rows'
  | 'no-match'
  | 'no-usable'
  | 'stalled'
  | 'ok'

export interface FpsDiagnosis {
  stage: FpsStage
  /** One sentence, the same words the overlay's tooltip uses. */
  headline: string
  /** Facts behind it, one per line (program watched, seconds, rows, programs seen). */
  details: string[]
  /** What to try, or null when nothing needs doing. */
  todo: string | null
}

/** What the helper measured in a test capture. The app turns it into an FpsTestResult. */
export interface FpsTestRaw {
  exe: string
  targetPid: number
  seconds: number
  /** The PresentMon process was started. */
  spawned: boolean
  startError: string | null
  /** PresentMon ended by itself before the test window was over; its exit code. */
  endedEarly: boolean
  exitCode: number | null
  /** The last few lines PresentMon wrote to stderr. */
  stderr: string[]
  /** Lines on stdout before the CSV header (warnings), at most a few. */
  preamble: string[]
  stats: FpsCaptureStats
  avgFps: number | null
}

export type FpsTestVerdict = 'ok' | 'not-started' | 'exited' | 'no-rows' | 'no-match' | 'no-usable' | 'game-exited'

export interface FpsTestResult {
  verdict: FpsTestVerdict
  exe: string
  seconds: number
  /** PresentMon started? */
  started: boolean
  /** Exit code when it ended by itself, null when it was still running when the test stopped it. */
  exitCode: number | null
  rows: number
  bytes: number
  frames: number
  avgFps: number | null
  apps: FpsAppSeen[]
  stderr: string[]
  /** The verdict in a sentence. */
  summary: string
  /** What to try. */
  todo: string
}

/** Everything the diagnostics panel shows. */
export interface FpsDiagState {
  diagnosis: FpsDiagnosis
  /** The rolling capture log, oldest first (at most 200 lines). */
  log: string[]
  /** Whether the test button can be used, and why not. */
  test: { allowed: boolean; reason: string | null }
}
