/* eslint-disable @typescript-eslint/no-invalid-void-type -- `void` here means "this call returns nothing", which is what the rule wants for return positions. */
/**
 * The IPC contract. The preload exposes exactly these channels; the main
 * process registers exactly these handlers and validates every argument
 * (see src/main/ipc.ts). No zod here: the preload must stay tiny.
 */
import type { PresetSelection } from './library'
import type { Language } from './i18n/types'
// mic: begin
import type { MicAppOptionsPatch, MicConflict, MicImportResult, MicMeters, MicPresetName, MicSettingsPatch, MicSnapshot } from './mic'
// mic: end
import type { MicTestResult } from './audio-test' // audio: import
import type { MixerRestoreOutcome, MixerRuleEntry, MixerSnapshot } from './mixer' // mixer: import
import type { AppData, BypassProfile, CrosshairSpec, DisplayInfo, GameProfile, GammaPresetId, GammaSettings, SettingsPatch, UserCrosshair } from './schemas'
// zapret: begin
import type {
  AutostartStatus,
  ConfirmedFile,
  HostlistEditResult,
  HostlistOp,
  HostlistOverview,
  HostlistUndoResult,
  HostlistView,
  ImportPlan,
  ImportResult,
  LegacyReport,
  VerifyReport,
  ZapretOverview
} from './zapret'
// zapret: end
// doctor: begin (imports)
import type { BackupExportResult, BackupRestoreResult, DiagnosticsResult, DoctorReport, RestorePreview } from './doctor'
import type { HealthReport } from './health' // health
import type { FpsDiagState, FpsTestResult } from './fps-diag'
// doctor: end (imports)
// netq: begin (imports)
import type { DnsBenchResult, NetDoctorReport, NetqGameServer, NetqSettings, NetqSnapshot, NetqTargetInput } from './netq'
import type { WifiSnapshot } from './wifi' // wifi
// netq: end (imports)
// isp: begin (imports)
import type { IspReportOptions, IspReportResult, IspSnapshot, RouteRequest, RouteResult } from './isp'
// isp: end (imports)
// sessions: begin
import type { QuickActionId, QuickOwnId, QuickState } from './quick-actions'
import type { SessionsSnapshot } from './sessions'
import type { RegressionReport } from './regression' // regress
import type { Forecast } from './forecast' // forecast
// sessions: end
import type { DiaryEdit, DiaryExportRequest, DiarySnapshot } from './diary' // diary
// voice: begin
import type { VoicePatch, VoiceState } from './voice'
// voice: end
import type { SceneApplyResult, SceneBinding, SceneInput, SceneLeaveResult, ScenePreview, ScenesState } from './scenes' // scenes
import type { CardInclude, CardMade, CardPrepared, CardUserInput, CardImportResult, StoredCard } from './runcard' // runcard
import type { CoachPreview, CoachResult, CoachStatus, CoachSubject } from './coach' // coach
import type { RuleQuestionId, StorageAskResult, StorageAnswer, StoragePreview, StorageStatus } from './storage-chat' // storagechat
// lag: begin (imports)
import type { LagExportRequest, LagExportResult, LagLive, LagNeighbourhood, LagNeighbourhoodRequest, LagSettings } from './lag'
// lag: end (imports)
// guide: begin (imports)
import type { GuidePatch, GuideState } from './guide'
// guide: end (imports)
// boost2: begin (imports)
import type { AdvancedPlan, Boost2Snapshot, CompareSnapshot, ConfigPatch } from './boost2'
import type { QuickSnapshot } from './quicktest' // quick
// boost2: end (imports)
// tune: begin (imports)
import type { TuneGamePatch, TuneOverride, TuneSnapshot } from './autotune'
// tune: end (imports)
// sounds: begin
import type { SoundpadCommand, SoundpadState } from './soundpad'
import type { AddOptions, AddSoundsResult, CategoryPatch, ImportFolderResult, PlayInCategory, SoundPatch, SoundPeaks, SoundsOutputs, SoundsSettingsPatch, SoundsSnapshot } from './sounds'
// sounds: end
import type {
  AdapterDns,
  AddPingTargetsResult,
  AppInfo,
  AppStatus,
  BoostPlan,
  DetectionResult,
  DnsPresetId,
  EditCommand,
  ExeCandidate,
  LibrarySnapshot,
  LogLine,
  NetworkTargetData,
  OverlayMetrics,
  PowerPlan,
  ProcessGroup,
  RestoreResult
} from './types'

// extras: begin (types)
import type { DisplayState, NotificationsSnapshot, StartupList } from './extras'

export interface ExtrasInvokeMap {
  /** Start-up entries (registry Run keys, Startup folders) with enabled state and the undo list. Reads only. */
  'startup:list': { args: []; result: StartupList }
  /** Turn one entry on or off by writing its StartupApproved bytes (the same way Task Manager does). Never deletes anything. */
  'startup:set': { args: [string, boolean]; result: StartupList }
  /** Put back the bytes a recorded change replaced. */
  'startup:undo': { args: [string]; result: StartupList }
  /** The primary display's mode, the refresh rates it offers, and each game's choice. Reads only. */
  'display:get': { args: []; result: DisplayState }
  /** Choose the refresh rate (Hz) a game runs at, or null to leave the display alone. Refuses a rate the display does not list. */
  'display:setGame': { args: [string, number | null]; result: DisplayState }
  'notifications:get': { args: []; result: NotificationsSnapshot }
  /** One notice by id, or all of them (null). */
  'notifications:markRead': { args: [string | null]; result: NotificationsSnapshot }
  'notifications:clear': { args: []; result: NotificationsSnapshot }
  /** notifications.json could not be read: move it aside (never deleted) and start empty. */
  'notifications:resetBroken': { args: []; result: NotificationsSnapshot }
}

export const EXTRAS_INVOKE_CHANNELS = [
  'startup:list',
  'startup:set',
  'startup:undo',
  'display:get',
  'display:setGame',
  'notifications:get',
  'notifications:markRead',
  'notifications:clear',
  'notifications:resetBroken'
] as const satisfies readonly (keyof ExtrasInvokeMap)[]
export type ExtrasChannel = (typeof EXTRAS_INVOKE_CHANNELS)[number]
// extras: end (types)

// acgate: begin (types)
import type { AcTable, DriverScanResult, GateFeature } from './acgate'

export interface AcgateInvokeMap {
  /** The bundled anti-cheat table (versioned, with review dates). Reads only. */
  'acgate:table': { args: []; result: AcTable }
  /** The risky-driver scan: installed drivers, running tools and three Windows settings. Reads only; nothing is loaded, stopped or elevated. */
  'acgate:scanDrivers': { args: []; result: DriverScanResult }
  /** The one click of the warning: skip what the anti-cheat documents as risky for the rest of this run. Resolves to what was skipped. */
  'acgate:skipSession': { args: [string]; result: GateFeature[] }
}

export const ACGATE_INVOKE_CHANNELS = ['acgate:table', 'acgate:scanDrivers', 'acgate:skipSession'] as const satisfies readonly (keyof AcgateInvokeMap)[]
export type AcgateChannel = (typeof ACGATE_INVOKE_CHANNELS)[number]
// acgate: end (types)

// setup: begin (types)
import type { SetupChecksReport } from './setup-checks'

