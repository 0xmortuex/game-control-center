/**
 * Plain data shapes shared by the main process and the renderer.
 * No runtime code here, so the renderer bundle stays free of Node modules.
 */
import type { GamePreset } from './preset-schema'
import type { GameChildView } from './game-tree'
import type { CrosshairStatus, GammaPresetId } from './schemas'
import type { ThrottleSensor } from './throttle' // throttle

export interface ProcessInfo {
  pid: number
  name: string
}

export interface ProcessGroup {
  name: string
  pids: number[]
}

export interface PowerPlan {
  guid: string
  name: string
  active: boolean
}

export interface AppAction {
  name: string
  pids: number[]
}

export interface PowerPlanChange {
  fromGuid: string
  fromName: string
  toGuid: string
  toName: string
}

export interface BoostPlan {
  gameId: string
  gameName: string
  gameExe: string
  gamePids: number[]
  close: AppAction[]
  suspend: AppAction[]
  /** Configured apps that are not running right now (nothing to do for them). */
  notRunning: string[]
  priority: {
    pids: number[]
    to: 'high'
    /** Which program each PID is, and which listed program started it (null for the listed program itself). Absent in older plans. */
    targets?: { pid: number; name: string; startedBy: string | null }[]
  } | null
  powerPlan: PowerPlanChange | null
  relaunchClosed: boolean
  warnings: string[]
}

export interface RestoreResult {
  errors: string[]
  notes: string[]
}

export interface PingSample {
  at: number
  /** Round-trip time in ms, or null when the echo was lost. */
  ms: number | null
}

export interface PingStats {
  last: number | null
  avg: number | null
  min: number | null
  max: number | null
  /** Mean absolute difference between consecutive successful samples. */
  jitter: number | null
  /** 0..100 */
  lossPercent: number
  count: number
}

export interface Metric {
  value: number | null
  /** Why value is null: a full plain sentence (shown on the Overlay page and in tooltips). */
  unavailable: string | null
  /** The same reason in a few words, for the small overlay card. */
  short?: string
  /** A caveat that goes with a value that IS shown (e.g. an older, less exact way of reading it). */
  note?: string
}

export interface SensorReading {
  cpuLoad: Metric
  cpuTemp: Metric
  gpuLoad: Metric
  gpuTemp: Metric
  // bottleneck: begin (Bottleneck coach; absent on readers that do not provide them)
  /** Busiest logical processor, percent. */
  cpuMaxCore?: Metric
  /** Total disk activity, percent. */
  diskBusy?: Metric
  /** GPU core clock and its maximum, MHz (nvidia-smi). */
  gpuClock?: Metric
  gpuClockMax?: Metric
  // bottleneck: end
  // throttle: begin
  /** Throttle reasons, power limit and AC/battery for the Throttle view. */
  throttle?: ThrottleSensor
  // throttle: end
}

export type DnsPresetId = 'cloudflare' | 'google' | 'quad9' | 'isp'

export interface AdapterDns {
  interfaceIndex: number
  alias: string
  description: string
  servers: string[]
  isStatic: boolean
}

export interface LogLine {
  at: number
  stream: 'stdout' | 'stderr' | 'app'
  text: string
}

export type HelperState = 'safe-mode' | 'not-installed' | 'installed' | 'starting' | 'connected' | 'error'

export interface HelperStatus {
  state: HelperState
  message: string | null
  elevated: boolean | null
  presentMon: string | null
}

export type BypassState = 'stopped' | 'starting' | 'running' | 'external' | 'stopping' | 'error'

export interface BypassStatus {
  state: BypassState
  profileId: string | null
  pid: number | null
  startedAt: string | null
  /** winws.exe processes the app did not start (e.g. the owner's scheduled task). */
  externalPids: number[]
  /** Game exe that auto-started the current run. */
  autoStartedFor: string | null
  message: string | null
}

export interface BoostStatus {
  active: { gameId: string; gameName: string; startedAt: string; errors: string[] } | null
  last: { at: string; gameName: string; errors: string[]; notes: string[] } | null
  /** A game started whose boost waits for the owner to review the preview. */
  pendingGameId: string | null
}

export interface GammaStatusView {
  active: GammaPresetId
  restoredOnStartup: boolean
  error: string | null
}

export interface OverlayStatus {
  visible: boolean
  fps: 'presentmon' | 'unavailable'
  fpsNote: string
}

export interface HotkeyStatus {
  overlay: string | null
  gamma: string | null
  crosshair: string | null
}

