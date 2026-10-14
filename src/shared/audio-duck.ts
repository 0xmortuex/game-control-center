/**
 * "Duck the microphone while a sound plays": the math and the ramp.
 *
 * What it changes: ONE number of the microphone engine, through its normal `set` command: the
 * loudness target while "Steady volume" is on, the fixed gain while it is off. It goes down by the
 * chosen dB over the attack time and comes back over the release time.
 *
 * The rules that keep it harmless:
 *  - the app's own copy of the settings (mic.json) is the truth; a ducked value is never saved
 *    (`overlay()` puts the real number back into every settings echo the engine sends);
 *  - coming back sends the exact number that was there, not a computed one;
 *  - a release that arrives while the microphone is still going down turns around from where it is;
 *  - when the engine crashed or stopped, the app's copy already holds the real value, so recovery is
 *    "forget the duck", and if a sound is still playing when the engine is back, it ducks again.
 *
 * Pure: the engine, the clock and the error report are injected, so the tests run it with fakes.
 */
import { MIC_RANGES, type MicSettings } from './mic'

/** One ramp step. Short enough to sound smooth, long enough not to flood the engine with commands. */
export const DUCK_STEP_MS = 40

export type DuckKey = 'target' | 'gain'

/** Which number is the microphone's level: the loudness target with Steady volume on, else the fixed gain. */
export function duckKeyFor(settings: Pick<MicSettings, 'auto_level'>): DuckKey {
  return settings.auto_level ? 'target' : 'gain'
}

const round1 = (n: number): number => Math.round(n * 10) / 10

/** The value at the bottom of the duck: `amountDb` lower, kept inside the engine's range. */
export function duckedValue(key: DuckKey, base: number, amountDb: number): number {
  const [lo, hi] = MIC_RANGES[key]
  return round1(Math.min(hi, Math.max(lo, base - Math.max(0, amountDb))))
}

/** How many dB the microphone really goes down (less than asked when the range's floor stops it). */
export function duckDepthDb(key: DuckKey, base: number, amountDb: number): number {
  return Math.max(0, round1(base - duckedValue(key, base, amountDb)))
}

export interface DuckOptions {
  amountDb: number
  attackMs: number
  releaseMs: number
}

export interface DuckTarget {
  /** The app's own copy of the microphone settings: what the sliders say, never a ducked value. */
  base(): MicSettings
  /** The engine is up and audio is flowing. Only then is there anything to lower. */
  live(): boolean
  /** The engine process is up and answering (audio may be stopped). Only then can a value be sent or put back. */
  reachable(): boolean
  /** Send a partial settings object to the engine. Must not start the engine. */
  send(patch: Partial<MicSettings>): Promise<void>
  /** Put the exact values back, then the preset name when the sound was one of the five presets. */
  restore(patch: Partial<MicSettings>, presetName: string | null): Promise<void>
}

export interface DuckTimers {
  set(fn: () => void, ms: number): unknown
  clear(handle: unknown): void
}

const realTimers: DuckTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>)
}

interface Saved {
  key: DuckKey
  /** The exact value (and preset name) to give back. */
  value: number
  preset: string
  depthDb: number
}

export class MicDucker {
  private level = 0
  private direction: 1 | -1 = 1
  private saved: Saved | null = null
  private wantDuck = false
  private pendingRestore = false
  private gen = 0
  private timer: unknown = null

  constructor(
    private readonly target: DuckTarget,
    private readonly options: () => DuckOptions,
    private readonly onError: (err: unknown) => void,
    private readonly timers: DuckTimers = realTimers
  ) {}

  /** 0 = at the real level, 1 = fully lowered. */
  get currentLevel(): number {
    return this.level
  }

  /** True while the engine may hold a value that is not the saved one. */
  get isDucked(): boolean {
    return this.saved !== null
  }

  /** A sound started (and ducking is on). */
  duck(): void {
    this.wantDuck = true
    this.begin()
  }

  /** The last sound ended, was stopped, or the setting was turned off. */
  release(): void {
    this.wantDuck = false
    if (this.saved === null) return
    if (!this.target.reachable()) {
      this.reset()
      return
    }
    this.run(-1)
  }

  private begin(): void {
    if (!this.target.live()) return // resync() ducks when the engine is up and a sound is still playing
    if (this.saved !== null) {
      this.run(1)
      return
    }
    const base = this.target.base()
    const key = duckKeyFor(base)
    const depthDb = duckDepthDb(key, base[key], this.options().amountDb)
    if (depthDb <= 0) return // nothing to lower (the amount is 0, or the level is already at the floor)
    this.saved = { key, value: base[key], preset: base.preset, depthDb }
    this.level = 0
    this.run(1)
  }