export interface SetupInvokeMap {
  /** The Boost page's setup checks: the last report, or a first read. Reads only; nothing on the PC is changed. */
  'setup:checks': { args: []; result: SetupChecksReport }
  /** Read the setup checks again now. Reads only. */
  'setup:checksRefresh': { args: []; result: SetupChecksReport }
}

export const SETUP_INVOKE_CHANNELS = ['setup:checks', 'setup:checksRefresh'] as const satisfies readonly (keyof SetupInvokeMap)[]
export type SetupChannel = (typeof SETUP_INVOKE_CHANNELS)[number]
// setup: end (types)

// conductor: begin (types)
import type { RunSheet } from './conductor'

export interface ConductorInvokeMap {
  /** The run sheet of a game: what happens when it starts and ends and why (a dry run; nothing is changed). */
  'conductor:sheet': { args: [string]; result: RunSheet }
  /** Switch steps off and/or reorder the movable ones for one game. Resolves to the new sheet. */
  'conductor:set': { args: [string, { off?: string[]; order?: string[] }]; result: RunSheet }
  /** Forget the switched-off steps and the order for one game. */
  'conductor:reset': { args: [string]; result: RunSheet }
}

export const CONDUCTOR_INVOKE_CHANNELS = ['conductor:sheet', 'conductor:set', 'conductor:reset'] as const satisfies readonly (keyof ConductorInvokeMap)[]
export type ConductorChannel = (typeof CONDUCTOR_INVOKE_CHANNELS)[number]
// conductor: end (types)

// tools: begin (types)
import type {
  CleanCategoryId,
  CleanMode,
  CleanState,
  CleanFileList,
  CleanLogEntry,
  CleanResult,
  CleanScanResult,
  LargestFile,
  LauncherId,
  LauncherInfo,
  MemorySnapshot,
  SpaceDrive,
  SpaceSummary,
  SpaceView,
  ToolsProgress,
  TrimRequestItem,
  TrimResult
} from './tools'

export interface ToolsInvokeMap {
  'tools:launchers': { args: []; result: LauncherInfo[] }
  /** Start an installed tool by id (the path is found again in the main process, never sent). */
  'tools:launch': { args: [LauncherId]; result: void }
  'tools:cleanScan': { args: []; result: CleanScanResult }
  'tools:cleanCancel': { args: []; result: void }
  'tools:cleanFiles': { args: [string, CleanCategoryId]; result: CleanFileList }
  /** The running state (or the result of the last run) for a page that was opened mid-run. */
  'tools:cleanState': { args: []; result: CleanState }
  /** scan id, ticked categories, the count and bytes the confirmation dialog showed, and how to remove them. */
  'tools:cleanRun': { args: [string, CleanCategoryId[], number, number, CleanMode]; result: CleanResult }
  'tools:cleanLog': { args: []; result: CleanLogEntry[] }
  'tools:recycleEmpty': { args: []; result: { bytes: number; items: number } }
  'tools:spaceDrives': { args: []; result: SpaceDrive[] }
  'tools:spacePick': { args: []; result: string | null }
  'tools:spaceScan': { args: [string]; result: SpaceSummary }
  'tools:spaceView': { args: [number]; result: SpaceView }
  'tools:spaceLargest': { args: []; result: LargestFile[] }
  'tools:spaceTrash': { args: [number]; result: SpaceView }
  'tools:spaceReveal': { args: [number]; result: void }
  'tools:memory': { args: []; result: MemorySnapshot }
  'tools:trim': { args: [TrimRequestItem[]]; result: TrimResult }
}

export const TOOLS_INVOKE_CHANNELS = [
  'tools:launchers',
  'tools:launch',
  'tools:cleanScan',
  'tools:cleanCancel',
  'tools:cleanFiles',
  'tools:cleanState',
  'tools:cleanRun',
  'tools:cleanLog',
  'tools:recycleEmpty',
  'tools:spaceDrives',
  'tools:spacePick',
  'tools:spaceScan',
  'tools:spaceView',
  'tools:spaceLargest',
  'tools:spaceTrash',
  'tools:spaceReveal',
  'tools:memory',
  'tools:trim'
] as const satisfies readonly (keyof ToolsInvokeMap)[]
export type ToolsChannel = (typeof TOOLS_INVOKE_CHANNELS)[number]
// tools: end (types)

// doctor: begin (types)
export interface DoctorInvokeMap {
  /** Read-only health checks: PASS / WARN / FAIL with what to do. Nothing is fixed. */
  'doctor:run': { args: []; result: DoctorReport }
  /** Ask where to save and write one backup file of the app's own data files; null when cancelled. */
  'doctor:backupExport': { args: []; result: BackupExportResult | null }
  /** Ask for a backup file, check it completely and say what a restore would change; changes nothing. null when cancelled. */
  'doctor:backupPreview': { args: []; result: RestorePreview | null }
  /** Stage the previewed restore (the id the preview gave). It is applied at the next start, after a .bak of each file. */
  'doctor:backupApply': { args: [string]; result: BackupRestoreResult }
  /** Remove a staged restore that has not been applied yet. */
  'doctor:backupCancel': { args: []; result: void }
  /** Ask where to save and write a masked text report; null when cancelled. Never uploaded. */
  'doctor:diagnostics': { args: []; result: DiagnosticsResult | null }
  /** What the FPS capture is doing and why there is no number, with the capture log. Read only. */
  'doctor:fpsDiag': { args: []; result: FpsDiagState }
  /** A 5-second capture of the running game through the admin helper, and what it found. Raises with the reason when it cannot run. */
  'doctor:fpsTest': { args: []; result: FpsTestResult }
  // health: begin
  /** The hardware health items and trend. Reads Windows (read-only) at most once a day; otherwise returns the stored read. */
  'doctor:health': { args: []; result: HealthReport }
  /** Read the hardware health again now (not more than once a minute). Read-only. */
  'doctor:healthRefresh': { args: []; result: HealthReport }
  // health: end
}

export const DOCTOR_INVOKE_CHANNELS = [
  'doctor:run',
  'doctor:backupExport',
  'doctor:backupPreview',
  'doctor:backupApply',
  'doctor:backupCancel',
  'doctor:diagnostics',
  'doctor:fpsDiag',
  'doctor:fpsTest',
  'doctor:health', // health
  'doctor:healthRefresh' // health
] as const satisfies readonly (keyof DoctorInvokeMap)[]
export type DoctorChannel = (typeof DOCTOR_INVOKE_CHANNELS)[number]
// doctor: end (types)

// netq: begin (types)
export interface NetqInvokeMap {
  /** Targets, rolling-window stats and verdicts, and the user's list. */
  'netq:get': { args: []; result: NetqSnapshot }
  /** The Network page opened (true) or left (false); probing runs only while subscribed or while a game runs with the setting on. */
  'netq:subscribe': { args: [boolean]; result: NetqSnapshot }
  /** The game whose servers the page is editing: they are measured while the page is open even if it is not running. */
  'netq:focusGame': { args: [string | null]; result: NetqSnapshot }
  'netq:addTarget': { args: [NetqTargetInput]; result: NetqSnapshot }
  'netq:removeTarget': { args: [string]; result: NetqSnapshot }
  'netq:restoreTargets': { args: []; result: NetqSnapshot }
  'netq:setGameServers': { args: [string, NetqGameServer[]]; result: NetqSnapshot }
  'netq:settings': { args: [NetqSettings]; result: NetqSnapshot }
  /** Measures each DNS preset's servers from this PC. Changes nothing. */
  'netq:dnsBench': { args: []; result: DnsBenchResult }
  /** Read-only checks plus ranked advice. Applies nothing. */
  'netq:doctor': { args: []; result: NetDoctorReport }
  // wifi: begin
  /** The Wi-Fi shield's current picture (read-only; refreshed by the monitor loop, never by this call). */
  'netq:wifi': { args: []; result: WifiSnapshot }
  // wifi: end
}

