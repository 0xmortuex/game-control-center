/**
 * The Microphone feature, behind the IPC channels mic:*. Glue between the
 * engine manager, mic.json, the conflict check and the page. Everything that
 * touches the system is injected, so the tests run it against a fake engine.
 */
import fs from 'node:fs'
import path from 'node:path'
import {
  applyMicPatch,
  applyMicPreset,
  MIC_BOOL_KEYS,
  MIC_ENGINE_FILE,
  MIC_FILE,
  MIC_NAME_KEYS,
  MIC_NUMERIC_KEYS,
  MIC_PRESET_NAMES,
  MIC_PRESET_VALUES,
  type MicAppOptions,
  type MicConflict,
  type MicImportResult,
  type MicMeters,
  type MicPresetName,
  type MicSettings,
  type MicSettingsPatch,
  type MicSnapshot,
  type MicStatus
} from '../../shared/mic'
import { DEFAULT_IMPORT_FILE, describeConflict, engineHashWarning, findMicConflicts, hashFileSha256, locateEngine } from './discovery'
import { EngineManager, type EngineManagerOptions, type EngineChild, type LaunchSpec } from './engine-manager'
import { analyseMicTest, type MicTestFrame, type MicTestResult } from '../../shared/audio-test'
import type { MicDucker } from '../../shared/audio-duck'
import type { EngineClamp } from './protocol'
import { MicStore, readMicboostSettings, writeEngineSettingsFile, type ParsedImport } from './mic-store'
import { buildMicTrayItems, type MicTrayActions } from './tray-items'
import type { MenuItemConstructorOptions } from 'electron'
import { t } from '../i18n'

export interface MicServiceDeps {
  dataDir: string
  safeMode: boolean
  /** The folder that holds engine\micboost-engine.exe in an install. */
  resourcesDir: string
  homeDir: string
  /** The node/electron binary used to run a script engine (safe mode and tests only). */
  execPath: string
  ownPids: ReadonlySet<number>
  log: (line: string) => void
  listProcesses: () => Promise<{ pid: number; name: string }[]>
  processPaths: (pids: readonly number[]) => Promise<Map<number, string | null>>
  pushState: (snapshot: MicSnapshot) => void
  pushMeters: (meters: MicMeters) => void
  browse: (kind: 'import' | 'engine') => Promise<string | null>
  exists?: (p: string) => boolean
  hashFile?: (p: string) => Promise<string>
  readImport?: (file: string, base: MicSettings) => ParsedImport
  spawn?: (spec: LaunchSpec) => EngineChild
  manager?: Partial<Omit<EngineManagerOptions, 'launch' | 'log' | 'spawn'>>
  /** The tray should rebuild its menu. */
  trayChanged?: () => void
  /** How often the start at app start looks again for a device that was not there. Default 5 s. */
  autoStartRetryMs?: number
}

const SCRIPT_ENGINE = /\.(mjs|cjs|js)$/i

/** Start refused because another micboost process holds the cable. Recognised by its class, never by its (translated) text. */
export class MicConflictError extends Error {
  override name = 'MicConflictError'
}

export class MicService {
  readonly store: MicStore
  readonly manager: EngineManager
  readonly engineSettingsPath: string
  private conflict: MicConflict | null = null
  private serviceError: string | null = null
  /** The service error is about a conflict (directly or from a background start), so a cleared conflict clears it. */
  private serviceErrorIsConflict = false
  private clamped: EngineClamp[] = []
  private subscribed = false
  private conflictCheckedOnce = false
  private hashWarning: { path: string; text: string | null } | null = null
  private hashing: string | null = null
  /** The "duck while a sound plays" ramp, when the Audio hub connected one. */
  private ducker: MicDucker | null = null
  /** Set while the start at app start waits for a device that was not there (see autoStart). */
  private autoStartWaiting = false
  private autoStartTimer: NodeJS.Timeout | null = null
  private autoStartWaitLogged = false