export interface RunningGame {
  gameId: string
  name: string
  exe: string
  pids: number[]
  /** The program name is shared or generic and was accepted only because it runs inside the game's own folder. Nothing is applied automatically for it. */
  weak?: boolean
  /** Programs this one started that are the ones actually playing (a launcher or stub in the library). Absent when there are none or they were not read. */
  children?: GameChildView[]
}

export interface AppStatus {
  safeMode: boolean
  helper: HelperStatus
  bypass: BypassStatus
  boost: BoostStatus
  gamma: GammaStatusView
  overlay: OverlayStatus
  /** The crosshair overlay window (separate from the stats overlay). */
  crosshair: CrosshairStatus
  /** Hotkey problems, e.g. "taken by another app". null = registered fine. */
  hotkeys: HotkeyStatus
  runningGames: RunningGame[]
  dnsSnapshotAt: string | null
  /** Last background error (process watcher etc.), shown on the dashboard. */
  lastError: string | null
}

export interface AppInfo {
  appName: string
  version: string
  safeMode: boolean
  dataDir: string
  isDev: boolean
}

export interface NetworkTargetData {
  id: string
  label: string
  host: string
  samples: PingSample[]
  stats: PingStats
}

export interface OverlayMetrics {
  at: number
  /** Average FPS over the last second. */
  fps: Metric
  /** FPS of the slowest 1% / 0.1% of the frames of the last minute. */
  fpsLow1: Metric
  fpsLow01: Metric
  /** Which process the frames come from ("game.exe, PID 1234"), null when there are none. */
  fpsSource: string | null
  ping: { label: string; ms: number | null } | null
  sensors: SensorReading
  /** Frame times (ms, oldest first) of the game's own swap chain since the previous push, for the frame-time graph. Absent while there are none. */
  frametimesMs?: number[]
}

/** Editing commands the renderer may ask the main process to run on the focused field. */
export const EDIT_COMMANDS = ['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll'] as const
export type EditCommand = (typeof EDIT_COMMANDS)[number]

// ---- game library -----------------------------------------------------------

export type LauncherId = 'steam' | 'epic' | 'riot' | 'battle-net' | 'ea' | 'ubisoft' | 'roblox' | 'minecraft'

export type DetectionMethod = 'steam-app-id' | 'steam-install-folder' | 'epic-manifest' | 'install-folder' | 'roblox-versions' | 'minecraft-launcher'

/** A library game found installed on this PC (read from launcher manifests and standard folders only). */
export interface DetectedGame {
  presetId: string
  launcher: LauncherId
  /** Full path of the game's install folder. */
  installDir: string
  matchedBy: DetectionMethod
  /** The name found on disk (manifest name or folder name), shown so the owner can see what was matched. */
  foundAs: string
  /** A program name the launcher manifest gives (Epic LaunchExecutable). Only a hint: it is never used without confirmation. */
  exeHint: string | null
}

export interface LauncherReport {
  launcher: LauncherId
  found: boolean
  /** Plain-words detail: where it looked, how many games it saw. */
  detail: string
}

/** An installed Steam app that no preset matches and that does not look like a tool or runtime. */
export interface UnmatchedSteamApp {
  appId: number
  name: string
  /** Full path of the app's install folder. */
  installDir: string
}

export interface DetectionResult {
  at: string
  steam: {
    path: string | null
    source: 'registry' | 'default' | 'none'
    libraries: string[]
    installedApps: number
    /** Installed apps left out of the "no preset yet" list because they look like a tool, runtime or extra. */
    skippedNonGames: number
  }
  launchers: LauncherReport[]
  games: DetectedGame[]
  /** Installed Steam apps without a preset ("Installed, no preset yet"). */
  unmatchedSteamApps: UnmatchedSteamApp[]
  /** Things that went wrong while reading (unreadable manifest, ...). Never hidden. */
  problems: string[]
}

/** A program file found in a game's install folder. */
export interface ExeCandidate {
  name: string
  /** Path relative to the install folder. */
  relPath: string
  sizeBytes: number
  /** True when the name equals one of the preset's listed program names (verified or not). */
  listedByPreset: boolean
}

export interface PresetLoadProblem {
  file: string
  reason: string
}

export interface LibrarySnapshot {
  presets: GamePreset[]
  /** Files that were skipped because they are not valid presets. */
  skipped: PresetLoadProblem[]
  /** Set when index.json disagrees with the files that were found. */
  indexNote: string | null
  presetsDir: string
}

export interface AddPingTargetsResult {
  added: string[]
  skipped: { host: string; reason: string }[]
}