export const NETQ_INVOKE_CHANNELS = [
  'netq:get',
  'netq:subscribe',
  'netq:focusGame',
  'netq:addTarget',
  'netq:removeTarget',
  'netq:restoreTargets',
  'netq:setGameServers',
  'netq:settings',
  'netq:dnsBench',
  'netq:doctor',
  'netq:wifi' // wifi
] as const satisfies readonly (keyof NetqInvokeMap)[]
export type NetqChannel = (typeof NETQ_INVOKE_CHANNELS)[number]
// netq: end (types)

// isp: begin (types)
export interface IspInvokeMap {
  /** The evidence log summary, the targets a route check can use and the last route results. */
  'isp:get': { args: []; result: IspSnapshot }
  /** How many days of evidence to keep (7, 14, 30, 60 or 90). */
  'isp:setRetention': { args: [number]; result: IspSnapshot }
  /** Delete every stored evidence window. */
  'isp:clear': { args: []; result: IspSnapshot }
  /** One tracert.exe (quick) or one pathping.exe (long, about 5 to 6 minutes). Read-only. */
  'isp:route': { args: [RouteRequest]; result: RouteResult }
  /** Stop a running route check; true when one was running. */
  'isp:routeCancel': { args: []; result: boolean }
  /** Build the report and write it where the Save dialog says; null when cancelled. */
  'isp:report': { args: [IspReportOptions]; result: IspReportResult | null }
}

export const ISP_INVOKE_CHANNELS = [
  'isp:get',
  'isp:setRetention',
  'isp:clear',
  'isp:route',
  'isp:routeCancel',
  'isp:report'
] as const satisfies readonly (keyof IspInvokeMap)[]
export type IspChannel = (typeof ISP_INVOKE_CHANNELS)[number]
// isp: end (types)

// restore: begin (types)
import type { PutBackPreview, RestoreSnapshot, ThreeWay, UndoBatchResult } from './restore'

export interface RestoreInvokeMap {
  /** The change journal, newest first. Reads only. */
  'restore:get': { args: []; result: RestoreSnapshot }
  /** before / now / after for one entry; reads the live value through the feature that made the change. */
  'restore:inspect': { args: [string]; result: ThreeWay }
  /** Undo these entries through the features that made them. The second argument is "restore anyway" for entries that changed since. */
  'restore:undo': { args: [string[], boolean]; result: UndoBatchResult }
  /** What "Put my PC back" would restore and what it cannot. Changes nothing. */
  'restore:previewPutBack': { args: []; result: PutBackPreview }
  /** Restore everything still applied that has not been changed by something else since. */
  'restore:putBack': { args: []; result: UndoBatchResult }
  /** Ask where to save and write the history as a masked text report; null when cancelled. */
  'restore:export': { args: []; result: DiagnosticsResult | null }
  /** journal.json could not be read: move it aside (never deleted) and start empty. */
  'restore:resetBroken': { args: []; result: RestoreSnapshot }
}

export const RESTORE_INVOKE_CHANNELS = [
  'restore:get',
  'restore:inspect',
  'restore:undo',
  'restore:previewPutBack',
  'restore:putBack',
  'restore:export',
  'restore:resetBroken'
] as const satisfies readonly (keyof RestoreInvokeMap)[]
export type RestoreChannel = (typeof RESTORE_INVOKE_CHANNELS)[number]
// restore: end (types)

// nlcontrol: begin (types)
import type { NlAssistState, NlResult, NlRunResult, NlUndoResult } from './nlcontrol'

export interface NlInvokeMap {
  /** Read a sentence and return a plan to confirm, a question, or the undo preview. Changes nothing. */
  'nl:interpret': { args: [string]; result: NlResult }
  /** Run the ticked steps of a shown plan (plan id, step numbers). Every step goes through the action's own validation and journal. */
  'nl:run': { args: [string, number[]]; result: NlRunResult }
  /** Take back the steps of one earlier run ("undo that"), through the restore points and the actions' own put-back. */
  'nl:undo': { args: [string]; result: NlUndoResult }
  /** The optional local model helper: which model is chosen and which exist. */
  'nl:assist': { args: []; result: NlAssistState }
  /** Choose a local model (null = rules only). */
  'nl:setModel': { args: [string | null]; result: NlAssistState }
  /** nlcontrol.json could not be read: move it aside (never deleted) and start empty. */
  'nl:resetBroken': { args: []; result: void }
}

export const NL_INVOKE_CHANNELS = ['nl:interpret', 'nl:run', 'nl:undo', 'nl:assist', 'nl:setModel', 'nl:resetBroken'] as const satisfies readonly (keyof NlInvokeMap)[]
export type NlChannel = (typeof NL_INVOKE_CHANNELS)[number]
// nlcontrol: end (types)

// blackbox: begin (types)
import type { BlackBoxEvents, BlackBoxQuery, BlackBoxSettingsPatch, BlackBoxSnapshot } from './blackbox'

export interface BlackboxInvokeMap {
  /** Settings and what is in the Black Box folder. Reads only. */
  'blackbox:get': { args: []; result: BlackBoxSnapshot }
  /** Switch it on or off, or change how long events are kept. */
  'blackbox:set': { args: [BlackBoxSettingsPatch]; result: BlackBoxSnapshot }
  /** Events newest first, for the Timeline. Reads only. */
  'blackbox:events': { args: [BlackBoxQuery]; result: BlackBoxEvents }
  /** Show the folder in Explorer. */
  'blackbox:openFolder': { args: []; result: void }
  /** Delete every event file (settings stay). */
  'blackbox:clear': { args: []; result: BlackBoxSnapshot }
  /** blackbox.json could not be read: move it aside (never deleted) and start with the defaults. */
  'blackbox:resetBroken': { args: []; result: BlackBoxSnapshot }
}

export const BLACKBOX_INVOKE_CHANNELS = [
  'blackbox:get',
  'blackbox:set',
  'blackbox:events',
  'blackbox:openFolder',
  'blackbox:clear',
  'blackbox:resetBroken'
] as const satisfies readonly (keyof BlackboxInvokeMap)[]
export type BlackboxChannel = (typeof BLACKBOX_INVOKE_CHANNELS)[number]
// blackbox: end (types)

// saferun: begin (types)
import type { PickedFile, SafeRunSnapshot, StartOptions } from './saferun'
import type { RunReportView } from './saferun-report'

