/**
 * Battery of wireless devices (headset, mouse): the plain data shapes and the pure logic.
 *
 *  - Reading a device's reply (Arctis Nova 5, Wraith W1).
 *  - The history kept per device and the "hours of use left" estimate made from it.
 *  - When a low / almost empty / fully charged notice is due.
 *  - What the page and the tray show.
 *
 * Only read-only queries are ever sent to a device (the ones its own driver sends); no setting is written.
 * No Node modules: the renderer imports this file.
 */
// battery: begin
import { z } from 'zod'
import type { I18n, Translate } from './i18n'

/** The translator and number formatter of the caller's language (renderer: useI18n(); main: t and fmt()). */
type Lang = Pick<I18n, 't' | 'fmt'>

export const BATTERY_FILE = 'battery.json'
/** Version 2 added the "show on the taskbar" switch. */
export const BATTERY_FILE_VERSION = 2

export const BATTERY_KINDS = ['headset', 'mouse'] as const
export type BatteryKind = (typeof BATTERY_KINDS)[number]

// ---- what a device answered ---------------------------------------------------------------------------------

/**
 * on     = it answered with a level
 * off    = its receiver answered that the device is switched off or out of range
 * silent = it is plugged in but sent nothing this time (asleep, or switched off)
 */
export type ReadingState = 'on' | 'off' | 'silent'

export interface BatteryReading {
  /** Stable per device, whichever way it is connected ("arctis-nova-5", "wraith-w1"). */
  id: string
  name: string
  kind: BatteryKind
  /** "2.4 GHz receiver" or "USB cable". */
  link: string
  state: ReadingState
  /** 0 to 100; null unless the state is "on". */
  percent: number | null
  charging: boolean
}

const at = (d: ArrayLike<number>, i: number): number => (i < d.length ? (d[i] ?? -1) : -1)

/**
 * SteelSeries Arctis Nova 5: the reply to the status query `00 B0`, without the report id.
 * `B0 <status> ?? <percent> <charge>`: status 02 = headset off, charge 01 = charging.
 * Byte layout as documented by HeadsetControl; checked on a Nova 5 (`b0 03 02 64 03` = on, 100%, not charging).
 */
export function parseNova5Reply(d: ArrayLike<number>): { state: 'on' | 'off'; percent: number | null; charging: boolean } | null {
  if (at(d, 0) !== 0xb0 || at(d, 4) < 0) return null
  if (at(d, 1) === 0x02) return { state: 'off', percent: null, charging: false }
  const percent = at(d, 3)
  if (percent > 100) return null
  return { state: 'on', percent, charging: at(d, 4) === 0x01 }
}

export const W1_REPORT = 0x09
export const W1_MODEL_COMMAND = 0x8f
export const W1_STATUS_COMMAND = 0x86

/**
 * Wraith W1: the reply to the device-info query (feature report `09 8F`). Byte 3 is 18 for the W1 and 20 for the
 * W1 Freestyle. Other mice share the W1's USB ids and answer differently (or not at all): those give null.
 */
export function parseW1Model(d: ArrayLike<number>): string | null {
  if (at(d, 0) !== W1_REPORT || at(d, 1) !== W1_MODEL_COMMAND) return null
  if (at(d, 3) === 18) return 'Wraith W1'
  if (at(d, 3) === 20) return 'Wraith W1 Freestyle'
  return null
}

/** Wraith W1: the status the mouse sends as input report 09. Byte 1 is the level in the low 7 bits; bit 7 = charging. */
export function parseW1Status(d: ArrayLike<number>): { percent: number; charging: boolean } | null {
  if (at(d, 0) !== W1_REPORT || at(d, 1) < 0) return null
  const raw = at(d, 1)
  const percent = raw & 0x7f
  if (percent > 100) return null
  return { percent, charging: (raw & 0x80) !== 0 }
}

// ---- history ---------------------------------------------------------------------------------------------------

/** One point of a device's history: when (ms since 1970), level, charging. */
export interface BatterySample {
  t: number
  p: number
  c: boolean
}

/** While nothing changes, one point is kept this often (so "it was on and in use" can be told from "it was off"). */
export const SAMPLE_EVERY_MS = 10 * 60_000
export const HISTORY_KEEP_MS = 14 * 24 * 3600_000
export const HISTORY_MAX = 4000

