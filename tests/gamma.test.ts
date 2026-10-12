import { describe, expect, it } from 'vitest'
import {
  buildChannel,
  buildRamp,
  curveValue,
  GAMMA_PRESETS,
  identityRamp,
  IDENTITY,
  isWindowsSafe,
  MAX_DEVIATION,
  rampFromArray,
  rampToArray,
  settingsForPreset
} from '../src/shared/gamma-curve'
import { GammaController, type GammaDevice, type GammaRestoreFile, type RestoreStore } from '../src/main/gamma/controller'

describe('gamma curve math', () => {
  it('identity maps x to x', () => {
    for (const x of [0, 0.25, 0.5, 1]) expect(curveValue(x, IDENTITY)).toBeCloseTo(x, 10)
  })

  it('identity ramp is i * 257', () => {
    const r = identityRamp()
    expect(r.length).toBe(768)
    expect(r[0]).toBe(0)
    expect(r[128]).toBe(128 * 257)
    expect(r[255]).toBe(65535)
    expect(r[256 + 255]).toBe(65535)
  })

  it('gamma > 1 lifts shadows', () => {
    const s = { gamma: 1.7, brightness: 0, contrast: 1 }
    expect(curveValue(0.2, s)).toBeGreaterThan(0.2)
    expect(curveValue(1, s)).toBe(1)
  })

  it('clamps output to 0..1 and rejects bad input', () => {
    expect(curveValue(1, { gamma: 1, brightness: 0.3, contrast: 1.5 })).toBe(1)
    expect(curveValue(0, { gamma: 1, brightness: -0.3, contrast: 1.5 })).toBe(0)
    expect(() => curveValue(1.5, IDENTITY)).toThrow(RangeError)
  })

  it('every preset stays inside the band Windows accepts and is non-decreasing', () => {
    const extreme = { gamma: 2.5, brightness: 0.3, contrast: 1.5 }
    for (const s of [...Object.values(GAMMA_PRESETS), extreme, { gamma: 0.5, brightness: -0.3, contrast: 0.5 }]) {
      const ramp = buildRamp(s)
      expect(isWindowsSafe(ramp)).toBe(true)
      const ch = buildChannel(s)
      for (let i = 1; i < 256; i++) expect(ch[i] as number).toBeGreaterThanOrEqual(ch[i - 1] as number)
    }
  })

  it('the extreme curve is clamped at exactly MAX_DEVIATION', () => {
    const ch = buildChannel({ gamma: 2.5, brightness: 0.3, contrast: 1.5 })
    expect(ch[25]).toBe(25 * 257 + MAX_DEVIATION)
  })

  it('isWindowsSafe rejects wild ramps and wrong lengths', () => {
    const r = identityRamp()
    r[0] = 65535
    expect(isWindowsSafe(r)).toBe(false)
    expect(isWindowsSafe(new Uint16Array(10))).toBe(false)
  })

  it('ramps round-trip through arrays and bad arrays throw', () => {
    const r = buildRamp(GAMMA_PRESETS.strong)
    expect(rampFromArray(rampToArray(r))).toEqual(r)
    expect(() => rampFromArray([1, 2, 3])).toThrow(/768/)
    expect(() => rampFromArray(Array(768).fill(70000))).toThrow(/out of range/)
  })

  it('settingsForPreset returns custom only for custom', () => {
    const custom = { gamma: 2, brightness: 0.1, contrast: 1.2 }
    expect(settingsForPreset('custom', custom)).toBe(custom)
    expect(settingsForPreset('light', custom)).toEqual(GAMMA_PRESETS.light)
  })
})

class FakeDevice implements GammaDevice {
  ramp: Uint16Array
  writes = 0
  constructor(initial: Uint16Array) {
    this.ramp = Uint16Array.from(initial)
  }
  read(): Uint16Array {
    return Uint16Array.from(this.ramp)
  }
  write(r: Uint16Array): void {
    this.writes++
    this.ramp = Uint16Array.from(r)
  }
}

class MemoryStore implements RestoreStore {
  data: GammaRestoreFile | null = null
  load(): GammaRestoreFile | null {
    return this.data
  }
  save(d: GammaRestoreFile): void {
    this.data = d
  }
  clear(): void {
    this.data = null
  }
}

describe('GammaController restore logic', () => {
  // A non-identity "calibrated" starting ramp proves we restore what was there, not identity.
  const original = buildRamp({ gamma: 0.9, brightness: 0, contrast: 1 })

  it('saves the original before the first change and restores it on Off', () => {
    const dev = new FakeDevice(original)
    const store = new MemoryStore()
    const c = new GammaController(dev, store)
    c.apply('strong', GAMMA_PRESETS.strong)
    expect(store.data).not.toBeNull()
    expect(dev.ramp).toEqual(buildRamp(GAMMA_PRESETS.strong))
    c.apply('light', GAMMA_PRESETS.light) // switching presets keeps the FIRST original
    expect(rampFromArray(store.data?.ramp ?? [])).toEqual(original)
    c.apply('off', IDENTITY)
    expect(dev.ramp).toEqual(original)
    expect(store.data).toBeNull()
    expect(c.getStatus().active).toBe('off')
  })

  it('restores a ramp left behind by a crash on the next start', () => {
    const dev = new FakeDevice(buildRamp(GAMMA_PRESETS.strong)) // screen still boosted
    const store = new MemoryStore()
    store.save({ ramp: rampToArray(original), savedAt: '2026-01-01T00:00:00.000Z' })
    const c = new GammaController(dev, store)
    expect(c.recoverOnStartup()).toBe(true)
    expect(dev.ramp).toEqual(original)
    expect(store.data).toBeNull()
  })

  it('does nothing on startup when there is nothing to restore', () => {
    const dev = new FakeDevice(original)
    const c = new GammaController(dev, new MemoryStore())
    expect(c.recoverOnStartup()).toBe(false)
    expect(dev.writes).toBe(0)
  })

  it('toggle switches between preset and original', () => {
    const dev = new FakeDevice(original)
    const c = new GammaController(dev, new MemoryStore())
    c.toggle('light', GAMMA_PRESETS.light)
    expect(c.getStatus().active).toBe('light')
    c.toggle('light', GAMMA_PRESETS.light)
    expect(c.getStatus().active).toBe('off')
    expect(dev.ramp).toEqual(original)
  })

  it('a device error propagates and leaves the restore file in place', () => {
    const dev = new FakeDevice(original)
    dev.write = () => {
      throw new Error('Windows rejected the gamma ramp')
    }
    const store = new MemoryStore()
    const c = new GammaController(dev, store)
    expect(() => c.apply('strong', GAMMA_PRESETS.strong)).toThrow(/rejected/)
    expect(store.data).not.toBeNull()
    expect(c.getStatus().active).toBe('off')
  })
})
