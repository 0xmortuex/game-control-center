/**
 * Quick actions: runs the strip's buttons and the optional global hotkeys. Every action calls
 * something the app already had (`QuickDeps`); nothing here changes the system by itself.
 *
 * The hotkeys that are new (bypass, restore boost, microphone) live in quick.json, which has its
 * own version. They are registered with Windows through the same global-shortcut mechanism as the
 * overlay, gamma and sound hotkeys, after the same rules (src/shared/sound-hotkeys.ts), and each
 * says why it is not active ("taken by another app", a clash, a reserved key).
 */
import type { AppHotkey } from '../../shared/sound-hotkeys'
import { prettyAccelerator } from '../../shared/sound-hotkeys'
import {
  buildQuickActions,
  checkQuickHotkey,
  createDefaultQuickFile,
  findQuickProblems,
  otherHotkeys,
  ownHotkeyBindings,
  quickBypassProfile,
  quickFileSchema,
  QUICK_FILE_VERSION,
  quickLabel,
  type QuickActionId,
  type QuickFile,
  type QuickOwnId,
  type QuickState
} from '../../shared/quick-actions'
import type { AppData } from '../../shared/schemas'
import type { AppStatus } from '../../shared/types'
import { VersionedStore, type VersionedFileSpec } from '../versioned-store'
import { t } from '../i18n'

/** Upgrade steps from older quick.json versions. Empty while version 1 is the only one. */
export const QUICK_MIGRATIONS: Record<number, (raw: unknown) => unknown> = {}

export const QUICK_SPEC: VersionedFileSpec<QuickFile> = {
  label: 'quick.json',
  version: QUICK_FILE_VERSION,
  schema: quickFileSchema,
  migrations: QUICK_MIGRATIONS,
  createDefault: createDefaultQuickFile
}

export interface QuickRegistrar {
  /** Returns false when Windows (another app) already owns the key. */
  register(accelerator: string, callback: () => void): boolean
  unregister(accelerator: string): void
}

export interface QuickDeps {
  filePath: string
  /** A reason no hotkey is registered (safe mode), or null. */
  hotkeysOff: string | null
  registrar: QuickRegistrar
  data: () => AppData
  status: () => AppStatus
  /** The Sounds feature's view, or null when it is not running. */
  sounds: () => QuickState['sounds']
  /** The hotkeys the Sounds feature owns (every sound, category and Stop all), named for sentences. */
  soundHotkeys: () => AppHotkey[]
  mic: () => QuickState['mic']
  // what the actions do: the same calls the page buttons and the tray make
  startBypass: (profileId: string) => Promise<void>
  stopBypass: () => Promise<void>
  /** Resolves to the errors of the restore (empty = clean). */
  restoreBoost: () => Promise<string[]>
  toggleGamma: () => void
  toggleCrosshair: () => void
  toggleOverlay: () => void
  stopSounds: () => Promise<void>
  startMic: () => Promise<void>
  stopMic: () => Promise<void>
  /** A hotkey press failed: shown as the dashboard's "Last problem". */
  reportError: (message: string) => void
  /** The state changed: tell the page and the tray. */
  changed: (state: QuickState) => void
}

export class QuickService {
  private readonly store: VersionedStore<QuickFile>
  private registered: string[] = []
  private problems: Record<QuickOwnId, string | null> = { bypass: null, 'boost-restore': null, mic: null }
  /** Actions that are still working: a second press of the same one meanwhile is dropped, not an error. */
  private readonly inFlight = new Set<QuickActionId>()

  constructor(private readonly d: QuickDeps) {
    this.store = VersionedStore.open(d.filePath, QUICK_SPEC)
  }

  state(): QuickState {
    return {
      file: this.store.get(),
      problems: { ...this.problems },
      sounds: this.d.sounds(),
      mic: this.d.mic(),
      loadError: this.store.loadError
    }
  }

  /** Keys the rest of the app owns (named for a sentence). */
  private others(): AppHotkey[] {
    return otherHotkeys(this.d.data(), this.d.soundHotkeys(), t)
  }

  /** The keys quick actions hold, for the Sounds page's own conflict check. */
  ownHotkeysNamed(): AppHotkey[] {
    return ownHotkeyBindings(this.store.get()).map((b) => ({ name: t('dashboard.quick.quickActionName', { action: quickLabel(b.id, t) }), accelerator: b.accelerator }))
  }

