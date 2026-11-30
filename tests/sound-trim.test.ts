import { describe, expect, it } from 'vitest'
import { fractionToMs, msToFraction, normalizeTrim, peaksFromChannels, playbackWindow, TrimError } from '../src/shared/sound-trim'
import { i18nFor } from '../src/shared/i18n'

const en = i18nFor('en')

describe('trim normalising', () => {
  it('keeps a valid window and nulls an empty one', () => {
    expect(normalizeTrim(1000, 4000, 10000, en.t)).toEqual({ startMs: 1000, endMs: 4000 })
    expect(normalizeTrim(0, null, 10000, en.t)).toEqual({ startMs: null, endMs: null })
    expect(normalizeTrim(null, 10000, 10000, en.t)).toEqual({ startMs: null, endMs: null })
    expect(normalizeTrim(0, 10000, 10000, en.t)).toEqual({ startMs: null, endMs: null })
  })

  it('rounds to whole milliseconds', () => {
    expect(normalizeTrim(1000.6, 4000.2, 10000, en.t)).toEqual({ startMs: 1001, endMs: 4000 })
  })

  it('raises for a backwards, too short or out-of-file window', () => {
    expect(() => normalizeTrim(5000, 4000, 10000, en.t)).toThrow(TrimError)
    expect(() => normalizeTrim(1000, 1020, 10000, en.t)).toThrow(/at least 50 ms/)
    expect(() => normalizeTrim(12000, null, 10000, en.t)).toThrow(/after the end/)
    expect(() => normalizeTrim(-5, null, 10000, en.t)).toThrow(TrimError)
  })

  it('clamps an end past the file to the end of the file', () => {
    expect(normalizeTrim(1000, 99999, 10000, en.t)).toEqual({ startMs: 1000, endMs: null })
  })

  it('works when the length is not known yet', () => {
    expect(normalizeTrim(1000, 4000, null, en.t)).toEqual({ startMs: 1000, endMs: 4000 })
  })
})

describe('playback window', () => {
  it('whole file', () => {
    expect(playbackWindow(null, null, 8000, en.t)).toEqual({ offsetSec: 0, lengthSec: null, effectiveMs: 8000 })
  })
  it('start only plays to the end', () => {
    expect(playbackWindow(2000, null, 8000, en.t)).toEqual({ offsetSec: 2, lengthSec: null, effectiveMs: 6000 })
  })
  it('start and end', () => {
    expect(playbackWindow(2000, 5500, 8000, en.t)).toEqual({ offsetSec: 2, lengthSec: 3.5, effectiveMs: 3500 })
  })
  it('end only', () => {
    expect(playbackWindow(null, 3000, 8000, en.t)).toEqual({ offsetSec: 0, lengthSec: 3, effectiveMs: 3000 })
  })
  it('raises when the start is past the end of the real file', () => {
    expect(() => playbackWindow(9000, null, 8000, en.t)).toThrow(TrimError)
  })
})

describe('waveform coordinates', () => {
  it('maps between milliseconds and a 0..1 position and clamps', () => {
    expect(msToFraction(2500, 10000)).toBe(0.25)
    expect(fractionToMs(0.25, 10000)).toBe(2500)
    expect(fractionToMs(-1, 10000)).toBe(0)
    expect(fractionToMs(2, 10000)).toBe(10000)
    expect(msToFraction(5, 0)).toBe(0)
  })
})

describe('peaks', () => {
  it('takes the loudest absolute sample of every bucket across channels', () => {
    const left = Float32Array.from([0, 0.5, -0.25, 0.1, 0, 0, 0, 0])
    const right = Float32Array.from([0, 0, 0, -0.9, 0, 0, 0.2, 0])
    expect(peaksFromChannels([left, right], 4)).toEqual([0.5, 0.9, 0, 0.2].map((v) => Math.fround(v)))
  })

  it('returns zeros for silence and handles fewer samples than buckets', () => {
    expect(peaksFromChannels([new Float32Array(10)], 5)).toEqual([0, 0, 0, 0, 0])
    expect(peaksFromChannels([Float32Array.from([0.5, 1])], 4)).toHaveLength(4)
  })

  it('refuses no channels', () => {
    expect(() => peaksFromChannels([], 4)).toThrow()
  })
})
