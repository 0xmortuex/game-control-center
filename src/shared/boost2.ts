/**
 * Advanced game boost: the catalog of tweaks (with an honest evidence label for each), the presets,
 * the shapes the page and the main process exchange, and the schemas of the app's own files
 * `boost2.json` (what is switched on per game), `boost2-session.json` (the restore record) and
 * `boost-compare.json` (the A/B measurements).
 *
 * The basic Boost (close, suspend, priority High, power plan) already exists and is NOT redone here.
 * Nothing in this file touches the system.
 */
import { z } from 'zod'
import { exeNameSchema } from './schemas'

export const BOOST2_CONFIG_FILE = 'boost2.json'
export const BOOST2_CONFIG_VERSION = 1
export const BOOST2_SESSION_FILE = 'boost2-session.json'
export const BOOST_COMPARE_FILE = 'boost-compare.json'
export const BOOST_COMPARE_VERSION = 1

// ---- evidence ----------------------------------------------------------------

export const EVIDENCE_LEVELS = ['proven', 'situational', 'placebo'] as const
export type EvidenceLevel = (typeof EVIDENCE_LEVELS)[number]
export const EVIDENCE_LABEL: Record<EvidenceLevel, string> = {
  proven: 'Proven for most systems',
  situational: 'Situational',
  placebo: 'Unproven, mostly placebo'
}

// ---- power settings (fixed table: the helper is never given a raw GUID for these) -------------

export const POWER_SETTING_KEYS = ['minProcessorState', 'usbSelectiveSuspend', 'pcieLinkState'] as const
export type PowerSettingKey = (typeof POWER_SETTING_KEYS)[number]

export interface PowerSettingDef {
  subgroup: string
  setting: string
  title: string
  /** The value written while the game runs (plugged-in / AC setting only). */
  gameValue: number
  /** Values the helper accepts for this setting. */
  allowed: readonly number[]
  /** What each value means, for the page. */
  describe: (v: number) => string
}

export const POWER_SETTINGS: Record<PowerSettingKey, PowerSettingDef> = {
  minProcessorState: {
    subgroup: '54533251-82be-4824-96c1-47b60b740d00',
    setting: '893dee8e-2bef-41e0-89c6-b55d0929964c',
    title: 'Minimum processor state',
    gameValue: 100,
    allowed: Array.from({ length: 101 }, (_, i) => i),
    describe: (v) => `${v}%`
  },
  usbSelectiveSuspend: {
    subgroup: '2a737441-1930-4402-8d77-b2bebba308a3',
    setting: '48e6b7a6-50f5-4782-a5d4-53bb8f07e226',
    title: 'USB selective suspend',
    gameValue: 0,
    allowed: [0, 1],
    describe: (v) => (v === 0 ? 'disabled' : 'enabled')
  },
  pcieLinkState: {
    subgroup: '501a4d13-42af-4429-9fd1-a8218c268e20',
    setting: 'ee12f906-d277-404b-b6da-e5fa1a576df5',
    title: 'PCI Express link state power management',
    gameValue: 0,
    allowed: [0, 1, 2],
    describe: (v) => (v === 0 ? 'off' : v === 1 ? 'moderate power savings' : 'maximum power savings')
  }
}

export const powerSettingKeySchema = z.enum(POWER_SETTING_KEYS)

// ---- registry values (fixed table: no generic registry channel) ------------------------------

export const REGISTRY_TARGET_IDS = ['gameDvrEnabled', 'appCaptureEnabled', 'autoGameMode', 'compatLayer'] as const
export type RegistryTargetId = (typeof REGISTRY_TARGET_IDS)[number]

export interface RegistryTargetDef {
  /** Full key under HKEY_CURRENT_USER, written as reg.exe wants it. */
  key: string
  /** Fixed value name; null when the value name is the game's exe path (compatLayer). */
  valueName: string | null
  regType: 'REG_DWORD' | 'REG_SZ'
}