  constructor(private readonly deps: MicServiceDeps) {
    this.engineSettingsPath = path.join(deps.dataDir, MIC_ENGINE_FILE)
    this.store = MicStore.open(path.join(deps.dataDir, MIC_FILE))
    this.manager = new EngineManager({
      ...deps.manager,
      log: (line) => deps.log(line),
      launch: () => this.launchSpec(),
      ...(deps.spawn ? { spawn: deps.spawn } : {})
    })
    this.manager.on('status', () => this.push())
    this.manager.on('settings', (settings, clamped) => {
      this.clamped = clamped
      // While the microphone is lowered for a sound, the engine's echo carries the lowered number;
      // the app's file must keep the real one.
      this.store.setSettings(this.ducker ? this.ducker.overlay(settings) : settings)
      this.push()
    })
    this.manager.on('meters', (m) => {
      if (this.subscribed) deps.pushMeters(m)
    })
  }

  // ---- state -----------------------------------------------------------------

  private locate(): ReturnType<typeof locateEngine> {
    return locateEngine({
      setting: this.store.get().app.enginePath,
      resourcesDir: this.deps.resourcesDir,
      homeDir: this.deps.homeDir,
      exists: this.deps.exists ?? ((p) => fs.existsSync(p))
    })
  }

  status(): MicStatus {
    const m = this.manager.status()
    const engine = this.locate()
    const settingNote =
      engine.tried[0]?.source === 'setting' && !engine.tried[0].exists ? t('mic.error.engineFileMissing', { path: engine.tried[0].path }) : null
    return {
      phase: m.phase,
      running: m.running,
      monitoring: m.monitoring,
      error: m.error ?? this.serviceError ?? (engine.path === null ? engineNotFoundMessage(engine) : settingNote),
      engineVersion: m.version,
      restarts: m.restarts,
      devices: m.devices,
      conflict: this.conflict,
      safeMode: this.deps.safeMode,
      engine,
      engineWarning: this.hashWarning !== null && this.hashWarning.path === engine.path ? this.hashWarning.text : null
    }
  }

  snapshot(): MicSnapshot {
    const file = this.store.get()
    return {
      status: this.status(),
      settings: file.settings,
      app: file.app,
      extraKeys: Object.keys(file.extra),
      clamped: this.clamped,
      engineSettingsPath: this.engineSettingsPath
    }
  }

  private push(): void {
    this.deps.pushState(this.snapshot())
    this.deps.trayChanged?.()
  }

  subscribe(on: boolean): MicSnapshot {
    this.subscribed = on
    if (on) void this.warmUp()
    return this.snapshot()
  }

  /** Compare the engine exe with the build this page was tested with. Warns; never blocks. Script engines are skipped. */
  private async checkHash(): Promise<void> {
    const p = this.locate().path
    if (p === null || SCRIPT_ENGINE.test(p) || this.hashing === p || this.hashWarning?.path === p) return
    this.hashing = p
    try {
      const sha = await (this.deps.hashFile ?? hashFileSha256)(p)
      this.hashWarning = { path: p, text: engineHashWarning(p, sha) }
      if (this.hashWarning.text) this.deps.log(`mic: ${this.hashWarning.text}`)
    } catch (err) {
      this.deps.log(`mic: could not check the engine file: ${(err as Error).message}`)
    } finally {
      this.hashing = null
    }
    this.push()
  }

  /** Opening the page starts an idle engine (no audio) so the device lists are real. */
  private async warmUp(): Promise<void> {
    void this.checkHash()
    try {
      if (this.manager.status().phase !== 'idle') {
        if (!this.conflictCheckedOnce) await this.checkConflict()
        return
      }
      await this.ensureAllowed()
      await this.manager.ensure()
    } catch (err) {
      this.deps.log(`mic: engine not started when the page opened: ${(err as Error).message}`)
      this.push()
    }
  }