export interface SaferunInvokeMap {
  /** Whether Windows Sandbox is available (cached), the kept runs and the run in progress. Reads only. */
  'saferun:get': { args: []; result: SafeRunSnapshot }
  /** Look for Windows Sandbox again (after the person turned it on). */
  'saferun:recheck': { args: []; result: SafeRunSnapshot }
  /** Ask which file to test; null when cancelled. Reads the file (hash, signature); never runs it. */
  'saferun:pick': { args: []; result: PickedFile | null }
  /** Start a run of the picked file. Refuses with a sentence when the sandbox is not available. */
  'saferun:start': { args: [StartOptions]; result: SafeRunSnapshot }
  /** Stop the run: closes only the sandbox this app opened and keeps what was recorded. */
  'saferun:cancel': { args: []; result: SafeRunSnapshot }
  'saferun:report': { args: [string]; result: RunReportView }
  /** Delete one run and its results folder. */
  'saferun:remove': { args: [string]; result: SafeRunSnapshot }
  /** Ask where to save a masked text report; the path, or null when cancelled. */
  'saferun:export': { args: [string]; result: string | null }
  /** saferun.json could not be read: move it aside (never deleted) and start empty. */
  'saferun:resetBroken': { args: []; result: SafeRunSnapshot }
}

export const SAFERUN_INVOKE_CHANNELS = [
  'saferun:get',
  'saferun:recheck',
  'saferun:pick',
  'saferun:start',
  'saferun:cancel',
  'saferun:report',
  'saferun:remove',
  'saferun:export',
  'saferun:resetBroken'
] as const satisfies readonly (keyof SaferunInvokeMap)[]
export type SaferunChannel = (typeof SAFERUN_INVOKE_CHANNELS)[number]
// saferun: end (types)

// battery: begin (types)
import type { BatterySettingsPatch, BatterySnapshot, TaskbarPayload } from './battery'

export interface BatteryInvokeMap {
  /** The headset's and the mouse's battery as last read, with their history. Reads only. */
  'battery:get': { args: []; result: BatterySnapshot }
  /** Ask the devices now. */
  'battery:refresh': { args: []; result: BatterySnapshot }
  'battery:set': { args: [BatterySettingsPatch]; result: BatterySnapshot }
  /** battery.json could not be read: move it aside (never deleted) and start empty. */
  'battery:resetBroken': { args: []; result: BatterySnapshot }
}

export const BATTERY_INVOKE_CHANNELS = ['battery:get', 'battery:refresh', 'battery:set', 'battery:resetBroken'] as const satisfies readonly (keyof BatteryInvokeMap)[]
export type BatteryChannel = (typeof BATTERY_INVOKE_CHANNELS)[number]
// battery: end (types)

// deps: begin (types)
import type { DepId, DepLink, DepStatus } from './deps'

export interface DepsInvokeMap {
  /** What the card shows now (no side effect, except that an imported Zapret download is tidied up). */
  'deps:status': { args: [DepId]; result: DepStatus }
  /** Download the pinned file, verify its SHA-256, unpack and verify again. Failures come back in the status. */
  'deps:download': { args: [DepId]; result: DepStatus }
  'deps:cancel': { args: [DepId]; result: DepStatus }
  /** VB-Cable: run its own installer elevated (one UAC prompt). */
  'deps:install': { args: [DepId]; result: DepStatus }
  /** Look for the dependency again (VB-Cable: its audio devices). */
  'deps:recheck': { args: [DepId]; result: DepStatus }
  /** Open one of the manifest's addresses for that dependency (never a free URL). */
  'deps:open': { args: [DepId, DepLink]; result: void }
}

export const DEPS_INVOKE_CHANNELS = ['deps:status', 'deps:download', 'deps:cancel', 'deps:install', 'deps:recheck', 'deps:open'] as const satisfies readonly (keyof DepsInvokeMap)[]
export type DepsChannel = (typeof DEPS_INVOKE_CHANNELS)[number]
// deps: end (types)

