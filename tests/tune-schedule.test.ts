import { describe, expect, it } from 'vitest'
import { FAST_UNIT_ID, TUNABLE_TWEAKS, trialUnits } from '../src/shared/autotune'
import { TWEAKS } from '../src/shared/boost2'
import { isOnSession } from '../src/main/boost2/tune-logic'

describe('arm schedule', () => {
  it('is balanced: after every complete pair there are exactly as many on as off sessions', () => {
    for (let seed = 1; seed <= 200; seed++) {
      let on = 0
      let off = 0
      for (let n = 0; n < 20; n++) {
        if (isOnSession(seed * 2654435761, 'power.minProcessor', n)) on++
        else off++
        if (n % 2 === 1) expect(on).toBe(off)
      }
    }
  })

  it('never differs by more than one session at any point', () => {
    for (let seed = 1; seed <= 100; seed++) {
      let diff = 0
      for (let n = 0; n < 31; n++) {
        diff += isOnSession(seed, 'game.ecoQosOff', n) ? 1 : -1
        expect(Math.abs(diff)).toBeLessThanOrEqual(1)
      }
    }
  })

  it('is deterministic: the same seed and unit always give the same order', () => {
    const a = Array.from({ length: 24 }, (_, n) => isOnSession(123456, 'capture.gameDvrOff', n))
    const b = Array.from({ length: 24 }, (_, n) => isOnSession(123456, 'capture.gameDvrOff', n))
    expect(a).toEqual(b)
  })

  it('is shuffled: different games and units do not share one on-off-on-off pattern', () => {
    const orders = new Set<string>()
    let onFirst = 0
    for (let seed = 1; seed <= 200; seed++) {
      orders.add(Array.from({ length: 8 }, (_, n) => (isOnSession(seed, 'power.minProcessor', n) ? '1' : '0')).join(''))
      if (isOnSession(seed, 'power.minProcessor', 0)) onFirst++
    }
    expect(orders.size).toBeGreaterThan(8)
    // the first session of a pair is "on" about half the time
    expect(onFirst).toBeGreaterThan(70)
    expect(onFirst).toBeLessThan(130)
  })
})

describe('what may be tested', () => {
  it('only proven or situational tweaks that do not stay after the game exits; never placebo', () => {
    for (const id of TUNABLE_TWEAKS) {
      const t = TWEAKS.find((x) => x.id === id)
      expect(t?.evidence).not.toBe('placebo')
      expect(t?.persistent).toBe(false)
    }
    expect(TUNABLE_TWEAKS).not.toContain('bg.trimWorkingSet')
    expect(TUNABLE_TWEAKS).not.toContain('timer.resolution')
    expect(TUNABLE_TWEAKS).not.toContain('game.fullscreenOptOff')
    expect(TUNABLE_TWEAKS.length).toBeGreaterThanOrEqual(7)
  })

  it('single mode is one unit per tweak; fast mode is the Safe preset as one unit', () => {
    expect(trialUnits('single').every((u) => u.tweaks.length === 1)).toBe(true)
    const fast = trialUnits('fast')
    expect(fast).toHaveLength(1)
    expect(fast[0]?.id).toBe(FAST_UNIT_ID)
    expect(fast[0]?.tweaks).toEqual(['power.minProcessor', 'game.ecoQosOff', 'capture.gameDvrOff', 'capture.gameModeOn'])
  })
})