  // ---- launching -------------------------------------------------------------

  private launchSpec(): LaunchSpec {
    const loc = this.locate()
    if (loc.path === null) throw new Error(engineNotFoundMessage(loc))
    this.store.flush()
    writeEngineSettingsFile(this.engineSettingsPath, this.store.get().settings)
    const args = ['--settings', this.engineSettingsPath]
    const env: NodeJS.ProcessEnv = { ...process.env }
    // Safe mode never opens a real audio device: the engine's own synthetic microphone is used.
    if (this.deps.safeMode) env['MICBOOST_FAKE_AUDIO'] = '1'
    if (SCRIPT_ENGINE.test(loc.path)) {
      if (!this.deps.safeMode) throw new Error(t('mic.error.script', { path: loc.path }))
      env['ELECTRON_RUN_AS_NODE'] = '1'
      return { command: this.deps.execPath, args: [loc.path, ...args], env }
    }
    return { command: loc.path, args, env }
  }

  /** Refuse (with a plain explanation) when another micboost process would share the cable. Safe mode only reports. */
  private async ensureAllowed(): Promise<void> {
    // Names first (fast, on every Start); the slower path lookup only when there is something to report.
    let c = await this.checkConflict(false)
    if (c.processes.length > 0) c = await this.checkConflict(true)
    if (c.processes.length > 0 && !this.deps.safeMode) {
      this.serviceError = describeConflict(c)
      this.serviceErrorIsConflict = true
      this.push()
      throw new MicConflictError(this.serviceError)
    }
    this.serviceError = null
    this.serviceErrorIsConflict = false
  }

  async checkConflict(withPaths = true): Promise<MicConflict> {
    const c = await findMicConflicts({
      list: this.deps.listProcesses,
      paths: this.deps.processPaths,
      ownPids: this.deps.ownPids,
      engineAlive: this.manager.alive,
      withPaths
    })
    this.conflict = c
    this.conflictCheckedOnce = true
    if (c.processes.length === 0 && this.serviceError !== null && this.serviceErrorIsConflict) {
      this.serviceError = null
      this.serviceErrorIsConflict = false
    }
    this.push()
    return c
  }

  // ---- commands --------------------------------------------------------------

  async start(): Promise<void> {
    void this.checkHash()
    await this.ensureAllowed()
    await this.manager.start()
  }

  async stop(): Promise<void> {
    this.cancelAutoStartWait() // an explicit Stop also ends the wait for a device at app start
    await this.manager.stop()
    this.store.flush()
  }

  /** Connect the ducking ramp: settings echoes are corrected through it and the app's own changes re-base it. */
  attachDucker(ducker: MicDucker): void {
    this.ducker = ducker
  }

  async setPreset(name: MicPresetName): Promise<void> {
    if (!(MIC_PRESET_NAMES as readonly string[]).includes(name)) throw new Error(`unknown preset "${name}"`)
    const before = this.store.get().settings
    this.store.setSettings(applyMicPreset(before, name))
    this.ducker?.rebase()
    this.push()
    const phase = this.manager.status().phase
    if (phase === 'ready' || phase === 'starting') {
      try {
        await this.manager.ensure()
        await this.manager.preset(name)
        this.ducker?.reapply() // a sound may still be playing: lower the new level again
      } catch (err) {
        this.store.setSettings(before)
        this.push()
        throw err
      }
    }
  }

  async set(patch: MicSettingsPatch): Promise<void> {
    const before = this.store.get().settings
    this.store.setSettings(applyMicPatch(before, patch))
    this.ducker?.rebase()
    this.push()
    const phase = this.manager.status().phase
    if (phase === 'ready' || phase === 'starting') {
      try {
        await this.manager.ensure()
        await this.manager.set(patch)
        this.ducker?.reapply() // a sound may still be playing: lower the new level again
      } catch (err) {
        this.store.setSettings(before)
        this.push()
        throw err
      }
    }
  }

