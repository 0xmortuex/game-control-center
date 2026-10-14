import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DUCK_STEP_MS, duckDepthDb, duckedValue, duckKeyFor, MicDucker, type DuckOptions, type DuckTarget } from '../src/shared/audio-duck'
import { MIC_DEFAULT_SETTINGS, type MicSettings } from '../src/shared/mic'

/** A fake engine: remembers every command and the value it holds now. */
class FakeTarget implements DuckTarget {
  settings: MicSettings = { ...MIC_DEFAULT_SETTINGS, auto_level: true, target: -14, preset: 'Clear' }
  engine: Partial<MicSettings> = { target: -14, gain: 10 }
  enginePreset = 'Clear'
  isLive = true
  isReachable = true
  sent: Partial<MicSettings>[] = []
  restores: { patch: Partial<MicSettings>; preset: string | null }[] = []
  failRestore = false
  base(): MicSettings {
    return this.settings
  }
  live(): boolean {
    return this.isLive
  }
  reachable(): boolean {
    return this.isReachable
  }
  async send(patch: Partial<MicSettings>): Promise<void> {
    this.sent.push(patch)
    Object.assign(this.engine, patch)
    this.enginePreset = 'Custom'
  }
  async restore(patch: Partial<MicSettings>, preset: string | null): Promise<void> {
    if (this.failRestore) throw new Error('engine did not answer')
    this.restores.push({ patch, preset })
    Object.assign(this.engine, patch)
    if (preset !== null) this.enginePreset = preset
  }
}

const OPTS: DuckOptions = { amountDb: 12, attackMs: 200, releaseMs: 400 }
let t: FakeTarget
let errors: unknown[]
let opts: DuckOptions
let d: MicDucker

beforeEach(() => {
  vi.useFakeTimers()
  t = new FakeTarget()
  errors = []
  opts = { ...OPTS }
  d = new MicDucker(t, () => opts, (e) => errors.push(e))
})
afterEach(() => {
  vi.useRealTimers()
})

const settle = async (ms: number): Promise<void> => {
  await vi.advanceTimersByTimeAsync(ms)
}

describe('the math', () => {
  it('lowers the loudness target while Steady volume is on and the fixed gain while it is off', () => {
    expect(duckKeyFor({ auto_level: true })).toBe('target')
    expect(duckKeyFor({ auto_level: false })).toBe('gain')
    expect(duckedValue('target', -14, 12)).toBe(-26)
    expect(duckedValue('gain', 30, 12)).toBe(18)
  })

  it('stops at the floor of the engine range and says how far it really went', () => {
    expect(duckedValue('target', -24, 12)).toBe(-30)
    expect(duckDepthDb('target', -24, 12)).toBe(6)
    expect(duckDepthDb('target', -30, 12)).toBe(0)
    expect(duckedValue('gain', 5, 12)).toBe(0)
    expect(duckDepthDb('gain', 5, 12)).toBe(5)
  })

  it('an amount of 0 or less changes nothing', () => {
    expect(duckedValue('target', -14, 0)).toBe(-14)
    expect(duckedValue('target', -14, -5)).toBe(-14)
  })
})