export interface InvokeMap extends ToolsInvokeMap, DoctorInvokeMap, NetqInvokeMap, IspInvokeMap, ExtrasInvokeMap, RestoreInvokeMap, AcgateInvokeMap, SetupInvokeMap, ConductorInvokeMap, BlackboxInvokeMap, NlInvokeMap, SaferunInvokeMap, BatteryInvokeMap, DepsInvokeMap { // blackbox (conductor, nl, battery)
  'app:info': { args: []; result: AppInfo }
  /** The language the app is shown in now (the setting, or the Windows display language when there is none). */
  'i18n:get': { args: []; result: Language }
  'window:minimize': { args: []; result: void }
  'window:toggleMaximize': { args: []; result: void }
  'window:hide': { args: []; result: void }
  'data:get': { args: []; result: AppData }
  'status:get': { args: []; result: AppStatus }
  'settings:update': { args: [SettingsPatch]; result: AppData }
  'games:save': { args: [GameProfile]; result: AppData }
  'games:delete': { args: [string]; result: AppData }
  'bypass:saveProfile': { args: [BypassProfile]; result: AppData }
  'bypass:deleteProfile': { args: [string]; result: AppData }
  'bypass:addRobloxPreset': { args: []; result: AppData }
  /** Read the winws arguments out of a .bat file in the Zapret folder (e.g. roblox.bat). */
  'bypass:readBat': { args: [string]; result: string[] }
  'bypass:start': { args: [string]; result: void }
  'bypass:stop': { args: []; result: void }
  'bypass:logs': { args: []; result: LogLine[] }
  'helper:install': { args: []; result: void }
  'helper:uninstall': { args: []; result: void }
  'helper:connect': { args: []; result: void }
  /** Opens helper.log in the default text editor (a fixed path; no argument). */
  'helper:openLog': { args: []; result: void }
  /** Run an editing command on the focused field of the app window (the Ctrl+V/C/X/A/Z/Y shortcuts). */
  'edit:run': { args: [EditCommand]; result: void }
  'processes:list': { args: []; result: ProcessGroup[] }
  'boost:preview': { args: [string]; result: BoostPlan }
  'boost:apply': { args: [string]; result: void }
  'boost:restore': { args: []; result: RestoreResult }
  'boost:dismiss': { args: []; result: void }
  'network:subscribe': { args: [boolean]; result: NetworkTargetData[] }
  'network:dns': { args: []; result: AdapterDns[] }
  'network:setDns': { args: [number, DnsPresetId]; result: void }
  'network:restoreDns': { args: []; result: void }
  'power:plans': { args: []; result: PowerPlan[] }
  'gamma:apply': { args: [GammaPresetId]; result: void }
  'gamma:saveCustom': { args: [GammaSettings]; result: AppData }
  'overlay:toggle': { args: []; result: void }
  /** The crosshair overlay: show the default crosshair, or hide it (same as the hotkey). */
  'crosshair:toggle': { args: []; result: void }
  /** Show a stock or saved crosshair on the screen by id (manual; it stays until hidden). */
  'crosshair:show': { args: [string]; result: void }
  /** Show an unsaved design on the screen (the designer's "Show on screen"). */
  'crosshair:preview': { args: [CrosshairSpec]; result: void }
  'crosshair:hide': { args: []; result: void }
  /** Save a new crosshair or replace the one with the same id (rename, duplicate, undo of a delete). */
  'crosshair:save': { args: [UserCrosshair]; result: AppData }
  'crosshair:delete': { args: [string]; result: AppData }
  'crosshair:displays': { args: []; result: DisplayInfo[] }
  /** Share code (GCC-XH1-...) for a design. */
  'crosshair:encode': { args: [CrosshairSpec]; result: string }
  /** Read pasted text: a share code or an exported file's JSON. Raises a sentence on bad input. */
  'crosshair:decode': { args: [string]; result: { name: string; spec: CrosshairSpec } }
  /** Put text on the clipboard (the renderer has no clipboard permission). */
  'crosshair:copy': { args: [string]; result: void }
  /** Ask where to save and write a crosshair file; resolves to the path, or null when cancelled. */
  'crosshair:exportFile': { args: [string, CrosshairSpec]; result: string | null }
  /** Ask for a crosshair file and read it; resolves to null when cancelled. */
  'crosshair:importFile': { args: []; result: { name: string; spec: CrosshairSpec } | null }
  /** The shipped game presets, validated at startup, plus the files that were skipped and why. */
  'library:get': { args: []; result: LibrarySnapshot }
  /** Read-only scan of launcher manifests and standard install folders. No network. */
  'library:detect': { args: []; result: DetectionResult }
  /** Program files in the install folder found by the last detection (for confirming the game's program). */
  'library:candidates': { args: [string]; result: ExeCandidate[] }
  /** Program files in the install folder of an installed Steam app that has no preset. */
  'library:unmatchedCandidates': { args: [number]; result: ExeCandidate[] }
  /** Create a basic profile (the general options only, all unticked) for an installed Steam app that has no preset: app id, program name, profile name. */
  'library:createBasicProfile': { args: [number, string, string]; result: AppData }
  'library:confirmExe': { args: [string, string]; result: AppData }
  'library:clearExe': { args: [string]; result: AppData }
  /** Turn the ticked choices into a normal game profile. Nothing is applied by this. */
  'library:createProfile': { args: [PresetSelection]; result: AppData }
  'library:addPingTargets': { args: [string, string[]]; result: { data: AppData; result: AddPingTargetsResult } }
  /** Open one Windows Settings page (ms-settings:<page> only). */
  'library:openSettingsPage': { args: [string]; result: void }
  /** Open a source link a preset cites, in the default browser (https only). */
  'library:openSource': { args: [string]; result: void }
  // mic: begin
  /** Page opened (true) or closed (false). Meters are only sent while subscribed. Returns the state. */
  'mic:subscribe': { args: [boolean]; result: MicSnapshot }
  'mic:start': { args: []; result: void }
  'mic:stop': { args: []; result: void }
  'mic:preset': { args: [MicPresetName]; result: void }
  'mic:set': { args: [MicSettingsPatch]; result: void }
  'mic:monitor': { args: [boolean]; result: void }
  'mic:refreshDevices': { args: []; result: void }
  'mic:checkConflict': { args: []; result: MicConflict }
  'mic:saveApp': { args: [MicAppOptionsPatch]; result: MicSnapshot }
  /** Read a micboost settings.json (null = the last or default path) and store it in mic.json. Never writes to micboost's files. */
  'mic:import': { args: [string | null]; result: MicImportResult }
  /** Native open-file dialog for the import file or the engine exe. */
  'mic:browse': { args: ['import' | 'engine']; result: string | null },
  // mic: end
  // audio: begin
  /** "Test my mic": about five seconds of the engine's level meters, read into a plain verdict. Nothing is recorded. */
  'audio:testMic': { args: []; result: MicTestResult }
  // audio: end
  // mixer: begin
  /** The apps making sound now (read-only), the rules and what is still changed. */
  'mixer:snapshot': { args: []; result: MixerSnapshot }
  /** One program's volume (0 to 100) and/or mute, all of its sessions. Never the system volume. */
  'mixer:setApp': { args: [{ exe: string; volume?: number; muted?: boolean }]; result: MixerSnapshot }
  /** A game's rule (null removes it). */
  'mixer:saveRule': { args: [{ gameId: string; entries: MixerRuleEntry[] | null }]; result: MixerSnapshot }
  /** "Restore my volumes": everything this app changed goes back exactly. */
  'mixer:restoreAll': { args: []; result: MixerRestoreOutcome }
  // mixer: end
  // zapret: begin
  /** The app's own Zapret copy, the logon autostart and other WinDivert users. */
  'zapret:overview': { args: []; result: ZapretOverview }
  /** Folder picker for the Zapret source folder (null = cancelled). */
  'zapret:browseFolder': { args: []; result: string | null }
  /** Read-only: hash and size every file that would be copied, so the owner can confirm. */
  'zapret:planImport': { args: [string]; result: ImportPlan }
  /** Copy the confirmed files into the app's folder (refuses when a hash differs from what was confirmed). */
  'zapret:import': { args: [string, ConfirmedFile[]]; result: ImportResult }
  /** Re-hash the app's copy against what was recorded at import. */
  'zapret:verify': { args: []; result: VerifyReport }
  'zapret:hostlists': { args: []; result: HostlistOverview }
  'zapret:hostlistView': { args: [string]; result: HostlistView }
  'zapret:hostlistEdit': { args: [string, HostlistOp]; result: HostlistEditResult }
  'zapret:hostlistUndo': { args: []; result: HostlistUndoResult }
  /** Turn the logon autostart on (with a profile id) or off, through the admin helper. */
  'zapret:autostartSet': { args: [boolean, string | null]; result: AutostartStatus }
  /** Read-only scan for other things that start winws. Never deletes anything. */
  'zapret:legacyScan': { args: []; result: LegacyReport }
  'zapret:readClipboard': { args: []; result: string }
  /** Put the panel's schtasks /delete commands on the clipboard. */
  'zapret:copyText': { args: [string]; result: void },
  // zapret: end
  // sounds: begin
  /** The Sounds page: library, settings, what plays, hotkey status, player window state. */
  'sounds:get': { args: []; result: SoundsSnapshot }
  /** Opens the file picker (main process) and adds the chosen files. */
  'sounds:pickFiles': { args: [AddOptions]; result: { snapshot: SoundsSnapshot; report: AddSoundsResult } }
  /** Add files by path (drag and drop). Each is checked; the report says what was skipped and why. */
  'sounds:addFiles': { args: [string[], AddOptions]; result: { snapshot: SoundsSnapshot; report: AddSoundsResult } }
  /** Opens the folder picker and adds every sound file in it (a few levels deep). Only files already on this PC. */
  'sounds:importFolder': { args: [AddOptions]; result: ImportFolderResult }
  /** The categories in a new order (every category id exactly once). */
  'sounds:categoryReorder': { args: [string[]]; result: SoundsSnapshot }
  'sounds:update': { args: [string, SoundPatch]; result: SoundsSnapshot }
  'sounds:remove': { args: [string]; result: SoundsSnapshot }
  'sounds:reorder': { args: [string[]]; result: SoundsSnapshot }
  'sounds:copyIn': { args: [string]; result: SoundsSnapshot }
  'sounds:categoryAdd': { args: [string]; result: SoundsSnapshot }
  'sounds:categoryUpdate': { args: [string, CategoryPatch]; result: SoundsSnapshot }
  'sounds:categoryDelete': { args: [string]; result: SoundsSnapshot }
  'sounds:settings': { args: [SoundsSettingsPatch]; result: SoundsSnapshot }
  'sounds:play': { args: [string]; result: { warnings: string[] } }
  'sounds:playInCategory': { args: [string | null, PlayInCategory]; result: { soundId: string; warnings: string[] } }
  /** A sound id, or null = stop everything. */
  'sounds:stop': { args: [string | null]; result: void }
  /** The output devices the player window can see (starts the player window if needed). */
  'sounds:outputs': { args: []; result: SoundsOutputs }
  'sounds:peaks': { args: [string]; result: SoundPeaks }
  'sounds:resetBroken': { args: []; result: SoundsSnapshot }
  'sounds:soundpad': { args: [SoundpadCommand]; result: SoundpadState }
  /** Starts the detected Soundpad.exe (no shell, no arguments). */
  'sounds:soundpadOpen': { args: []; result: void }
  // sounds: end
  // sessions: begin
  /** Play-session history (newest first) and what is running now. */
  'sessions:get': { args: []; result: SessionsSnapshot }
  /** Delete the finished sessions (the page asks first). Running games are not touched. */
  'sessions:clear': { args: []; result: SessionsSnapshot }
  /** Ask where to save and write the history as CSV; resolves to the path, or null when cancelled. */
  'sessions:export': { args: []; result: string | null }
  /** sessions.json could not be read: move it aside (never deleted) and start with an empty history. */
  'sessions:resetBroken': { args: []; result: SessionsSnapshot }
  // sessions: end
  // diary: begin
  /** The Play Diary: notes, tags, feels and the facts read when sessions started (diary.json). */
  'diary:get': { args: []; result: DiarySnapshot }
  /** Set the note, tag and feel of one session; an empty entry is removed. */
  'diary:set': { args: [DiaryEdit]; result: DiarySnapshot }
  /** Ask where to save and write the diary as masked Markdown; the path, or null when cancelled. */
  'diary:export': { args: [DiaryExportRequest]; result: string | null }
  /** diary.json could not be read: move it aside (never deleted) and start fresh. */
  'diary:resetBroken': { args: []; result: DiarySnapshot }
  // diary: end
  // leaderboard: begin
  /** Ask where to save and write the culprit leaderboard as masked Markdown; the path, or null when cancelled. */
  'culprits:export': { args: []; result: string | null }
  // leaderboard: end
  // regress: begin
  /** What changed for one game (a game id): the before / after comparison at each change point. Read only. */
  'regression:get': { args: [string]; result: RegressionReport }
  // regress: end
  // forecast: begin
  /** Before a game starts: what is likely to go wrong on this PC and why (a game id). Read only; reuses cached results. */
  'forecast:get': { args: [string]; result: Forecast }
  // forecast: end
  // runcard: begin
  /** What could go on the card for a session (nothing is written). */
  'runcard:prepare': { args: [string, CardUserInput]; result: CardPrepared }
  /** The sealed card, its code (or why there is none) and file text, with the switched-off fields blanked. */
  'runcard:make': { args: [string, CardUserInput, CardInclude]; result: CardMade }
  /** Ask where to save and write the card file; the path, or null when cancelled. */
  'runcard:saveFile': { args: [string, CardUserInput, CardInclude]; result: string | null }
  /** Put the compact code on the clipboard; refuses with a sentence when it is over the size limit. */
  'runcard:copyCode': { args: [string, CardUserInput, CardInclude]; result: string }
  'runcard:list': { args: []; result: StoredCard[] }
  /** Read a pasted code (or pasted card-file text) and keep the card. Refusals raise with a sentence. */
  'runcard:importText': { args: [string]; result: CardImportResult }
  /** Ask which card file to open; null when cancelled. */
  'runcard:importFile': { args: []; result: CardImportResult | null }
  'runcard:remove': { args: [string]; result: StoredCard[] }
  // runcard: end
  // coach: begin
  /** Whether the local AI coach is off, ready, or cannot reach Ollama on this PC. Never raises for an absent Ollama. */
  'coach:status': { args: []; result: CoachStatus }
  /** Choose the local model (null turns the coach off). Raises when Ollama is absent or does not list it. */
  'coach:setModel': { args: [string | null]; result: CoachStatus }
  /** Exactly what a question would send to the model (nothing is sent). */
  'coach:preview': { args: [CoachSubject]; result: CoachPreview }
  /** Ask the chosen local model. Raises when no model is chosen; text only, never applies anything. */
  'coach:explain': { args: [CoachSubject]; result: CoachResult }
  /** Stop the question in progress; true when there was one. */
  'coach:cancel': { args: []; result: boolean }
  // coach: end
  // storagechat: begin
  /** The scan state, the facts the chat answers from, the one-click questions. Reads only. */
  'storage:status': { args: []; result: StorageStatus }
  /** Exactly what a model would be sent (nothing is sent). */
  'storage:preview': { args: []; result: StoragePreview }
  /** A one-click question answered by fixed rules from the scan (no AI). Raises when nothing is scanned. */
  'storage:rule': { args: [RuleQuestionId]; result: StorageAnswer }
  /** Ask the chosen local model. Raises when no model is chosen or nothing is scanned; it can only read. */
  'storage:ask': { args: [string]; result: StorageAskResult }
  /** Stop the question in progress; true when there was one. */
  'storage:cancel': { args: []; result: boolean }
  /** Forget this session's earlier questions. */
  'storage:clear': { args: []; result: void }
  // storagechat: end
  // scenes: begin
  /** The scenes, which one is on, and the game bindings. */
  'scenes:get': { args: []; result: ScenesState }
  /** Create (null id) or replace a scene. Raises with the reason for a bad name or step. */
  'scenes:save': { args: [string | null, SceneInput]; result: ScenesState }
  'scenes:remove': { args: [string]; result: ScenesState }
  /** Bind a scene to a game (null clears it). */
  'scenes:bind': { args: [string, SceneBinding | null]; result: ScenesState }
  /** What applying would change: current -> new for every step, and what is blocked. Changes nothing. */
  'scenes:preview': { args: [string, string | null]; result: ScenePreview }
  /** Apply through the existing setters; a failed step puts back what was applied and says which step failed. */
  'scenes:apply': { args: [string, string | null]; result: SceneApplyResult }
  /** Put back every step the scene changed. */
  'scenes:leave': { args: []; result: SceneLeaveResult }
  'scenes:resetBroken': { args: []; result: ScenesState }
  // scenes: end
  // lag: begin
  /** The lag detective's live state: switches, this session's event counts, the measured cost of reading. */
  'lag:get': { args: []; result: LagLive }
  /** Turn the lag detective on or off and set how easily it reports. Raises when sessions.json cannot be written. */
  'lag:setSettings': { args: [LagSettings]; result: SessionsSnapshot }
  /** Remove every stored lag incident (the play sessions stay). */
  'lag:clear': { args: []; result: SessionsSnapshot }
  // flight: begin
  /** Export one incident (incidentId) or all of a session's incidents as a masked Markdown file chosen in a save dialog. */
  'lag:export': { args: [LagExportRequest]; result: LagExportResult }
  /** What else the PC Black Box recorded within two minutes of an incident. */
  'lag:neighbourhood': { args: [LagNeighbourhoodRequest]; result: LagNeighbourhood }
  // flight: end
  // lag: end
  // boost2: begin
  /** Advanced boost for one game: the switches, current and applied values, info rows. Reads only. */
  'boost2:state': { args: [string]; result: Boost2Snapshot }
  /** Change the switches (a preset, a tweak list, the ticked background apps, auto-apply). */
  'boost2:setConfig': { args: [string, ConfigPatch]; result: Boost2Snapshot }
  /** Exactly what would change right now. Changes nothing. */
  'boost2:preview': { args: [string]; result: AdvancedPlan }
  'boost2:apply': { args: [string]; result: Boost2Snapshot }
  /** Put back everything the advanced boost changed, including "stays until undone" entries. */
  'boost2:restore': { args: []; result: RestoreResult }
  'boost2:compare': { args: [string]; result: CompareSnapshot }
  /** game id, seconds to measure */
  'boost2:compareStart': { args: [string, number]; result: CompareSnapshot }
  'boost2:compareStop': { args: [string]; result: CompareSnapshot }
  /** game id, run id */
  'boost2:compareDelete': { args: [string, string]; result: CompareSnapshot }
  'boost2:compareClear': { args: [string]; result: CompareSnapshot }
  // quick: begin (Quick test: the boost off and on in parts of one play session)
  /** The Quick test for one game: can it start (and why not), its progress, the last result. Reads only. */
  'boost2:quick': { args: [string]; result: QuickSnapshot }
  'boost2:quickStart': { args: [string]; result: QuickSnapshot }
  /** Ends the test; the boost is put back as it was before it. */
  'boost2:quickStop': { args: [string]; result: QuickSnapshot }
  /** "Turn boost off for this game", offered after "no clear difference". */
  'boost2:quickTurnOff': { args: [string]; result: QuickSnapshot }
  /** Undo of "turned off for this game". */
  'boost2:quickUndo': { args: [string]; result: QuickSnapshot }
  // quick: end
  // boost2: end
  // tune: begin
  /** Auto-tune for one game: the per-tweak table, the log, the current trial. Reads only. */
  'tune:state': { args: [string]; result: TuneSnapshot }
  /** The per-game switch, the mode (one tweak at a time or the whole Safe preset), the sample-size limits. */
  'tune:setGame': { args: [string, TuneGamePatch]; result: TuneSnapshot }
  /** The global "Pause auto-tuning". */
  'tune:pause': { args: [boolean]; result: null }
  /** Forget everything learned for this game and start again in a new order. */
  'tune:reset': { args: [string]; result: TuneSnapshot }
  /** game id, unit id, "keep" | "drop" | "auto" */
  'tune:override': { args: [string, string, TuneOverride]; result: TuneSnapshot }
  /** Save the kept tweaks as the game's advanced boost choices and apply them now when the game runs. */
  'tune:applyLearned': { args: [string]; result: TuneSnapshot }
  // tune: end
  // quick: begin
  /** The quick-action strip's inputs besides the app status: its own hotkeys, Sounds and Microphone state. */
  'quick:state': { args: []; result: QuickState }
  /** Run one quick action (the same calls the page buttons, the tray and the hotkeys make). */
  'quick:run': { args: [QuickActionId]; result: void }
  /** Set or clear a new hotkey (bypass, restore boost, microphone). Raises with the reason when refused. */
  'quick:setHotkey': { args: [QuickOwnId, string | null]; result: QuickState }
  /** The bypass profile the strip and its hotkey start (null = the first profile). */
  'quick:setBypassProfile': { args: [string | null]; result: QuickState }
  'quick:resetBroken': { args: []; result: QuickState }
  // quick: end
  // voice: begin
  'voice:state': { args: []; result: VoiceState }
  /** Turn voice commands on or off, or change the mode, wake phrase or confidence threshold. Raises with the reason when the Windows recogniser is missing. */
  'voice:set': { args: [VoicePatch]; result: VoiceState }
  /** Set or clear the push-to-listen key. Raises with the reason when refused. */
  'voice:setKey': { args: [string | null]; result: VoiceState }
  /** Open the microphone for one short listening window (the same as pressing the push key). */
  'voice:listen': { args: []; result: VoiceState }
  'voice:resetBroken': { args: []; result: VoiceState }
  /** Test only: raises unless GCC_VOICE_FAKE=1. Acts as if the recogniser heard this text. */
  'voice:simulate': { args: [string, number]; result: VoiceState }
  // voice: end
  // guide: begin
  /** What the getting-started help remembers (the boost checklist open or closed, the tour seen). */
  'guide:get': { args: []; result: GuideState }
  'guide:update': { args: [GuidePatch]; result: GuideState }
  'guide:resetBroken': { args: []; result: GuideState }
  // guide: end
}