  private run(direction: 1 | -1): void {
    this.clearTimer()
    this.direction = direction
    const gen = ++this.gen
    this.step(gen)
  }

  private step(gen: number): void {
    const saved = this.saved
    if (gen !== this.gen || saved === null) return
    const o = this.options()
    const duration = Math.max(1, this.direction === 1 ? o.attackMs : o.releaseMs)
    const next = Math.min(1, Math.max(0, this.level + this.direction * (DUCK_STEP_MS / duration)))
    this.level = next
    const back = next <= 0
    const op = back
      ? this.target.restore({ [saved.key]: saved.value } as Partial<MicSettings>, saved.preset === 'Custom' ? null : saved.preset)
      : this.target.send({ [saved.key]: round1(saved.value - saved.depthDb * next) } as Partial<MicSettings>)
    op.then(
      () => {
        if (gen !== this.gen) return
        if (back) {
          this.saved = null
          this.pendingRestore = false
          return
        }
        if (next >= 1) return
        this.timer = this.timers.set(() => this.step(gen), DUCK_STEP_MS)
      },
      (err: unknown) => {
        if (gen !== this.gen) return
        this.onError(err)
        // A failed way back is retried by the next change of state (resync, a new sound, restoreNow).
        if (back) this.pendingRestore = true
      }
    )
  }

  /** The app changed the real value itself (a slider, a preset, an import): the saved number follows it. */
  rebase(): void {
    if (this.saved === null) return
    const base = this.target.base()
    const key = duckKeyFor(base)
    if (key !== this.saved.key) {
      // Steady volume was switched while lowered: the old number goes back as it was, then the duck is forgotten.
      // It is sent before the app's own change reaches the engine, so the order on the wire is right.
      const old = this.saved
      if (this.target.reachable()) this.target.send({ [old.key]: old.value } as Partial<MicSettings>).catch((err: unknown) => this.onError(err))
      this.reset()
      return
    }
    this.saved = { ...this.saved, value: base[key], preset: base.preset, depthDb: duckDepthDb(key, base[key], this.options().amountDb) }
  }

  /**
   * The app's own change has reached the engine (it just overwrote the lowered number with the real
   * one): put the lowered level back on top of it, from where the ramp stands.
   */
  reapply(): void {
    if (this.saved === null || this.level <= 0 || !this.target.live()) return
    this.run(this.direction)
  }

  /** A settings echo from the engine, with the ducked number replaced by the real one. */
  overlay(settings: MicSettings): MicSettings {
    const s = this.saved
    if (s === null) return settings
    return { ...settings, [s.key]: s.value, preset: s.preset }
  }

  /** The engine is up and running again (or just started): lower again if a sound is still playing. */
  resync(): void {
    if (this.pendingRestore && this.saved !== null && this.target.reachable()) {
      void this.restoreNow()
      return
    }
    if (!this.target.live() || !this.wantDuck) return
    if (this.saved !== null && this.level > 0) {
      // The engine came back at the real level (it read the app's file): put the current level in again.
      this.run(this.direction)
      return
    }
    this.begin()
  }

  /** Give the real value back right now (the stream ended while the engine stays up, or the app is closing). */
  async restoreNow(): Promise<void> {
    this.clearTimer()
    this.gen += 1
    const saved = this.saved
    this.level = 0
    if (saved === null) return
    if (!this.target.reachable()) {
      this.saved = null
      this.pendingRestore = false
      return
    }
    try {
      await this.target.restore({ [saved.key]: saved.value } as Partial<MicSettings>, saved.preset === 'Custom' ? null : saved.preset)
      this.saved = null
      this.pendingRestore = false
    } catch (err) {
      this.pendingRestore = true
      this.onError(err)
    }
  }

  /**
   * The engine is gone (stopped, crashed, restarting): forget the duck. The app's own copy holds the
   * real value and the engine reads it when it starts again, so there is nothing to send.
   */
  reset(): void {
    this.clearTimer()
    this.gen += 1
    this.level = 0
    this.saved = null
    this.pendingRestore = false
  }

  /** A sound is playing and ducking is on: the microphone should be (or is going) down. */
  get wanted(): boolean {
    return this.wantDuck
  }

  private clearTimer(): void {
    if (this.timer !== null) this.timers.clear(this.timer)
    this.timer = null
  }
}
