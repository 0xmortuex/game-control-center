/**
 * Battery of the wireless headset and mouse, as the main process runs it: ask the devices every 10 seconds (and at
 * once when one reports a change or is plugged in), keep a history per device in battery.json (its own file, its
 * own version), say when a battery is low or full.
 *
 * It only reads. The devices are asked through `read` (the real one is drivers.ts over hid-win.ts; tests and the
 * safe-mode fixture pass their own), and in safe mode without a fixture no device is asked at all.
 */
// battery: begin
import {
  alertText,
  appendSample,
  BATTERY_FILE,
  BATTERY_FILE_VERSION,
  BATTERY_MIGRATIONS,
  batteryFileSchema,
  buildDeviceView,
  createDefaultBatteryFile,
  NO_ALERTS,
  planAlerts,
  trayLines,
  type AlertMemory,
  type BatteryFile,
  type BatteryMode,
  type BatteryReading,
  type BatterySettingsPatch,
  type BatterySnapshot,
  type LastLevel
} from '../../shared/battery'
import { VersionedStore, type VersionedFileSpec } from '../versioned-store'
import { fmt, t } from '../i18n'
import type { RoundResult } from './drivers'

export const BATTERY_SPEC: VersionedFileSpec<BatteryFile> = {
  label: BATTERY_FILE,
  version: BATTERY_FILE_VERSION,
  schema: batteryFileSchema,
  migrations: BATTERY_MIGRATIONS,
  createDefault: createDefaultBatteryFile
}

export const BATTERY_POLL_MS = 10_000
export const BATTERY_PRESENCE_MS = 2000
const FIRST_ROUND_MS = 2000

export interface BatteryDeps {
  filePath: string
  mode: BatteryMode
  /** Ask the devices once. Never called in the "safe-mode" mode. */
  read: () => Promise<RoundResult>
  /**
   * A cheap mark of which devices are plugged in, looked at every `presenceMs`: when it changes (a receiver or a
   * charging cable was plugged in or pulled out) a round runs at once instead of at the next `pollMs`.
   */
  presence?: () => string
  presenceMs?: number
  now: () => number
  emit: (snapshot: BatterySnapshot) => void
  /** A low / almost empty / fully charged notice. */
  notify: (title: string, body: string) => void
  /** A round that failed as a whole (the devices could not be listed, the file could not be written). */
  report: (message: string) => void
  pollMs?: number
}

const KIND_ORDER = { headset: 0, mouse: 1 } as const

export class BatteryService {
  private readonly store: VersionedStore<BatteryFile>
  /** The file as it should be; equal to the store's copy unless the file on disk could not be read. */
  private file: BatteryFile
  private readings = new Map<string, BatteryReading>()
  private readonly alerts = new Map<string, AlertMemory>()
  /** The last level each device really answered with (since the app started). */
  private readonly lastLevels = new Map<string, LastLevel>()
  private problems: string[] = []
  private checkedAt: number | null = null
  private timer: NodeJS.Timeout | null = null
  private first: NodeJS.Timeout | null = null
  private watch: NodeJS.Timeout | null = null
  private mark: string | null = null
  private running: Promise<void> | null = null
  /** Something changed while a round was running: one more round follows it. */
  private again = false

  constructor(private readonly d: BatteryDeps) {
    this.store = VersionedStore.open(d.filePath, BATTERY_SPEC)
    this.file = structuredClone(this.store.get())
  }

  /** Ask now, then every `pollMs`. The timers do not keep the app alive. */
  start(): void {
    if (this.timer) return
    this.first = setTimeout(() => void this.tick(), FIRST_ROUND_MS)
    this.first.unref()
    this.timer = setInterval(() => void this.tick(), this.d.pollMs ?? BATTERY_POLL_MS)
    this.timer.unref()
    if (this.d.presence && this.d.mode === 'live') {
      this.watch = setInterval(() => this.lookForChange(), this.d.presenceMs ?? BATTERY_PRESENCE_MS)
      this.watch.unref()
    }
  }

  stop(): void {
    if (this.first) clearTimeout(this.first)
    if (this.timer) clearInterval(this.timer)
    if (this.watch) clearInterval(this.watch)
    this.first = null
    this.timer = null
    this.watch = null
  }

  /**
   * Something changed (a device that is listened to reported a new level, a cable was plugged in): ask the devices
   * now instead of at the next round. Never raises; when a round is running, one more follows it.
   */
  poke(): void {
    if (this.running) this.again = true
    else void this.tick()
  }