export const REGISTRY_TARGETS: Record<RegistryTargetId, RegistryTargetDef> = {
  gameDvrEnabled: { key: 'HKCU\\System\\GameConfigStore', valueName: 'GameDVR_Enabled', regType: 'REG_DWORD' },
  appCaptureEnabled: { key: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\GameDVR', valueName: 'AppCaptureEnabled', regType: 'REG_DWORD' },
  autoGameMode: { key: 'HKCU\\Software\\Microsoft\\GameBar', valueName: 'AutoGameModeEnabled', regType: 'REG_DWORD' },
  compatLayer: { key: 'HKCU\\Software\\Microsoft\\Windows NT\\CurrentVersion\\AppCompatFlags\\Layers', valueName: null, regType: 'REG_SZ' }
}

export const FSO_FLAG = 'DISABLEDXMAXIMIZEDWINDOWEDMODE'

/** An absolute drive path to a .exe: the only kind of value name the compat layer entry accepts. */
export function isSafeExePath(p: string): boolean {
  if (p.length > 400 || p.length < 7) return false
  if (!/^[A-Za-z]:\\/.test(p)) return false
  if (!/\.exe$/i.test(p)) return false
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f"<>|?*]/.test(p)) return false
  return !p.split('\\').some((s) => s === '..' || s === '.' || s === '')
}

// ---- the catalog -----------------------------------------------------------------------------

export const TWEAK_IDS = [
  'game.ecoQosOff',
  'game.cpuSetPCores',
  'game.fullscreenOptOff',
  'bg.ecoQos',
  'bg.trimWorkingSet',
  'power.minProcessor',
  'power.usbSuspendOff',
  'power.pcieLinkOff',
  'timer.resolution',
  'capture.gameDvrOff',
  'capture.gameModeOn'
] as const
export type TweakId = (typeof TWEAK_IDS)[number]
export const tweakIdSchema = z.enum(TWEAK_IDS)

export interface TweakDef {
  id: TweakId
  title: string
  /** One plain line for the table: what it does for you. The long text is behind "Details". */
  summary: string
  evidence: EvidenceLevel
  /** What it changes, in plain words. */
  what: string
  /** Why the evidence label is what it is; the honest part. */
  evidenceNote: string
  /** How it is put back. */
  undo: string
  /** Stays after the game exits (until "Undo" or "Restore everything now"). */
  persistent: boolean
  /** Needs the elevated helper to be connected. */
  needsHelper: boolean
}

export const TWEAKS: readonly TweakDef[] = [
  {
    id: 'power.minProcessor',
    title: 'Processor minimum state 100%',
    summary: 'Keeps the CPU at full speed while you play.',
    evidence: 'proven',
    what: 'On the ACTIVE power plan, sets "minimum processor state" (plugged in) to 100% while the game runs, so the CPU does not drop to low clocks between frames.',
    evidenceNote: 'The measurable difference between Balanced and High performance on most PCs (frequency ramp-up latency). No gain when your plan is already a performance plan.',
    undo: 'The previous value is read back first and written back when the game exits (and at the next start after a crash).',
    persistent: false,
    needsHelper: true
  },
  {
    id: 'game.ecoQosOff',
    title: 'Keep the game out of efficiency mode (EcoQoS)',
    summary: 'Stops Windows from slowing the game down to save power.',
    evidence: 'situational',
    what: 'Turns off Windows power throttling (PROCESS_POWER_THROTTLING) for the game process, so it is never put on efficiency cores or low clocks.',
    evidenceNote: 'Windows rarely throttles a foreground game, but launcher-started or minimised games can be. Helps only when throttling was actually on.',
    undo: 'The game\'s previous throttling state is read first and put back; a closed game needs nothing.',
    persistent: false,
    needsHelper: true
  },
  {
    id: 'capture.gameDvrOff',
    title: 'Game Bar background capture off',
    summary: 'Turns off Game Bar background recording while you play.',
    evidence: 'situational',
    what: 'Sets the current user\'s Game DVR / background recording values to off for the session.',
    evidenceNote: 'Saves the capture overhead only when background recording was on (it is off on most PCs).',
    undo: 'The previous registry values (or their absence) are written back.',
    persistent: false,
    needsHelper: false
  },
  {
    id: 'capture.gameModeOn',
    title: 'Game Mode on',
    summary: 'Makes sure Windows Game Mode is on.',
    evidence: 'situational',
    what: 'Makes sure Windows Game Mode is on (it is on by default in Windows 10 1809 and later).',
    evidenceNote: 'Independent tests show small and mixed effects. Nothing happens when it is already on.',
    undo: 'The previous value (or its absence) is written back.',
    persistent: false,
    needsHelper: false
  },
  {
    id: 'bg.ecoQos',
    title: 'Background apps to efficiency mode',
    summary: 'Slows your browser and launchers so the game gets more CPU.',
    evidence: 'situational',
    what: 'Puts the background apps you tick (browsers, launchers, updaters from a fixed list) into EcoQoS and below-normal priority instead of closing them.',
    evidenceNote: 'Helps when those apps use CPU while you play; nothing when they are idle. Never touches system, security or anti-cheat processes, the game\'s own tree or this app.',
    undo: 'Each app\'s previous priority and throttling state are put back (apps that closed meanwhile are skipped).',
    persistent: false,
    needsHelper: true
  },
  {
    id: 'power.usbSuspendOff',
    title: 'USB selective suspend off',
    summary: 'Stops USB devices from going to sleep while you play.',
    evidence: 'situational',
    what: 'On the active plan, disables USB selective suspend (plugged in) while the game runs.',
    evidenceNote: 'Can stop a mouse, keyboard or headset waking up late; matters only for devices that do suspend.',
    undo: 'The previous value is written back when the game exits.',
    persistent: false,
    needsHelper: true
  },
  {
    id: 'power.pcieLinkOff',
    title: 'PCI Express link state power management off',
    summary: 'Stops the graphics slot from saving power while you play.',
    evidence: 'situational',
    what: 'On the active plan, turns PCIe link power saving off (plugged in) while the game runs.',
    evidenceNote: 'Mostly relevant to laptops and some boards; many desktops already have it off.',
    undo: 'The previous value is written back when the game exits.',
    persistent: false,
    needsHelper: true
  },
  {
    id: 'game.fullscreenOptOff',
    title: 'Fullscreen optimizations off for this game',
    summary: 'Runs the game in true fullscreen (applies the next time it starts).',
    evidence: 'situational',
    what: 'Adds the "Disable fullscreen optimizations" compatibility flag for this game\'s exe (current user).',
    evidenceNote: 'Some games run with less input latency in exclusive fullscreen, some are slower, many do not change. The flag only applies the next time the game starts.',
    undo: 'The previous flags are written back (or the entry is removed) by "Undo" or "Restore everything now". It stays after the game exits on purpose.',
    persistent: true,
    needsHelper: false
  },
  {
    id: 'game.cpuSetPCores',
    title: 'Prefer performance cores (hybrid CPUs only)',
    summary: 'On CPUs with fast and slow cores, prefers the fast ones.',
    evidence: 'situational',
    what: 'On a CPU with performance and efficiency cores, sets the game\'s default CPU set (a soft preference, not a hard affinity) to one thread of each performance core.',
    evidenceNote: 'Windows 11 already steers games to performance cores on most chips; gains are rare. Skipped when the core types cannot be read reliably.',
    undo: 'The previous CPU set is read first and put back (an empty set means "any core").',
    persistent: false,
    needsHelper: true
  },
  {
    id: 'bg.trimWorkingSet',
    title: 'Trim background working sets',
    summary: 'Frees memory in background apps. Looks good, does not raise FPS.',
    evidence: 'placebo',
    what: 'Asks Windows to move the ticked background apps\' memory out of their working sets once when the boost is applied.',
    evidenceNote: 'RAM looks freer but the pages fault back in; it does not raise FPS. Offered because other tools do it, and kept out of every preset.',
    undo: 'Nothing to put back: Windows pages the memory back in by itself.',
    persistent: false,
    needsHelper: false
  },
  {
    id: 'timer.resolution',
    title: 'Timer resolution 0.5 ms',
    summary: 'Asks for a faster system timer. Does not help the game on current Windows.',
    evidence: 'placebo',
    what: 'Asks for a 0.5 ms system timer from this app while the game runs.',
    evidenceNote: 'Since Windows 10 version 2004 and in Windows 11 a timer request only applies to the process that made it (and only while its window is in front), so this app asking does not change the game\'s timers. Kept out of every preset.',
    undo: 'The request is released when the game exits; it also ends by itself if the app is closed or crashes.',
    persistent: false,
    needsHelper: false
  }
]

export function tweakDef(id: TweakId): TweakDef {
  const t = TWEAKS.find((x) => x.id === id)
  if (!t) throw new Error(`unknown tweak ${id}`)
  return t
}

// ---- presets -----------------------------------------------------------------------------------

export const PRESET_IDS = ['safe', 'competitive', 'everything'] as const
export type PresetId = (typeof PRESET_IDS)[number]
export const presetIdSchema = z.enum(PRESET_IDS)

export interface PresetDef {
  id: PresetId
  title: string
  desc: string
  tweaks: readonly TweakId[]
}

const SAFE: readonly TweakId[] = ['power.minProcessor', 'game.ecoQosOff', 'capture.gameDvrOff', 'capture.gameModeOn']
const COMPETITIVE: readonly TweakId[] = [...SAFE, 'bg.ecoQos', 'power.usbSuspendOff', 'power.pcieLinkOff']
/** Every tweak whose evidence is not "placebo". The placebo ones are never in a preset. */
const EVERYTHING: readonly TweakId[] = TWEAKS.filter((t) => t.evidence !== 'placebo').map((t) => t.id)

export const PRESETS: readonly PresetDef[] = [
  { id: 'safe', title: 'Safe', desc: 'Only changes to this PC\'s power setting and the game itself. Nothing about other programs.', tweaks: SAFE },
  { id: 'competitive', title: 'Competitive', desc: 'Safe, plus background apps to efficiency mode and the two peripheral power settings.', tweaks: COMPETITIVE },
  { id: 'everything', title: 'Everything situational', desc: 'Every tweak that has any evidence behind it. Placebo-labelled ones stay off.', tweaks: EVERYTHING }
]

/** Which preset the ticked tweaks equal exactly, or null for a custom mix. */
export function matchingPreset(tweaks: readonly TweakId[]): PresetId | null {
  const key = [...new Set(tweaks)].sort().join(',')
  for (const p of PRESETS) if ([...p.tweaks].sort().join(',') === key) return p.id
  return null
}

// ---- per-game configuration (boost2.json) --------------------------------------------------------

export const gameAdvancedConfigSchema = z
  .object({
    tweaks: z.array(tweakIdSchema).max(TWEAK_IDS.length),
    /** Background apps the owner ticked. Must come from BACKGROUND_ALLOW_LIST; anything else is refused at plan time too. */
    backgroundApps: z.array(exeNameSchema).max(40),
    /** Apply when the game starts, without asking. Off until the owner turns it on. */
    auto: z.boolean(),
    /** Where the game's exe was last seen (needed for the fullscreen flag). */
    exePath: z.string().max(400).nullable()
  })
  .strict()
export type GameAdvancedConfig = z.infer<typeof gameAdvancedConfigSchema>

export function defaultGameConfig(): GameAdvancedConfig {
  return { tweaks: [], backgroundApps: [], auto: false, exePath: null }
}

export const boost2ConfigFileSchema = z
  .object({
    version: z.literal(BOOST2_CONFIG_VERSION),
    games: z.record(z.string().max(80), gameAdvancedConfigSchema)
  })
  .strict()
export type Boost2ConfigFile = z.infer<typeof boost2ConfigFileSchema>

export const configPatchSchema = z
  .object({
    preset: presetIdSchema.optional(),
    tweaks: z.array(tweakIdSchema).max(TWEAK_IDS.length).optional(),
    backgroundApps: z.array(exeNameSchema).max(40).optional(),
    auto: z.boolean().optional()
  })
  .strict()
export type ConfigPatch = z.infer<typeof configPatchSchema>

// ---- background app allow-list ----------------------------------------------------------------------

/**
 * The only programs "Background apps to efficiency mode" will ever touch: browsers, game launchers,
 * chat/music clients and cloud-sync updaters. Lower case. A program that is not here cannot be
 * ticked, whatever the page or a hand-edited file says.
 */
export const BACKGROUND_ALLOW_LIST: readonly string[] = [
  'chrome.exe',
  'msedge.exe',
  'firefox.exe',
  'brave.exe',
  'opera.exe',
  'vivaldi.exe',
  'steam.exe',
  'steamwebhelper.exe',
  'epicgameslauncher.exe',
  'epicwebhelper.exe',
  'galaxyclient.exe',
  'battle.net.exe',
  'ubisoftconnect.exe',
  'upc.exe',
  'eadesktop.exe',
  'origin.exe',
  'riotclientservices.exe',
  'discord.exe',
  'spotify.exe',
  'onedrive.exe',
  'dropbox.exe',
  'googledrivefs.exe',
  'teams.exe',
  'ms-teams.exe',
  'slack.exe',
  'telegram.exe',
  'whatsapp.exe',
  'skype.exe'
]

// ---- steps, the restore record --------------------------------------------------------------------

const pidSchema = z.number().int().min(5).max(0x7fffffff)
const nameSchema = z.string().min(1).max(260)

export const stepSpecSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('throttle'), pid: pidSchema, name: nameSchema, mode: z.enum(['off', 'on']) }).strict(),
  z.object({ kind: z.literal('priority'), pid: pidSchema, name: nameSchema, to: z.literal('belowNormal') }).strict(),
  z.object({ kind: z.literal('cpuSet'), pid: pidSchema, name: nameSchema, ids: z.array(z.number().int().min(0).max(4096)).min(1).max(256) }).strict(),
  z.object({ kind: z.literal('power'), scheme: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i), setting: powerSettingKeySchema, value: z.number().int().min(0).max(100) }).strict(),
  z
    .object({
      kind: z.literal('registry'),
      target: z.enum(REGISTRY_TARGET_IDS),
      /** Only for compatLayer: the exe path. */
      valueName: z.string().max(400).nullable(),
      data: z.union([z.number().int().min(0).max(0xffffffff), z.string().max(400)])
    })
    .strict(),
  z.object({ kind: z.literal('timer'), hundredNs: z.number().int().min(5000).max(150000) }).strict(),
  z.object({ kind: z.literal('trim'), pid: pidSchema, name: nameSchema }).strict()
])
export type StepSpec = z.infer<typeof stepSpecSchema>