  async monitor(on: boolean): Promise<void> {
    if (on && !this.manager.status().running) throw new Error(t('mic.error.startFirst'))
    await this.manager.monitor(on)
  }

  async refreshDevices(): Promise<void> {
    await this.ensureAllowed()
    await this.manager.devicesList(true)
  }

  saveApp(patch: Partial<MicAppOptions>): MicSnapshot {
    this.store.setApp(patch)
    this.push()
    return this.snapshot()
  }

  /**
   * Put a whole earlier settings object back (a game's preset ending). Stored first, then sent: the
   * numbers through `set`, then the preset name when it was one of the five, so the engine reads
   * "Clear" again and not "Custom". Does nothing to the engine while it is not up.
   */
  async restoreSettings(saved: MicSettings): Promise<void> {
    this.store.setSettings(saved)
    this.ducker?.rebase()
    this.push()
    const phase = this.manager.status().phase
    if (phase !== 'ready' && phase !== 'starting') return
    await this.manager.ensure()
    await this.manager.set(sendableSettings(saved))
    if ((MIC_PRESET_NAMES as readonly string[]).includes(saved.preset)) await this.manager.preset(saved.preset)
    this.ducker?.reapply()
  }

  /**
   * "Test my mic": reads the engine's level meters for a few seconds and gives a verdict. When the
   * microphone is stopped, it is started for the test and stopped again; nothing is recorded.
   */
  async testMic(durationMs = 5000, now: () => number = Date.now): Promise<MicTestResult> {
    const wasRunning = this.manager.status().running
    if (!wasRunning) await this.start()
    const frames: MicTestFrame[] = []
    const onMeters = (m: MicMeters): void => {
      frames.push({ micDb: m.mic_db, micPeakDb: m.mic_peak_db, roomFloorDb: m.room_floor_db, talking: m.talking, clipped: m.clipped })
    }
    this.manager.on('meters', onMeters)
    try {
      const end = now() + durationMs
      while (now() < end) await new Promise((r) => setTimeout(r, 50))
    } finally {
      this.manager.off('meters', onMeters)
      if (!wasRunning) await this.stop().catch((err: unknown) => this.deps.log(`mic: could not stop the microphone after the test: ${(err as Error).message}`))
    }
    return analyseMicTest(frames, t)
  }

  async importFrom(file: string | null): Promise<MicImportResult> {
    const source = file ?? this.store.get().app.importPath ?? DEFAULT_IMPORT_FILE(this.deps.homeDir)
    const read = this.deps.readImport ?? readMicboostSettings
    const parsed = read(source, this.store.get().settings) // read only; throws MicImportError with the reason
    this.store.replaceImported(parsed.settings, parsed.extra, source)
    this.ducker?.rebase()
    this.clamped = []
    this.push()
    const phase = this.manager.status().phase
    if (phase === 'ready' || phase === 'starting') {
      await this.manager.ensure()
      await this.manager.set(sendableSettings(parsed.settings))
      const named = parsed.settings.preset
      const values = (MIC_PRESET_VALUES as Record<string, Partial<MicSettings> | undefined>)[named]
      if (values && Object.entries(values).every(([k, v]) => (parsed.settings as unknown as Record<string, unknown>)[k] === v)) {
        await this.manager.preset(named)
      }
      this.ducker?.reapply()
    }
    return { path: source, ...parsed.result }
  }

  browse(kind: 'import' | 'engine'): Promise<string | null> {
    return this.deps.browse(kind)
  }

  // ---- tray ------------------------------------------------------------------

  trayItems(): MenuItemConstructorOptions[] {
    const actions: MicTrayActions = {
      start: () => void this.start().catch((e: unknown) => this.reportBackground('start', e)),
      stop: () => void this.stop().catch((e: unknown) => this.reportBackground('stop', e)),
      setPreset: (name) => void this.setPreset(name).catch((e: unknown) => this.reportBackground('preset', e))
    }
    return buildMicTrayItems({ status: this.status(), preset: this.store.get().settings.preset }, actions)
  }

