/* eslint-disable @typescript-eslint/no-invalid-void-type -- `void` here means "this call returns nothing", which is what the rule wants for return positions. */
/**
 * The IPC contract. The preload exposes exactly these channels; the main
 * process registers exactly these handlers and validates every argument
 * (see src/main/ipc.ts). No zod here: the preload must stay tiny.
 */
import type { PresetSelection } from './library'
import type { AppData, BypassProfile, GameProfile, GammaPresetId, GammaSettings, SettingsPatch } from './schemas'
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

export interface InvokeMap {
  'app:info': { args: []; result: AppInfo }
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
}

export type InvokeChannel = keyof InvokeMap

export const INVOKE_CHANNELS = [
  'app:info',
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
  'library:openSource'
] as const satisfies readonly InvokeChannel[]

export interface EventMap {
  status: AppStatus
  data: AppData
  'bypass:log': LogLine
  'network:samples': NetworkTargetData[]
  'overlay:metrics': OverlayMetrics
  'overlay:settings': AppData['settings']['overlay']
  /** Main asks the window to open a page, e.g. the boost preview after a tray click. */
  navigate: { page: string; gameId?: string }
}

export type EventChannel = keyof EventMap

export const EVENT_CHANNELS = [
  'status',
  'data',
  'bypass:log',
  'network:samples',
  'overlay:metrics',
  'overlay:settings',
  'navigate'
] as const satisfies readonly EventChannel[]

/** What the preload puts on window.gcc. */
export interface GccApi {
  invoke<C extends InvokeChannel>(channel: C, ...args: InvokeMap[C]['args']): Promise<InvokeMap[C]['result']>
  on<E extends EventChannel>(channel: E, listener: (payload: EventMap[E]) => void): () => void
}