export const snapshotSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('throttle'), controlMask: z.number().int().min(0), stateMask: z.number().int().min(0) }).strict(),
  z.object({ kind: z.literal('priority'), level: z.enum(['idle', 'belowNormal', 'normal', 'aboveNormal', 'high']) }).strict(),
  z.object({ kind: z.literal('cpuSet'), ids: z.array(z.number().int().min(0).max(4096)).max(256) }).strict(),
  z.object({ kind: z.literal('power'), ac: z.number().int().min(0).max(100) }).strict(),
  z.object({ kind: z.literal('registry'), present: z.boolean(), data: z.union([z.number().int().min(0).max(0xffffffff), z.string().max(400)]).nullable() }).strict(),
  z.object({ kind: z.literal('timer'), currentHundredNs: z.number().int().min(0) }).strict(),
  z.object({ kind: z.literal('trim') }).strict()
])
export type Snapshot = z.infer<typeof snapshotSchema>

export const appliedItemSchema = z
  .object({
    seq: z.number().int().min(0),
    tweak: tweakIdSchema,
    persistent: z.boolean(),
    /** pending = the snapshot was taken, the change may or may not have happened (crash-safe: restoring is idempotent). */
    status: z.enum(['pending', 'applied']),
    spec: stepSpecSchema,
    before: snapshotSchema
  })
  .strict()
