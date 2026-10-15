/**
 * The shapes the FPS capture diagnostics share between the admin helper, the main process and
 * the pages. Data only, no runtime code, so the renderer bundle stays free of Node modules.
 */

/** One program PresentMon reported frames for, and how many CSV rows it had. */
export interface FpsAppSeen {
  name: string
  rows: number
}

/** A program that is not the library's exe but descends from it, and whose frames count as the game's. */
export interface FpsFollowed {
  pid: number
  name: string
  /** Name of the listed program it descends from (the library's exe). */
  parentName: string
  rows: number
}

/** The PresentMon process itself, as the helper saw it. */
export interface FpsProcessInfo {
  /** PID of PresentMon.exe; null when it never started. */
  pid: number | null
  /** Still running (false once it exited or failed to start). */
  alive: boolean
  exitCode: number | null
  /** The signal that ended it, if any. */
  signal: string | null
  /** Milliseconds from the start to the first byte of its output; null while there is none. */
  firstByteMs: number | null
  /** Milliseconds since the capture object was created. */
  ageMs: number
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
  /** The PresentMon process (absent from a helper that predates this). */
  process?: FpsProcessInfo
  /** Child programs of the watched game whose frames were counted as the game's (absent from a helper that predates this). */
  followed?: FpsFollowed[]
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

/** What is true of the stats overlay window itself, read from the window (not from the app's own state). */
export interface OverlayWindowState {
  /** The window object exists (it is created the first time the overlay is shown). */
  exists: boolean
  /** The app's state says the overlay is shown. */
  wanted: boolean
  /** What Windows says; null without a window. */
  isVisible: boolean | null
  bounds: { x: number; y: number; width: number; height: number } | null
  /** The display the window is on; null when it is on none of them. */
  display: string | null
  onScreen: boolean | null
  /** Times the always-on-top level was asserted again, and times a hidden window had to be shown again. */
  reasserts: number
  repaired: number
  /**
   * Windows reports the game in front as a full-screen Direct3D program, so the overlay may not be
   * drawn over it (a hint: some borderless games report this too). Absent when not.
   */
  exclusiveNotice?: string
  /** The whole thing in one sentence. */
  summary: string
}

/** Everything the diagnostics panel shows. */
export interface FpsDiagState {
  diagnosis: FpsDiagnosis
  /** The rolling capture log, oldest first (at most 200 lines). */
  log: string[]
  /** Whether the test button can be used, and why not. */
  test: { allowed: boolean; reason: string | null }
  /** The overlay window's real state (set by the app, which owns the window). */
  overlayWindow?: OverlayWindowState
  /** One line per running library game whose listed program started the program that draws the game and that is not in the library. */
  libraryHints?: string[]
}