export type InvokeChannel = keyof InvokeMap

export const INVOKE_CHANNELS = [
  'app:info',
  'i18n:get',
  'window:minimize',
  'window:toggleMaximize',
  'window:hide',
  'data:get',
  'status:get',
  'settings:update',
  'games:save',
  'games:delete',
  'bypass:saveProfile',
  'bypass:deleteProfile',
  'bypass:addRobloxPreset',
  'bypass:readBat',
  'bypass:start',
  'bypass:stop',
  'bypass:logs',
  'helper:install',
  'helper:uninstall',
  'helper:connect',
  'helper:openLog',
  'edit:run',
  'processes:list',
  'boost:preview',
  'boost:apply',
  'boost:restore',
  'boost:dismiss',
  'network:subscribe',
  'network:dns',
  'network:setDns',
  'network:restoreDns',
  'power:plans',
  'gamma:apply',
  'gamma:saveCustom',
  'overlay:toggle',
  'crosshair:toggle',
  'crosshair:show',
  'crosshair:preview',
  'crosshair:hide',
  'crosshair:save',
  'crosshair:delete',
  'crosshair:displays',
  'crosshair:encode',
  'crosshair:decode',
  'crosshair:copy',
  'crosshair:exportFile',
  'crosshair:importFile',
  'library:get',
  'library:detect',
  'library:candidates',
  'library:unmatchedCandidates',
  'library:createBasicProfile',
  'library:confirmExe',
  'library:clearExe',
  'library:createProfile',
  'library:addPingTargets',
  'library:openSettingsPage',
  'library:openSource',
  // mic: begin
  'mic:subscribe',
  'mic:start',
  'mic:stop',
  'mic:preset',
  'mic:set',
  'mic:monitor',
  'mic:refreshDevices',
  'mic:checkConflict',
  'mic:saveApp',
  'mic:import',
  'mic:browse',
  // mic: end
  // audio: begin
  'audio:testMic',
  // audio: end
  // mixer: begin
  'mixer:snapshot',
  'mixer:setApp',
  'mixer:saveRule',
  'mixer:restoreAll',
  // mixer: end
  // zapret: begin
  'zapret:overview',
  'zapret:browseFolder',
  'zapret:planImport',
  'zapret:import',
  'zapret:verify',
  'zapret:hostlists',
  'zapret:hostlistView',
  'zapret:hostlistEdit',
  'zapret:hostlistUndo',
  'zapret:autostartSet',
  'zapret:legacyScan',
  'zapret:readClipboard',
  'zapret:copyText',
  // zapret: end
  ...TOOLS_INVOKE_CHANNELS, // tools: registered here
  ...DOCTOR_INVOKE_CHANNELS, // doctor: registered here
  ...NETQ_INVOKE_CHANNELS, // netq: registered here
  ...ISP_INVOKE_CHANNELS, // isp: registered here
  ...EXTRAS_INVOKE_CHANNELS, // extras: registered here
  ...RESTORE_INVOKE_CHANNELS, // restore: registered here
  ...ACGATE_INVOKE_CHANNELS, // acgate: registered here
  ...SETUP_INVOKE_CHANNELS, // setup: registered here
  ...CONDUCTOR_INVOKE_CHANNELS, // conductor: registered here
  ...BLACKBOX_INVOKE_CHANNELS, // blackbox: registered here
  ...SAFERUN_INVOKE_CHANNELS, // saferun: registered here
  ...BATTERY_INVOKE_CHANNELS, // battery: registered here
  ...DEPS_INVOKE_CHANNELS, // deps: registered here
  ...NL_INVOKE_CHANNELS, // nlcontrol: registered here
  // sounds: begin
  'sounds:get',
  'sounds:pickFiles',
  'sounds:addFiles',
  'sounds:importFolder',
  'sounds:categoryReorder',
  'sounds:update',
  'sounds:remove',
  'sounds:reorder',
  'sounds:copyIn',
  'sounds:categoryAdd',
  'sounds:categoryUpdate',
  'sounds:categoryDelete',
  'sounds:settings',
  'sounds:play',
  'sounds:playInCategory',
  'sounds:stop',
  'sounds:outputs',
  'sounds:peaks',
  'sounds:resetBroken',
  'sounds:soundpad',
  'sounds:soundpadOpen',
  // sounds: end
  // sessions: begin
  'sessions:get',
  'sessions:clear',
  'sessions:export',
  'sessions:resetBroken',
  // sessions: end
  // diary: begin
  'diary:get',
  'diary:set',
  'diary:export',
  'diary:resetBroken',
  // diary: end
  'culprits:export', // leaderboard
  'regression:get', // regress
  'forecast:get', // forecast
  // runcard: begin
  'runcard:prepare',
  'runcard:make',
  'runcard:saveFile',
  'runcard:copyCode',
  'runcard:list',
  'runcard:importText',
  'runcard:importFile',
  'runcard:remove',
  // runcard: end
  // coach: begin
  'coach:status',
  'coach:setModel',
  'coach:preview',
  'coach:explain',
  'coach:cancel',
  // coach: end
  // storagechat: begin
  'storage:status',
  'storage:preview',
  'storage:rule',
  'storage:ask',
  'storage:cancel',
  'storage:clear',
  // storagechat: end
  // scenes: begin
  'scenes:get',
  'scenes:save',
  'scenes:remove',
  'scenes:bind',
  'scenes:preview',
  'scenes:apply',
  'scenes:leave',
  'scenes:resetBroken',
  // scenes: end
  // lag: begin
  'lag:get',
  'lag:setSettings',
  'lag:clear',
  'lag:export', // flight
  'lag:neighbourhood', // flight
  // lag: end
  // boost2: begin
  'boost2:state',
  'boost2:setConfig',
  'boost2:preview',
  'boost2:apply',
  'boost2:restore',
  'boost2:compare',
  'boost2:compareStart',
  'boost2:compareStop',
  'boost2:compareDelete',
  'boost2:compareClear',
  'boost2:quick', // quick
  'boost2:quickStart',
  'boost2:quickStop',
  'boost2:quickTurnOff',
  'boost2:quickUndo',
  // boost2: end
  // tune: begin
  'tune:state',
  'tune:setGame',
  'tune:pause',
  'tune:reset',
  'tune:override',
  'tune:applyLearned',
  // tune: end
  // quick: begin
  'quick:state',
  'quick:run',
  'quick:setHotkey',
  'quick:setBypassProfile',
  'quick:resetBroken',
  // quick: end
  // voice: begin
  'voice:state',
  'voice:set',
  'voice:setKey',
  'voice:listen',
  'voice:resetBroken',
  'voice:simulate',
  // voice: end
  // guide: begin
  'guide:get',
  'guide:update',
  'guide:resetBroken'
  // guide: end
] as const satisfies readonly InvokeChannel[]