export type AppliedItem = z.infer<typeof appliedItemSchema>

export const advancedSessionSchema = z
  .object({
    gameId: z.string().max(80),
    gameName: z.string().max(80),
    startedAt: z.string(),
    items: z.array(appliedItemSchema).max(500),
    errors: z.array(z.string().max(400)).max(100),
    /** Steps Windows did not allow on a protected program (nothing was changed): shown, not counted as problems. */
    notes: z.array(z.string().max(400)).max(100).optional()
  })
  .strict()
export type AdvancedSession = z.infer<typeof advancedSessionSchema>

// ---- plan ------------------------------------------------------------------------------------------

export interface PlannedStep {
  tweak: TweakId
  spec: StepSpec
  persistent: boolean
  /** One line for the preview: what changes, from what. */
  text: string
}

export interface PlanSkip {
  tweak: TweakId
  reason: string
}

export interface AdvancedPlan {
  gameId: string
  gameName: string
  steps: PlannedStep[]
  skipped: PlanSkip[]
  warnings: string[]
}

// ---- what the page sees -------------------------------------------------------------------------------

export interface InfoRow {
  id: 'hags' | 'memoryIntegrity' | 'powerMode' | 'cpuTopology' | 'windowsBuild'
  title: string
  value: string
  state: 'on' | 'off' | 'unknown'
  advice: string
}