  /** Register the saved hotkeys. Call after anything that clears every global shortcut. */
  applyHotkeys(): void {
    for (const a of this.registered) this.d.registrar.unregister(a)
    this.registered = []
    const file = this.store.get()
    const next: Record<QuickOwnId, string | null> = { bypass: null, 'boost-restore': null, mic: null }
    if (this.d.hotkeysOff !== null) {
      for (const b of ownHotkeyBindings(file)) next[b.id] = this.d.hotkeysOff
    } else {
      const static_ = findQuickProblems(file, this.others(), t)
      for (const b of ownHotkeyBindings(file)) {
        const problem = static_.get(b.id)
        if (problem) {
          next[b.id] = problem
          continue
        }
        const ok = this.d.registrar.register(b.accelerator, () => this.press(b.id))
        if (ok) this.registered.push(b.accelerator)
        else next[b.id] = t('dashboard.quick.takenByApp', { keys: prettyAccelerator(b.accelerator) })
      }
    }
    this.problems = next
    this.d.changed(this.state())
  }

  private press(id: QuickOwnId): void {
    void this.run(id).catch((err: unknown) => this.d.reportError(t('dashboard.quick.pressFailed', { action: quickLabel(id, t), error: (err as Error).message })))
  }

  shutdown(): void {
    for (const a of this.registered) this.d.registrar.unregister(a)
    this.registered = []
  }

  // ---- changes -----------------------------------------------------------------------------

  /** Set or clear a hotkey. Raises with the reason when the key is reserved or already used. */
  setHotkey(id: QuickOwnId, accelerator: string | null): QuickState {
    if (accelerator !== null) {
      const reason = checkQuickHotkey(accelerator, id, this.store.get(), this.others(), t)
      if (reason) throw new Error(reason)
    }
    this.store.update((f) => ({ ...f, hotkeys: { ...f.hotkeys, [id]: accelerator } }))
    this.applyHotkeys()
    return this.state()
  }

  setBypassProfile(profileId: string | null): QuickState {
    if (profileId !== null && !this.d.data().bypassProfiles.some((p) => p.id === profileId)) throw new Error(t('dashboard.quick.noSuchProfile', { id: profileId }))
    this.store.update((f) => ({ ...f, bypassProfileId: profileId }))
    this.d.changed(this.state())
    return this.state()
  }

  resetBroken(): QuickState {
    this.store.resetBroken()
    this.applyHotkeys()
    return this.state()
  }

  // ---- running -----------------------------------------------------------------------------

  /** Run one action. Raises (with the reason) when it is not available, and when the action itself fails. */
  async run(id: QuickActionId): Promise<void> {
    // A hotkey pressed twice quickly, or a hotkey and a button together: the first press is doing the work.
    // Without this the second one saw "starting" and raised a red "not available" for a harmless double press.
    if (this.inFlight.has(id)) return
    this.inFlight.add(id)
    try {
      await this.runOnce(id)
    } finally {
      this.inFlight.delete(id)
    }
  }

  private async runOnce(id: QuickActionId): Promise<void> {
    const status = this.d.status()
    const data = this.d.data()
    const state = this.state()
    const view = buildQuickActions({ status, data, state }, t).find((v) => v.id === id)
    if (!view) throw new Error(t('dashboard.quick.notOnPc', { action: quickLabel(id, t) }))
    if (!view.available) throw new Error(view.unavailableReason ?? t('dashboard.quick.notNow', { action: view.label }))
    switch (id) {
      case 'bypass': {
        if (status.bypass.state === 'running') {
          await this.d.stopBypass()
          return
        }
        const profile = quickBypassProfile(data, state.file)
        if (!profile) throw new Error(t('dashboard.quick.noProfile'))
        await this.d.startBypass(profile.id)
        return
      }
      case 'boost-restore': {
        const errors = await this.d.restoreBoost()
        if (errors.length > 0) throw new Error(t('dashboard.quick.restoreProblems', { errors: errors.join('; ') }))
        return
      }
      case 'gamma':
        this.d.toggleGamma()
        return
      case 'crosshair':
        this.d.toggleCrosshair()
        return
      case 'overlay':
        this.d.toggleOverlay()
        return
      case 'sounds-stop':
        await this.d.stopSounds()
        return
      case 'mic':
        if (state.mic?.running) await this.d.stopMic()
        else await this.d.startMic()
        return
    }
  }
}