describe('the ramp', () => {
  it('goes down in steps over the attack time and ends exactly amount dB lower', async () => {
    d.duck()
    await settle(0)
    expect(t.sent[0]?.target).toBeGreaterThan(-26)
    await settle(OPTS.attackMs + DUCK_STEP_MS)
    expect(t.engine.target).toBe(-26)
    expect(d.currentLevel).toBe(1)
    // every step lowers it more (never goes back up on the way down)
    const values = t.sent.map((p) => p.target as number)
    expect([...values].sort((a, b) => b - a)).toEqual(values)
    expect(values.length).toBeGreaterThanOrEqual(4)
  })

  it('comes back over the release time and restores the exact saved number and the preset name', async () => {
    t.settings = { ...t.settings, target: -13 } // an odd value: nothing computed may stand in for it
    d.duck()
    await settle(OPTS.attackMs + DUCK_STEP_MS)
    expect(t.engine.target).toBe(-25)
    d.release()
    await settle(OPTS.releaseMs + DUCK_STEP_MS * 2)
    expect(t.engine.target).toBe(-13)
    expect(t.restores).toEqual([{ patch: { target: -13 }, preset: 'Clear' }])
    expect(t.enginePreset).toBe('Clear')
    expect(d.isDucked).toBe(false)
    expect(d.currentLevel).toBe(0)
  })

  it('a hand-made mix (Custom) gets the number back but no preset name', async () => {
    t.settings = { ...t.settings, preset: 'Custom', target: -10 }
    d.duck()
    await settle(OPTS.attackMs + DUCK_STEP_MS)
    d.release()
    await settle(OPTS.releaseMs + DUCK_STEP_MS * 2)
    expect(t.restores).toEqual([{ patch: { target: -10 }, preset: null }])
  })

  it('uses the fixed gain when Steady volume is off', async () => {
    t.settings = { ...t.settings, auto_level: false, gain: 20, preset: 'Custom' }
    d.duck()
    await settle(OPTS.attackMs + DUCK_STEP_MS)
    expect(t.engine.gain).toBe(8)
    expect(t.engine.target).toBe(-14) // untouched
    d.release()
    await settle(OPTS.releaseMs + DUCK_STEP_MS * 2)
    expect(t.engine.gain).toBe(20)
  })

  it('does nothing when the level is already at the floor', async () => {
    t.settings = { ...t.settings, target: -30 }
    d.duck()
    await settle(1000)
    expect(t.sent).toEqual([])
    expect(d.isDucked).toBe(false)
  })

  it('does nothing while the microphone is not running, and ducks as soon as it is (resync)', async () => {
    t.isLive = false
    d.duck()
    await settle(500)
    expect(t.sent).toEqual([])
    t.isLive = true
    d.resync()
    await settle(OPTS.attackMs + DUCK_STEP_MS)
    expect(t.engine.target).toBe(-26)
  })
})

describe('cancelling in the middle', () => {
  it('a sound that ends mid-duck turns around from where the microphone is, and ends on the exact number', async () => {
    d.duck()
    await settle(DUCK_STEP_MS * 2) // part way down
    const level = d.currentLevel
    expect(level).toBeGreaterThan(0)
    expect(level).toBeLessThan(1)
    d.release()
    await settle(OPTS.releaseMs + DUCK_STEP_MS * 2)
    expect(t.engine.target).toBe(-14)
    expect(d.currentLevel).toBe(0)
    // it never went below where it was when the release came
    const lowest = Math.min(...t.sent.map((p) => p.target as number))
    expect(lowest).toBeGreaterThan(-26)
  })

  it('a second sound while it is coming back goes down again and still ends exactly', async () => {
    d.duck()
    await settle(OPTS.attackMs + DUCK_STEP_MS)
    d.release()
    await settle(DUCK_STEP_MS * 3)
    d.duck()
    await settle(OPTS.attackMs + DUCK_STEP_MS)
    expect(t.engine.target).toBe(-26)
    d.release()
    await settle(OPTS.releaseMs + DUCK_STEP_MS * 2)
    expect(t.engine.target).toBe(-14)
    expect(t.restores.at(-1)).toEqual({ patch: { target: -14 }, preset: 'Clear' })
  })

  it('release without a duck does nothing', async () => {
    d.release()
    await settle(500)
    expect(t.sent).toEqual([])
    expect(t.restores).toEqual([])
  })
})