  private lookForChange(): void {
    if (!this.d.presence || !this.file.settings.enabled) return
    let mark: string
    try {
      mark = this.d.presence()
    } catch (err) {
      // Said once, then the look-out stops: the rounds go on and report their own failures.
      this.d.report(t('battery.report.watchStopped', { error: err instanceof Error ? err.message : String(err) }))
      if (this.watch) clearInterval(this.watch)
      this.watch = null
      return
    }
    const changed = this.mark !== null && mark !== this.mark
    this.mark = mark
    if (changed) this.poke()
  }

  snapshot(): BatterySnapshot {
    const now = this.d.now()
    const devices = Object.entries(this.file.devices)
      .map(([id, known]) => buildDeviceView(id, known, this.readings.get(id) ?? null, this.file.settings, now, this.lastLevels.get(id) ?? null))
      .sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.name.localeCompare(b.name, 'en'))
    return { settings: { ...this.file.settings }, devices, checkedAt: this.checkedAt, mode: this.d.mode, problems: [...this.problems], loadError: this.store.loadError }
  }

  /** The lines the tray shows; empty while nothing is on. */
  trayLines(): string[] {
    return trayLines(this.snapshot().devices, { t, fmt: fmt() })
  }

  /** Ask the devices now (joins a round that is already running). A failure is reported, not thrown. */
  async refresh(): Promise<BatterySnapshot> {
    await this.tick()
    return this.snapshot()
  }

  set(patch: BatterySettingsPatch): BatterySnapshot {
    const next: BatteryFile = { ...this.file, settings: { ...this.file.settings, ...patch } }
    // Raises when battery.json could not be read: a setting that cannot be saved is not pretended.
    this.store.update(() => next)
    const turnedOn = next.settings.enabled && !this.file.settings.enabled
    this.file = next
    if (!next.settings.enabled) {
      this.readings = new Map()
      this.problems = []
    }
    this.d.emit(this.snapshot())
    if (turnedOn) void this.tick()
    return this.snapshot()
  }

  /** battery.json could not be read: move it aside (never deleted) and start empty. */
  resetBroken(): BatterySnapshot {
    this.store.resetBroken(this.d.now)
    this.file = structuredClone(this.store.get())
    this.d.emit(this.snapshot())
    return this.snapshot()
  }

  private tick(): Promise<void> {
    this.running ??= this.round()
      .catch((err: unknown) => this.d.report(t('battery.report.failed', { error: err instanceof Error ? err.message : String(err) })))
      .finally(() => {
        this.running = null
        if (this.again) {
          this.again = false
          void this.tick()
        }
      })
    return this.running
  }

  private async round(): Promise<void> {
    if (this.d.mode === 'safe-mode' || !this.file.settings.enabled) return
    const result = await this.d.read()
    // Switched off while the devices were being asked: the answer is dropped.
    if (!this.file.settings.enabled) return
    const now = this.d.now()
    this.checkedAt = now
    this.problems = result.problems
    this.readings = new Map(result.readings.map((r) => [r.id, r]))
    let dirty = false
    const due: { title: string; body: string }[] = []
    for (const r of result.readings) {
      const known = this.file.devices[r.id]
      const history = known?.history ?? []
      const on = r.state === 'on' && r.percent !== null
      const nextHistory = on ? appendSample(history, { t: now, p: r.percent as number, c: r.charging }) : history
      if (!known || known.name !== r.name || known.kind !== r.kind || known.link !== r.link || nextHistory !== history) {
        this.file.devices[r.id] = { name: r.name, kind: r.kind, link: r.link, history: [...nextHistory] }
        dirty = true
      }
      if (on) {
        this.lastLevels.set(r.id, { percent: r.percent as number, charging: r.charging, at: now })
        const plan = planAlerts(this.alerts.get(r.id) ?? NO_ALERTS, { percent: r.percent as number, charging: r.charging }, this.file.settings)
        this.alerts.set(r.id, plan.memory)
        for (const a of plan.alerts) due.push(alertText(a, r.name, r.percent as number, { t, fmt: fmt() }))
      }
    }
    // The levels are shown and the notices sent even when the history could not be written; the failure is then reported.
    this.d.emit(this.snapshot())
    for (const n of due) this.d.notify(n.title, n.body)
    if (dirty && !this.store.loadError) this.store.update(() => this.file)
  }
}
// battery: end