export interface TweakRowView {
  tweak: TweakId
  enabled: boolean
  /** The value read right now (null: not read, e.g. needs the game running). */
  current: string | null
  /** Set once applied: what it was and what it is now. */
  applied: { before: string; after: string; persistent: boolean } | null
  /** Why it cannot be used on this PC or right now; null when it can. */
  unavailable: string | null
}

export interface AdvancedStatusView {
  active: boolean
  /** Only "stays until undone" entries are left (the game has exited). */
  persistentOnly: boolean
  gameName: string
  startedAt: string
  itemCount: number
  errors: string[]
  /** Steps that were skipped on purpose (a protected program); nothing was changed for them. */
  notes?: string[]
}

export interface Boost2Snapshot {
  gameId: string
  config: GameAdvancedConfig
  matchedPreset: PresetId | null
  rows: TweakRowView[]
  session: AdvancedStatusView | null
  last: { at: string; gameName: string; errors: string[]; notes: string[] } | null
  info: InfoRow[]
  helperConnected: boolean
  gameRunning: boolean
  /** Allow-listed apps running right now (what can be ticked). */
  backgroundRunning: string[]
  loadError: string | null
}

// ---- compare (A/B) -------------------------------------------------------------------------------------

export const COMPARE_METRICS = ['fpsAvg', 'fps1Low', 'fps01Low', 'cpuLoad', 'gpuLoad'] as const
export type CompareMetric = (typeof COMPARE_METRICS)[number]