export interface EventMap {
  status: AppStatus
  /** To every window: the language changed; show everything in it now. */
  'i18n:language': Language
  data: AppData
  'bypass:log': LogLine
  'network:samples': NetworkTargetData[]
  'overlay:metrics': OverlayMetrics
  'overlay:settings': AppData['settings']['overlay']
  /** To the crosshair window: what to draw (null = nothing). */
  'crosshair:spec': { spec: CrosshairSpec | null }
  /** Main asks the window to open a page, e.g. the boost preview after a tray click. */
  navigate: { page: string; gameId?: string }
  // mic: begin
  'mic:state': MicSnapshot
  'mic:meters': MicMeters,
  // mic: end
  'tools:progress': ToolsProgress, // tools: event
  'netq:snapshot': NetqSnapshot, // netq: event
  'notifications:snapshot': NotificationsSnapshot, // extras: event
  // sounds: begin
  'sounds:snapshot': SoundsSnapshot
  /** Something failed in the background (a hotkey press, the player window). */
  'sounds:error': { message: string }
  // sounds: end
  // sessions: begin
  'sessions:snapshot': SessionsSnapshot
  // sessions: end
  // lag: begin
  'lag:live': LagLive
  // lag: end
  // quick: begin
  'quick:state': QuickState
  // quick: end
  // voice: begin
  'voice:state': VoiceState
  // voice: end
  'battery:snapshot': BatterySnapshot // battery: event
  /** To the bar on the taskbar: what to draw. */
  'battery:taskbar': TaskbarPayload, // battery: event
  'deps:state': DepStatus // deps: event (progress and every change of a dependency card)
}

