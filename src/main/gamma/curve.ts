/**
 * Gamma ramp math. A Windows gamma ramp is 3 x 256 16-bit values (R, G, B).
 * Pure functions only; the device that applies a ramp lives in device.ts.
 */
import type { GammaPresetId, GammaSettings } from '../../shared/schemas'

export const RAMP_SIZE = 256
export const RAMP_LENGTH = RAMP_SIZE * 3

export const IDENTITY: GammaSettings = { gamma: 1, brightness: 0, contrast: 1 }

export const GAMMA_PRESETS: Record<Exclude<GammaPresetId, 'custom'>, GammaSettings> = {
  off: IDENTITY,
  light: { gamma: 1.3, brightness: 0.03, contrast: 1.05 },
  strong: { gamma: 1.7, brightness: 0.08, contrast: 1.1 }
}

export function settingsForPreset(preset: GammaPresetId, custom: GammaSettings): GammaSettings {
  return preset === 'custom' ? custom : GAMMA_PRESETS[preset]
}

/**
 * Windows (without the GdiICMGammaRange registry tweak) refuses ramps that
 * stray too far from the identity line. Each entry is kept within this many
 * units of identity, a little inside the documented default of 128/256.
 */
export const MAX_DEVIATION = 120 * 256

/** Output level (0..1) for input x (0..1). */
export function curveValue(x: number, s: GammaSettings): number {
  if (x < 0 || x > 1) throw new RangeError(`x must be within 0..1, got ${x}`)
  const shaped = Math.pow(x, 1 / s.gamma)
  const contrasted = (shaped - 0.5) * s.contrast + 0.5
  return Math.min(1, Math.max(0, contrasted + s.brightness))
}

/** One 256-entry channel, clamped to the Windows-safe band and kept non-decreasing. */
export function buildChannel(s: GammaSettings): Uint16Array {
  const ch = new Uint16Array(RAMP_SIZE)
  let prev = 0
  for (let i = 0; i < RAMP_SIZE; i++) {
    const identity = i * 257
    let v = Math.round(curveValue(i / (RAMP_SIZE - 1), s) * 65535)
    v = Math.min(identity + MAX_DEVIATION, Math.max(identity - MAX_DEVIATION, v))
    v = Math.min(65535, Math.max(prev, v))
    ch[i] = v
    prev = v
  }
  return ch
}

/** Full R,G,B ramp (same curve on all channels). */
export function buildRamp(s: GammaSettings): Uint16Array {
  const ch = buildChannel(s)
  const ramp = new Uint16Array(RAMP_LENGTH)
  ramp.set(ch, 0)
  ramp.set(ch, RAMP_SIZE)
  ramp.set(ch, RAMP_SIZE * 2)
  return ramp
}

export function identityRamp(): Uint16Array {
  return buildRamp(IDENTITY)
}

/** True when every entry stays inside the band Windows accepts. */
export function isWindowsSafe(ramp: Uint16Array): boolean {
  if (ramp.length !== RAMP_LENGTH) return false
  for (let i = 0; i < RAMP_LENGTH; i++) {
    const identity = (i % RAMP_SIZE) * 257
    if (Math.abs((ramp[i] as number) - identity) > MAX_DEVIATION) return false
  }
  return true
}

/** Serialise a ramp for the restore file. */
export function rampToArray(ramp: Uint16Array): number[] {
  return Array.from(ramp)
}

export function rampFromArray(values: readonly number[]): Uint16Array {
  if (values.length !== RAMP_LENGTH) throw new Error(`gamma ramp must have ${RAMP_LENGTH} entries, got ${values.length}`)
  for (const v of values) {
    if (!Number.isInteger(v) || v < 0 || v > 65535) throw new Error(`gamma ramp entry out of range: ${v}`)
  }
  return Uint16Array.from(values)
}