/** Seconds per block when per-second readings are averaged for the statistics (reduces autocorrelation). */
export const BLOCK_SECONDS = 10

const blockMeansSchema = z.array(z.number().finite()).max(2000)

export const compareRunSchema = z
  .object({
    id: z.string().max(60),
    gameId: z.string().max(80),
    gameName: z.string().max(80),
    startedAt: z.string(),
    /** Seconds with at least one reading. */
    seconds: z.number().int().min(0),
    /** True when the advanced boost was applied for this game while measuring (read from the app, not from what was clicked). */
    boostOn: z.boolean(),
    applied: z.array(tweakIdSchema).max(TWEAK_IDS.length),
    /** Whether any FPS reading arrived. */
    fpsSource: z.boolean(),
    /** Mean of consecutive BLOCK_SECONDS-second blocks, per metric (only metrics that had readings). */
    blocks: z
      .object({
        fpsAvg: blockMeansSchema,
        fps1Low: blockMeansSchema,
        fps01Low: blockMeansSchema,
        cpuLoad: blockMeansSchema,
        gpuLoad: blockMeansSchema
      })
      .strict(),
    /** Seconds with a reading, per metric. */
    counts: z.object({ fpsAvg: z.number().int(), fps1Low: z.number().int(), fps01Low: z.number().int(), cpuLoad: z.number().int(), gpuLoad: z.number().int() }).strict()
  })
  .strict()