export type EventChannel = keyof EventMap

export const EVENT_CHANNELS = [
  'status',
  'i18n:language',
  'data',
  'bypass:log',
  'network:samples',
  'overlay:metrics',
  'overlay:settings',
  'crosshair:spec',
  'navigate',
  // mic: begin
  'mic:state',
  'mic:meters',
  // mic: end
  'tools:progress', // tools: event
  'netq:snapshot', // netq: event
  'notifications:snapshot', // extras: event
  // sounds: begin
  'sounds:snapshot',
  'sounds:error',
  // sounds: end
  // sessions: begin
  'sessions:snapshot',
  // sessions: end
  // lag: begin
  'lag:live',
  // lag: end
  // quick: begin
  'quick:state',
  // quick: end
  // voice: begin
  'voice:state',
  // voice: end
  'battery:snapshot', // battery: event
  'battery:taskbar', // battery: event
  'deps:state' // deps: event
] as const satisfies readonly EventChannel[]

/** What the preload puts on window.gcc. */
export interface GccApi {
  invoke<C extends InvokeChannel>(channel: C, ...args: InvokeMap[C]['args']): Promise<InvokeMap[C]['result']>
  on<E extends EventChannel>(channel: E, listener: (payload: EventMap[E]) => void): () => void
  // sounds: begin
  /** The full path of a dropped file (Electron's webUtils.getPathForFile); '' when it is not a file on disk. */
  pathForFile(file: unknown): string
  // sounds: end
}