  private reportBackground(what: 'start' | 'stop' | 'preset' | 'autoStart', err: unknown): void {
    const message = (err as Error).message
    this.serviceError = t('mic.error.background', { action: t(`mic.action.${what}`), message })
    this.serviceErrorIsConflict = err instanceof MicConflictError
    this.deps.log(`mic: ${what} failed: ${message}`)
    this.push()
  }

  // ---- lifecycle -------------------------------------------------------------

  /**
   * At app start, when the option is on. Failures are shown on the page; they never stop the app.
   * When the start fails because the microphone or the cable is not plugged in yet (a wireless
   * dongle that is still elsewhere), the service keeps looking and starts once they are there.
   */
  autoStart(): void {
    if (!this.store.get().app.startProcessing) return
    void this.start().catch((e: unknown) => {
      this.reportBackground('autoStart', e)
      this.autoStartWaiting = true
      this.scheduleAutoStartCheck()
    })
  }

  private scheduleAutoStartCheck(): void {
    this.autoStartTimer = setTimeout(() => {
      this.autoStartTimer = null
      void this.startWhenDevicesAppear().catch((e: unknown) => {
        this.autoStartWaiting = false
        this.reportBackground('autoStart', e)
      })
    }, this.deps.autoStartRetryMs ?? 5000)
    this.autoStartTimer.unref()
  }

  private cancelAutoStartWait(): void {
    this.autoStartWaiting = false
    if (this.autoStartTimer) clearTimeout(this.autoStartTimer)
    this.autoStartTimer = null
  }

  /**
   * One look for the devices the failed start at app start named. Still missing: look again later.
   * All there: start, once; a failure then is not a missing device, so it is reported and the wait ends.
   */
  private async startWhenDevicesAppear(): Promise<void> {
    const m = this.manager.status()
    // started by hand meanwhile, or the engine itself is not up: nothing left to wait for
    if (m.running || m.phase !== 'ready') {
      this.autoStartWaiting = false
      return
    }
    // refresh: the engine only sees devices that existed when it last looked
    const devices = await this.manager.devicesList(true)
    if (!this.autoStartWaiting) return // Stop or a shutdown came while the engine answered
    const { input_name, output_name } = this.store.get().settings
    const missing: string[] = []
    if (input_name !== null && !devices.inputs.includes(input_name)) missing.push(input_name)
    if (output_name !== null && !devices.outputs.includes(output_name)) missing.push(output_name)
    if (missing.length > 0) {
      if (!this.autoStartWaitLogged) {
        this.autoStartWaitLogged = true
        this.deps.log(`mic: not plugged in yet: ${missing.join('; ')}. Microphone processing starts when it is there.`)
      }
      this.scheduleAutoStartCheck()
      return
    }
    this.autoStartWaiting = false
    await this.start()
    this.deps.log('mic: the devices are there now; microphone processing started')
  }

  async shutdown(): Promise<string[]> {
    this.cancelAutoStartWait()
    this.store.flush()
    return this.manager.shutdown()
  }
}

function engineNotFoundMessage(loc: { tried: { path: string }[] }): string {
  return t('mic.error.engineNotFound', { paths: loc.tried.map((tried) => tried.path).join('; ') })
}

/** The keys of a settings object the engine accepts in "set" (names only when they are real strings). */
export function sendableSettings(s: MicSettings): MicSettingsPatch {
  const out: Record<string, unknown> = {}
  const rec = s as unknown as Record<string, unknown>
  for (const k of [...MIC_NUMERIC_KEYS, ...MIC_BOOL_KEYS]) out[k] = rec[k]
  for (const k of MIC_NAME_KEYS) if (typeof rec[k] === 'string' && rec[k] !== '') out[k] = rec[k]
  return out as MicSettingsPatch
}
