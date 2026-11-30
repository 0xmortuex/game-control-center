import { describe, expect, it } from 'vitest'
import { i18nFor } from '../src/shared/i18n'
import { analyseMicTest, MIC_TEST_THRESHOLDS, micTestStats, type MicTestFrame } from '../src/shared/audio-test'

const en = i18nFor('en')

/** n readings of the same shape; the knobs are the ones the engine reports. */
function frames(n: number, over: Partial<MicTestFrame> = {}): MicTestFrame[] {
  return Array.from({ length: n }, () => ({ micDb: -24, micPeakDb: -14, roomFloorDb: -62, talking: true, clipped: 0, ...over }))
}

describe('the verdict', () => {
  it('good: clear speech well above a quiet room', () => {
    const r = analyseMicTest(frames(40), en.t)
    expect(r.verdict).toBe('good')
    expect(r.suggestedPreset).toBeNull()
    expect(r.stats.speechAvgDb).toBe(-24)
    expect(r.stats.floorDb).toBe(-62)
  })

  it('silent: nothing above the noise at all', () => {
    const r = analyseMicTest(frames(40, { micDb: -90, micPeakDb: -80, roomFloorDb: -100, talking: false }), en.t)
    expect(r.verdict).toBe('silent')
    expect(r.advice).toMatch(/right microphone/)
    expect(r.suggestedPreset).toBeNull()
  })

  it('silent: a faint hiss with no speech detected', () => {
    expect(analyseMicTest(frames(40, { micDb: -58, micPeakDb: -55, roomFloorDb: -70, talking: false }), en.t).verdict).toBe('silent')
  })

  it('clipping: the engine counted clipped blocks during the test', () => {
    const f = frames(40)
    f.forEach((x, i) => (x.clipped = i > 20 ? 3 : 0))
    const r = analyseMicTest(f, en.t)
    expect(r.verdict).toBe('clipping')
    expect(r.stats.clippedCount).toBe(3)
    expect(r.suggestedPreset).toBe('Natural')
  })

  it('clipping: a peak at full scale counts even when the engine counted none', () => {
    expect(analyseMicTest(frames(40, { micPeakDb: -0.1 }), en.t).verdict).toBe('clipping')
  })

  it('does not blame you for clipping that happened before the test started', () => {
    // the counter already stood at 7 and did not move
    expect(analyseMicTest(frames(40, { clipped: 7 }), en.t).verdict).toBe('good')
  })

  it('noisy: the room floor is high', () => {
    const r = analyseMicTest(frames(40, { roomFloorDb: -40 }), en.t)
    expect(r.verdict).toBe('noisy')
    expect(r.suggestedPreset).toBe('Clear')
  })

  it('noisy: speech barely above the floor', () => {
    expect(analyseMicTest(frames(40, { micDb: -50, micPeakDb: -40, roomFloorDb: -60 }), en.t).verdict).toBe('noisy')
  })

  it('quiet: speech is low but the room is quiet', () => {
    const r = analyseMicTest(frames(40, { micDb: -40, micPeakDb: -30, roomFloorDb: -75 }), en.t)
    expect(r.verdict).toBe('quiet')
    expect(r.suggestedPreset).toBe('Loud')
  })

  it('quiet: a very low voice suggests the strongest preset', () => {
    const r = analyseMicTest(frames(40, { micDb: -50, micPeakDb: -42, roomFloorDb: -85 }), en.t)
    expect(r.verdict).toBe('quiet')
    expect(r.suggestedPreset).toBe('Max')
  })

  it('the thresholds are the documented ones: just either side of each', () => {
    const T = MIC_TEST_THRESHOLDS
    expect(analyseMicTest(frames(40, { micDb: T.quietSpeechDb + 1, micPeakDb: -20, roomFloorDb: -80 }), en.t).verdict).toBe('good')
    expect(analyseMicTest(frames(40, { micDb: T.quietSpeechDb - 1, micPeakDb: -20, roomFloorDb: -80 }), en.t).verdict).toBe('quiet')
    expect(analyseMicTest(frames(40, { roomFloorDb: T.noisyFloorDb - 1 }), en.t).verdict).toBe('good')
    expect(analyseMicTest(frames(40, { roomFloorDb: T.noisyFloorDb + 1 }), en.t).verdict).toBe('noisy')
  })

  it('finds speech without the engine flag when the levels clearly rise above the floor', () => {
    const f = frames(40, { talking: false, micDb: -26 })
    const s = micTestStats(f, en.t)
    expect(s.speechAvgDb).toBe(-26)
    expect(s.talkingShare).toBe(1)
  })

  it('ignores "no floor yet" readings when it takes the room level', () => {
    const f = frames(40)
    f.slice(0, 10).forEach((x) => (x.roomFloorDb = -120))
    expect(micTestStats(f, en.t).floorDb).toBe(-62)
  })

  it('refuses a test with too few readings instead of guessing', () => {
    expect(() => analyseMicTest(frames(3), en.t)).toThrow(/at least 8/)
  })
})