/**
 * Add a point when the level or the charging state changed, or when the last point is old enough.
 * Returns the SAME array when nothing was added (the caller uses that to skip a write).
 */
export function appendSample(history: readonly BatterySample[], s: BatterySample): readonly BatterySample[] {
  // A clock that was set back: the points "from the future" would make every interval negative.
  const usable = history.length > 0 && (history[history.length - 1] as BatterySample).t > s.t ? history.filter((h) => h.t <= s.t) : history
  const last = usable[usable.length - 1]
  if (last && usable === history && last.p === s.p && last.c === s.c && s.t - last.t < SAMPLE_EVERY_MS) return history
  const kept = usable.filter((h) => s.t - h.t <= HISTORY_KEEP_MS)
  return [...kept, s].slice(-HISTORY_MAX)
}

// ---- the estimate ----------------------------------------------------------------------------------------------

/** Two points further apart than this were not one stretch of use (the device or the PC was off in between). */
export const ACTIVE_GAP_MS = 15 * 60_000
/** The estimate looks at the most recent use only, so it follows how the device is used now. */
export const ESTIMATE_WINDOW_MS = 30 * 3600_000
export const ESTIMATE_MIN_ACTIVE_MS = 3600_000
export const ESTIMATE_MIN_DROP = 3

export type BatteryEstimate =
  /** No level is known. */
  | { kind: 'none' }
  | { kind: 'charging' }
  /** Not enough use on battery has been recorded yet. */
  | { kind: 'learning'; activeMs: number }
  /** Hours of USE left (time the device is off does not count), at `perHour` percent per hour of use. */
  | { kind: 'left'; hours: number; perHour: number }

/**
 * How long the battery lasts at the rate it has been draining while in use.
 *
 * Only stretches where the device was on, on battery, and seen at least every ACTIVE_GAP_MS count: the drop and the
 * time of those stretches are summed. A drop that happened while nobody was looking (the PC was off, the headset was
 * used on a console) is left out, because its time is not known.
 */
export function estimateTimeLeft(history: readonly BatterySample[], percent: number | null, charging: boolean): BatteryEstimate {
  if (percent === null) return { kind: 'none' }
  if (charging) return { kind: 'charging' }
  let activeMs = 0
  let drop = 0
  for (let i = history.length - 1; i > 0 && activeMs < ESTIMATE_WINDOW_MS; i--) {
    const b = history[i] as BatterySample
    const a = history[i - 1] as BatterySample
    const dt = b.t - a.t
    if (a.c || b.c || dt <= 0 || dt > ACTIVE_GAP_MS) continue
    activeMs += dt
    drop += a.p - b.p
  }
  if (activeMs < ESTIMATE_MIN_ACTIVE_MS || drop < ESTIMATE_MIN_DROP) return { kind: 'learning', activeMs }
  const perHour = drop / (activeMs / 3600_000)
  return { kind: 'left', hours: percent / perHour, perHour }
}

export function estimateText(e: BatteryEstimate, { t, fmt }: Lang): string {
  switch (e.kind) {
    case 'none':
      return ''
    case 'charging':
      return t('battery.charging')
    case 'learning':
      return t('battery.estimate.learning')
    case 'left':
      if (e.hours >= 48) return t('battery.estimate.days', { days: fmt.number(Math.round(e.hours / 24)) })
      if (e.hours >= 10) return t('battery.estimate.hours', { hours: fmt.number(Math.round(e.hours)) })
      if (e.hours >= 1) return t('battery.estimate.hours', { hours: fmt.number(Math.round(e.hours * 2) / 2) })
      return t('battery.estimate.minutes', { minutes: fmt.number(Math.max(5, Math.round((e.hours * 60) / 5) * 5)) })
  }
}

// ---- settings and the file -------------------------------------------------------------------------------------

export const LOW_THRESHOLDS = [10, 15, 20, 30] as const
export type LowThreshold = (typeof LOW_THRESHOLDS)[number]
export const CRITICAL_PERCENT = 5