describe('the real value is never lost', () => {
  it('an echo from the engine while lowered is corrected to the real number and preset', async () => {
    d.duck()
    await settle(OPTS.attackMs + DUCK_STEP_MS)
    const echo: MicSettings = { ...t.settings, target: -26, preset: 'Custom' }
    expect(d.overlay(echo)).toMatchObject({ target: -14, preset: 'Clear' })
    expect(d.overlay({ ...echo, gain: 33 }).gain).toBe(33) // other keys pass through
  })

  it('an echo when nothing is lowered passes through untouched', () => {
    const s = { ...t.settings, target: -20 }
    expect(d.overlay(s)).toBe(s)
  })

  it('moving the slider while lowered re-bases: the new number is what comes back', async () => {
    d.duck()
    await settle(OPTS.attackMs + DUCK_STEP_MS)
    t.settings = { ...t.settings, target: -10, preset: 'Custom' } // the app changed its own copy
    d.rebase()
    d.release()
    await settle(OPTS.releaseMs + DUCK_STEP_MS * 2)
    expect(t.engine.target).toBe(-10)
  })

  it('after the app wrote the real number into the engine, reapply lowers it again from where the ramp stands', async () => {
    d.duck()
    await settle(OPTS.attackMs + DUCK_STEP_MS)
    t.settings = { ...t.settings, target: -10, preset: 'Custom' }
    d.rebase()
    t.engine.target = -10 // the app's own set went through
    d.reapply()
    await settle(0)
    expect(t.engine.target).toBe(-22)
  })

  it('switching Steady volume while lowered puts the old number back and forgets the duck', async () => {
    d.duck()
    await settle(OPTS.attackMs + DUCK_STEP_MS)
    t.settings = { ...t.settings, auto_level: false, preset: 'Custom' }
    d.rebase()
    await settle(0)
    expect(t.engine.target).toBe(-14)
    expect(d.isDucked).toBe(false)
  })

  it('changing the amount mid-duck does not move the saved number', async () => {
    d.duck()
    await settle(OPTS.attackMs + DUCK_STEP_MS)
    opts.amountDb = 3
    d.release()
    await settle(OPTS.releaseMs + DUCK_STEP_MS * 2)
    expect(t.engine.target).toBe(-14)
  })
})

describe('crash recovery', () => {
  it('forgets the duck when the engine is gone: the app copy already holds the real number', async () => {
    d.duck()
    await settle(OPTS.attackMs + DUCK_STEP_MS)
    t.isLive = false
    t.isReachable = false
    d.reset()
    expect(d.isDucked).toBe(false)
    expect(d.currentLevel).toBe(0)
    expect(d.overlay({ ...t.settings, target: -26 }).target).toBe(-26) // nothing to correct any more
    await settle(1000)
    expect(t.restores).toEqual([]) // nothing is sent to a dead engine
    expect(t.settings.target).toBe(-14)
  })

  it('ducks again when the engine is back and a sound is still playing, then restores exactly', async () => {
    d.duck()
    await settle(OPTS.attackMs + DUCK_STEP_MS)
    t.isLive = false
    t.isReachable = false
    d.reset()
    // the engine restarted from the app's file at the real number
    t.engine.target = -14
    t.isLive = true
    t.isReachable = true
    d.resync()
    await settle(OPTS.attackMs + DUCK_STEP_MS)
    expect(t.engine.target).toBe(-26)
    d.release()
    await settle(OPTS.releaseMs + DUCK_STEP_MS * 2)
    expect(t.engine.target).toBe(-14)
  })

  it('does not duck again after the engine is back when the sound has ended meanwhile', async () => {
    d.duck()
    await settle(OPTS.attackMs + DUCK_STEP_MS)
    t.isLive = false
    t.isReachable = false
    d.reset()
    d.release() // the sound ended while the engine was down
    t.isLive = true
    t.isReachable = true
    t.sent.length = 0
    d.resync()
    await settle(1000)
    expect(t.sent).toEqual([])
  })

  it('a stream that ended while the engine stays up gets the real number back at once', async () => {
    d.duck()
    await settle(OPTS.attackMs + DUCK_STEP_MS)
    t.isLive = false // stopped; the engine process still answers
    await d.restoreNow()
    expect(t.engine.target).toBe(-14)
    expect(d.isDucked).toBe(false)
  })

  it('a restore the engine refused is reported and retried by the next resync', async () => {
    d.duck()
    await settle(OPTS.attackMs + DUCK_STEP_MS)
    t.failRestore = true
    await d.restoreNow()
    expect(errors).toHaveLength(1)
    expect(d.isDucked).toBe(true)
    // while it is still pending, the app's file keeps the real number
    expect(d.overlay({ ...t.settings, target: -26 }).target).toBe(-14)
    t.failRestore = false
    t.isLive = true
    d.resync()
    await settle(0)
    expect(t.engine.target).toBe(-14)
    expect(d.isDucked).toBe(false)
  })

  it('an engine that refuses a step is reported, not swallowed', async () => {
    t.send = () => Promise.reject(new Error('engine did not answer'))
    d.duck()
    await settle(100)
    expect(errors).toHaveLength(1)
  })
})