export type CompareRun = z.infer<typeof compareRunSchema>

export const compareFileSchema = z
  .object({
    version: z.literal(BOOST_COMPARE_VERSION),
    runs: z.array(compareRunSchema).max(200)
  })
  .strict()
export type CompareFile = z.infer<typeof compareFileSchema>

export type CompareVerdict = 'better' | 'worse' | 'no-clear-difference' | 'not-enough-data' | 'no-data'

export interface MetricComparison {
  metric: CompareMetric
  /** Boost off (A) and boost on (B). */
  a: { mean: number | null; blocks: number; seconds: number; runs: number }
  b: { mean: number | null; blocks: number; seconds: number; runs: number }
  diff: number | null
  diffPercent: number | null
  /** 95% interval of the difference (B minus A), or null when there is too little data. */
  ci95: [number, number] | null
  verdict: CompareVerdict
  /** The sentence the page shows. Never says "worked" without numbers. */
  text: string
}

export interface CompareResult {
  gameId: string
  runsA: number
  runsB: number
  metrics: MetricComparison[]
  caveat: string
}

export interface RecordingState {
  recording: boolean
  gameId: string | null
  gameName: string | null
  targetSeconds: number
  elapsedSeconds: number
  /** Readings that arrived so far. */
  readings: number
  fpsReadings: number
  boostOn: boolean
  /** Plain words when nothing arrives (overlay off, game not running, no FPS source yet). */
  problem: string | null
}

export interface CompareSnapshot {
  gameId: string
  runs: CompareRun[]
  result: CompareResult | null
  recording: RecordingState
  loadError: string | null
}

export const compareStartSchema = z.object({ gameId: z.string().min(1).max(80), seconds: z.number().int().min(30).max(3600) }).strict()

// ---- the summary Doctor will use later ----------------------------------------------------------------------

export interface AdvancedStateSummary {
  /** Something from the advanced boost is applied right now. */
  applied: boolean
  /** Only "stays until undone" entries are left. */
  persistentOnly: boolean
  gameName: string | null
  appliedTweaks: TweakId[]
  /** Failed restore steps still on record (a retry happens at the next start). */
  problems: string[]
  headline: string
}

/** Pure: describe the restore record in one place for the Doctor and the dashboard. */
export function describeAdvancedState(session: AdvancedSession | null): AdvancedStateSummary {
  if (!session || session.items.length === 0) {
    return { applied: false, persistentOnly: false, gameName: null, appliedTweaks: [], problems: session?.errors ?? [], headline: 'No advanced boost changes are on.' }
  }
  const tweaks = [...new Set(session.items.map((i) => i.tweak))]
  const persistentOnly = session.items.every((i) => i.persistent)
  const names = tweaks.map((t) => tweakDef(t).title)
  return {
    applied: true,
    persistentOnly,
    gameName: session.gameName,
    appliedTweaks: tweaks,
    problems: session.errors,
    headline: persistentOnly
      ? `Left on purpose until you undo it: ${names.join(', ')}.`
      : `On for ${session.gameName}: ${names.join(', ')}. It is put back when the game exits.`
  }
}