export const batterySettingsSchema = z.object({
  /** Ask the devices at all. */
  enabled: z.boolean(),
  lowThreshold: z.union([z.literal(10), z.literal(15), z.literal(20), z.literal(30)]),
  /** A notice at the threshold and again at CRITICAL_PERCENT. */
  notifyLow: z.boolean(),
  notifyFull: z.boolean(),
  /** Show the levels on the Windows taskbar, to the left of the clock's icons. */
  taskbar: z.boolean()
})
export type BatterySettings = z.infer<typeof batterySettingsSchema>
export const batterySettingsPatchSchema = batterySettingsSchema.partial()
export type BatterySettingsPatch = z.infer<typeof batterySettingsPatchSchema>

export const DEFAULT_BATTERY_SETTINGS: BatterySettings = { enabled: true, lowThreshold: 20, notifyLow: true, notifyFull: false, taskbar: true }

/** Upgrade steps: `BATTERY_MIGRATIONS[n]` turns a version n file into version n + 1. */
export const BATTERY_MIGRATIONS: Record<number, (raw: unknown) => unknown> = {
  // 1 -> 2: the taskbar switch, on (a file from before it existed belongs to someone who has not chosen yet).
  1: (raw) => {
    const file = raw as { settings?: unknown }
    if (typeof file.settings !== 'object' || file.settings === null) throw new Error('a version 1 battery.json has no settings')
    return { ...file, version: 2, settings: { ...file.settings, taskbar: true } }
  }
}

const sampleSchema = z.object({ t: z.number().int().nonnegative(), p: z.number().int().min(0).max(100), c: z.boolean() })

const knownDeviceSchema = z.object({
  name: z.string().min(1).max(80),
  kind: z.enum(BATTERY_KINDS),
  link: z.string().max(60),
  history: z.array(sampleSchema).max(HISTORY_MAX)
})
export type KnownDevice = z.infer<typeof knownDeviceSchema>

export const batteryFileSchema = z.object({
  version: z.literal(BATTERY_FILE_VERSION),
  settings: batterySettingsSchema,
  /** Every device that has answered once, by id, with its history. */
  devices: z.record(z.string().min(1).max(80), knownDeviceSchema)
})
export type BatteryFile = z.infer<typeof batteryFileSchema>

export function createDefaultBatteryFile(): BatteryFile {
  return { version: BATTERY_FILE_VERSION, settings: { ...DEFAULT_BATTERY_SETTINGS }, devices: {} }
}

// ---- notices ---------------------------------------------------------------------------------------------------

export type BatteryAlert = 'low' | 'critical' | 'full'

/** What was already said about one device, so each notice comes once per crossing and not at every reading. */
export interface AlertMemory {
  low: boolean
  critical: boolean
  full: boolean
  wasCharging: boolean
}

export const NO_ALERTS: AlertMemory = { low: false, critical: false, full: false, wasCharging: false }

/** A notice comes back only after the level rose this far above its line (a level that hovers must not repeat it). */
const REARM_MARGIN = 3

export function planAlerts(
  memory: AlertMemory,
  r: { percent: number; charging: boolean },
  settings: Pick<BatterySettings, 'lowThreshold' | 'notifyLow' | 'notifyFull'>
): { alerts: BatteryAlert[]; memory: AlertMemory } {
  const next: AlertMemory = { ...memory, wasCharging: r.charging }
  const alerts: BatteryAlert[] = []
  // Some devices stop saying "charging" the moment they are full: the reading after a charge counts as well.
  const full = (r.charging && r.percent >= 100) || (memory.wasCharging && !r.charging && r.percent >= 98)
  if (full) {
    if (!memory.full && settings.notifyFull) alerts.push('full')
    next.full = true
  } else if (!r.charging || r.percent <= 95) {
    next.full = false
  }
  if (r.charging) {
    next.low = false
    next.critical = false
    return { alerts, memory: next }
  }
  if (r.percent >= settings.lowThreshold + REARM_MARGIN) next.low = false
  if (r.percent >= CRITICAL_PERCENT + REARM_MARGIN) next.critical = false
  if (r.percent <= CRITICAL_PERCENT) {
    // The first reading can already be below both lines: one notice, the stronger one.
    if (!memory.critical && settings.notifyLow) alerts.push('critical')
    next.critical = true
    next.low = true
  } else if (r.percent <= settings.lowThreshold) {
    if (!memory.low && settings.notifyLow) alerts.push('low')
    next.low = true
  }
  return { alerts, memory: next }
}

