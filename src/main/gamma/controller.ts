/**
 * Applies gamma presets and guarantees the original ramp comes back.
 * Before the first change the current ramp is saved to a restore file; it is
 * written back on Off, on quit, on a crash handler, and on the next start if
 * the app died without restoring. The device and the file are injected.
 */
import { z } from 'zod'
import type { GammaPresetId, GammaSettings } from '../../shared/schemas'
import { buildRamp, rampFromArray, rampToArray, RAMP_LENGTH } from '../../shared/gamma-curve'

export interface GammaDevice {
  read(): Uint16Array
  write(ramp: Uint16Array): void
}

export const gammaRestoreSchema = z.object({
  ramp: z.array(z.number().int().min(0).max(65535)).length(RAMP_LENGTH),
  savedAt: z.string()
})
export type GammaRestoreFile = z.infer<typeof gammaRestoreSchema>

export interface RestoreStore {
  load(): GammaRestoreFile | null
  save(data: GammaRestoreFile): void
  clear(): void
}

export interface GammaStatus {
  active: GammaPresetId
  settings: GammaSettings | null
}

export class GammaController {
  private status: GammaStatus = { active: 'off', settings: null }

  constructor(
    private readonly device: GammaDevice,
    private readonly store: RestoreStore,
    private readonly now: () => Date = () => new Date()
  ) {}

  getStatus(): GammaStatus {
    return this.status
  }

  /** Called once at startup: put back a ramp left over from a crash. Returns true if it restored one. */
  recoverOnStartup(): boolean {
    const saved = this.store.load()
    if (!saved) return false
    this.device.write(rampFromArray(saved.ramp))
    this.store.clear()
    this.status = { active: 'off', settings: null }
    return true
  }

  apply(preset: GammaPresetId, settings: GammaSettings): void {
    if (preset === 'off') {
      this.restore()
      return
    }
    if (!this.store.load()) {
      this.store.save({ ramp: rampToArray(this.device.read()), savedAt: this.now().toISOString() })
    }
    this.device.write(buildRamp(settings))
    this.status = { active: preset, settings }
  }

  /** Put the original ramp back. No-op when nothing was changed. */
  restore(): void {
    const saved = this.store.load()
    if (saved) {
      this.device.write(rampFromArray(saved.ramp))
      this.store.clear()
    }
    this.status = { active: 'off', settings: null }
  }

  toggle(preset: Exclude<GammaPresetId, 'off'>, settings: GammaSettings): void {
    if (this.status.active === 'off') this.apply(preset, settings)
    else this.restore()
  }
}