export function alertText(alert: BatteryAlert, name: string, percent: number, { t, fmt }: Lang): { title: string; body: string } {
  const left = fmt.percent(percent)
  switch (alert) {
    case 'low':
      return { title: t('battery.alert.lowTitle', { device: name }), body: t('battery.alert.lowBody', { percent: left }) }
    case 'critical':
      return { title: t('battery.alert.criticalTitle', { device: name }), body: t('battery.alert.criticalBody', { percent: left }) }
    case 'full':
      return { title: t('battery.alert.fullTitle', { device: name }), body: t('battery.alert.fullBody') }
  }
}

// ---- what the page shows ---------------------------------------------------------------------------------------

/** "absent" = a device that answered before and is not plugged in now (or its receiver is elsewhere). */
export type DeviceState = ReadingState | 'absent'

export interface BatteryDeviceView {
  id: string
  name: string
  kind: BatteryKind
  link: string
  state: DeviceState
  /** The level now, or the last one seen when the device is not "on"; null when it never answered with one. */
  percent: number | null
  charging: boolean
  /** When the level above was read (ms since 1970). */
  seenAt: number | null
  /** On battery at or below the chosen line. */
  low: boolean
  estimate: BatteryEstimate
  /** The last HISTORY_VIEW_MS, thinned for drawing. */
  history: BatterySample[]
}

export const HISTORY_VIEW_MS = 7 * 24 * 3600_000
export const HISTORY_VIEW_POINTS = 400

/** At most `max` points: every n-th one, always with the newest. */
export function thinHistory(history: readonly BatterySample[], max: number): BatterySample[] {
  if (history.length <= max) return [...history]
  const step = Math.ceil(history.length / max)
  const out: BatterySample[] = []
  for (let i = history.length - 1; i >= 0; i -= step) out.push(history[i] as BatterySample)
  return out.reverse()
}

/** The last level a device really answered with, kept by the service while the app runs. */
export interface LastLevel {
  percent: number
  charging: boolean
  at: number
}

/**
 * A device that says nothing this soon after a level is still shown as on. Measured on a Wraith W1: it sends its
 * level every 6 seconds while it moves and stops within seconds of lying still, so "quiet for one reading" is a
 * mouse nobody touched for a moment, not one that is asleep or off.
 */
export const QUIET_GRACE_MS = 5 * 60_000

export function buildDeviceView(
  id: string,
  known: KnownDevice,
  reading: BatteryReading | null,
  settings: Pick<BatterySettings, 'lowThreshold'>,
  now: number,
  lastLevel: LastLevel | null = null
): BatteryDeviceView {
  const point = known.history[known.history.length - 1]
  // The history keeps one point per ten minutes while nothing changes, so the service's own note is the newer one.
  const last: LastLevel | null = lastLevel ?? (point ? { percent: point.p, charging: point.c, at: point.t } : null)
  const live = reading !== null && reading.state === 'on' && reading.percent !== null
  // Only "said nothing" gets the grace: a receiver that says "the headset is off" is believed at once.
  const recent = !live && reading?.state === 'silent' && lastLevel !== null && now - lastLevel.at <= QUIET_GRACE_MS
  const on = live || recent
  const percent = live ? reading.percent : (last?.percent ?? null)
  const charging = live ? reading.charging : recent ? lastLevel.charging : false
  return {
    id,
    name: known.name,
    kind: known.kind,
    link: known.link,
    state: reading === null ? 'absent' : recent ? 'on' : reading.state,
    percent,
    charging,
    seenAt: live ? now : (last?.at ?? null),
    low: on && percent !== null && !charging && percent <= settings.lowThreshold,
    estimate: on ? estimateTimeLeft(known.history, percent, charging) : { kind: 'none' },
    history: thinHistory(
      known.history.filter((h) => now - h.t <= HISTORY_VIEW_MS),
      HISTORY_VIEW_POINTS
    )
  }
}

/** Where the readings come from: this PC's devices, nothing (safe mode asks no device), or a made-up list. */
export type BatteryMode = 'live' | 'safe-mode' | 'fixture'

export interface BatterySnapshot {
  settings: BatterySettings
  devices: BatteryDeviceView[]
  /** When the devices were last asked (ms since 1970); null before the first time. */
  checkedAt: number | null
  mode: BatteryMode
  /** Devices that could not be asked this time, in plain words. */
  problems: string[]
  /** battery.json could not be read: levels are shown, but no history is kept until it is sorted out. */
  loadError: string | null
}

export function stateText(d: Pick<BatteryDeviceView, 'state' | 'charging' | 'kind'>, t: Translate): string {
  switch (d.state) {
    case 'on':
      return d.charging ? t('battery.charging') : t('battery.state.onBattery')
    case 'off':
      return d.kind === 'headset' ? t('battery.state.headsetOff') : t('battery.state.switchedOff')
    case 'silent':
      return t('battery.state.silent')
    case 'absent':
      return t('battery.state.absent')
  }
}

/** "just now", "5 minutes ago", "3 hours ago", "2 days ago". */
export function agoText(at: number, now: number, t: Translate): string {
  const min = Math.floor(Math.max(0, now - at) / 60_000)
  if (min < 1) return t('battery.ago.justNow')
  if (min < 60) return t('battery.ago.minutes', { count: min })
  const h = Math.floor(min / 60)
  if (h < 24) return t('battery.ago.hours', { count: h })
  const d = Math.floor(h / 24)
  return t('battery.ago.days', { count: d })
}

/**
 * How a device is connected, in words. The readers store it in English ("2.4 GHz receiver", "USB cable") in
 * battery.json, so the known values are translated when shown and anything else is shown as it is.
 */
export function linkText(link: string, t: Translate): string {
  if (link === '2.4 GHz receiver') return t('battery.link.receiver')
  if (link === 'USB cable') return t('battery.link.cable')
  return link
}

// ---- the bar on the taskbar ------------------------------------------------------------------------------------

/** One device as the taskbar bar draws it: an icon and "95%". */
export interface TaskbarItem {
  id: string
  kind: BatteryKind
  percent: number
  charging: boolean
  low: boolean
  /** Not on right now (asleep, off): drawn faint, with the last level. */
  dim: boolean
}

export interface TaskbarPayload {
  items: TaskbarItem[]
  /** The taskbar is light (dark text is needed). */
  light: boolean
}

/** What goes on the taskbar: every plugged-in device with a known level. A device that is not connected is left out. */
export function taskbarItems(devices: readonly BatteryDeviceView[]): TaskbarItem[] {
  return devices
    .filter((d) => d.state !== 'absent' && d.percent !== null)
    .map((d) => ({ id: d.id, kind: d.kind, percent: d.percent as number, charging: d.charging, low: d.low, dim: d.state !== 'on' }))
}

/** The width of one item and the gap to the clock's icons, in device-independent pixels (the page draws to these). */
export const TASKBAR_ITEM_WIDTH = 72
export const TASKBAR_GAP = 6

export interface ScreenRect {
  x: number
  y: number
  width: number
  height: number
}

/**
 * Where the bar goes: on a horizontal taskbar, as high as the taskbar, ending just left of the notification area
 * (the ^ arrow, the icons and the clock). Null when there is nothing to show or the taskbar stands upright.
 * All rectangles in device-independent pixels.
 */
export function placeTaskbarBar(taskbar: ScreenRect, notifyArea: ScreenRect | null, itemCount: number): ScreenRect | null {
  if (itemCount <= 0 || taskbar.width <= taskbar.height) return null
  const width = itemCount * TASKBAR_ITEM_WIDTH
  // No notification area found (an Explorer that is restarting): keep clear of where it usually is.
  const right = (notifyArea ? notifyArea.x : taskbar.x + taskbar.width - 200) - TASKBAR_GAP
  const x = Math.max(taskbar.x, right - width)
  return { x: Math.round(x), y: Math.round(taskbar.y), width, height: Math.round(taskbar.height) }
}

/** One short line per device that is on, for the tray: "Arctis Nova 5: 100%", "Wraith W1: 88% (charging)". */
export function trayLines(devices: readonly BatteryDeviceView[], { t, fmt }: Lang): string[] {
  return devices
    .filter((d) => d.state === 'on' && d.percent !== null)
    .map((d) => {
      const line = { device: d.name, percent: fmt.percent(d.percent as number) }
      return d.charging ? t('battery.tray.lineCharging', line) : t('battery.tray.line', line)
    })
}
// battery: end
