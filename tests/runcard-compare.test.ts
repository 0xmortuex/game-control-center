import { describe, expect, it } from 'vitest'
import { compareCards, HIST_BINS, histBin, sharesFromCounts, type RunCard } from '../src/shared/runcard'
import { i18nFor } from '../src/shared/i18n'

const I18N_EN = i18nFor('en')
import { card } from './runcard-fixtures'

function withHw(c: RunCard, hw: Partial<RunCard['hardware']>): RunCard {
  return { ...c, hardware: { ...c.hardware, ...hw } }
}

describe('run card comparison wording', () => {
  it('says different hardware is not a fair comparison and never calls a winner', () => {
    const mine = card({ avgFps: 100 })
    const theirs = withHw(card({ avgFps: 200 }), { gpu: 'NVIDIA GeForce RTX 4090' })
    const c = compareCards(I18N_EN, mine, theirs)
    expect(c.fair).toBe(false)
    expect(c.hardware).toBe('different')
    expect(c.cautions.join(' ')).toMatch(/Different hardware: not a fair comparison/)
    const row = c.rows.find((r) => r.label === 'Average FPS')
    expect(row?.note).toMatch(/not a fair comparison/)
  })

  it('always warns that one run each is noisy', () => {
    const c = compareCards(I18N_EN, card(), card())
    expect(c.cautions.join(' ')).toMatch(/One run each is noisy/)
  })

  it('same game, same hardware, long runs is fair, and a small gap is called noise', () => {
    const c = compareCards(I18N_EN, card({ avgFps: 100 }), card({ avgFps: 102 }))
    expect(c.fair).toBe(true)
    expect(c.rows.find((r) => r.label === 'Average FPS')?.note).toMatch(/inside normal run-to-run noise/)
  })

  it('a big gap on fair terms is stated as a percentage', () => {
    const c = compareCards(I18N_EN, card({ avgFps: 100 }), card({ avgFps: 130 }))
    expect(c.rows.find((r) => r.label === 'Average FPS')?.note).toBe('30% higher on the other card')
  })

  it('a short run is never fair', () => {
    const c = compareCards(I18N_EN, card({ durationSec: 120 }), card())
    expect(c.fair).toBe(false)
    expect(c.cautions.join(' ')).toMatch(/shorter than 5 min/)
  })

  it('hardware left out of a card is "not a fair comparison", not "same"', () => {
    const c = compareCards(I18N_EN, card(), withHw(card(), { gpu: null, cpu: null }))
    expect(c.fair).toBe(false)
    expect(c.hardware).toBe('unknown')
    expect(c.cautions.join(' ')).toMatch(/left out/)
  })

  it('different games are flagged', () => {
    const c = compareCards(I18N_EN, card(), card({ game: 'Fortnite' }))
    expect(c.sameGame).toBe(false)
    expect(c.fair).toBe(false)
    expect(c.cautions[0]).toMatch(/Different games/)
  })

  it('lists what differs in settings, with tweaks on each side', () => {
    const mine = card()
    const theirs = card({ settings: { resolution: '2560x1440', preset: 'Low', boostPreset: 'Safe', tweaks: ['USB selective suspend'] } })
    const c = compareCards(I18N_EN, mine, theirs)
    const text = c.settingDifferences.join(' ')
    expect(text).toMatch(/Resolution: you have 1920x1080, the other card has 2560x1440/)
    expect(text).toMatch(/Boost preset/)
    expect(text).toMatch(/Tweaks only on the other card: USB selective suspend/)
    expect(text).toMatch(/Tweaks only on yours: Minimum processor state/)
  })

  it('offers the histogram overlay only when both cards have one', () => {
    expect(compareCards(I18N_EN, card(), card()).histogram).not.toBeNull()
    expect(compareCards(I18N_EN, card(), card({ histogram: null })).histogram).toBeNull()
  })

  it('handles missing FPS without inventing a difference', () => {
    const c = compareCards(I18N_EN, card({ avgFps: null }), card())
    expect(c.rows.find((r) => r.label === 'Average FPS')?.note).toBeNull()
  })
})

describe('histogram bins', () => {
  it('maps frame times to 24 bins with the open-ended last bin', () => {
    expect(HIST_BINS).toBe(24)
    expect(histBin(1.9)).toBe(0)
    expect(histBin(2)).toBe(1)
    expect(histBin(11.9)).toBe(10)
    expect(histBin(119.9)).toBe(22)
    expect(histBin(500)).toBe(23)
  })

  it('shares add up to about 1000 and are null when empty', () => {
    const s = sharesFromCounts([1, 1, 1, ...new Array<number>(21).fill(0)]) as number[]
    expect(s.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(999)
    expect(s.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(1001)
    expect(sharesFromCounts(new Array<number>(24).fill(0))).toBeNull()
  })
})

describe('frame accumulator histogram', () => {
  it('bins real frame times into the card bins and counts slow outliers in the last one', async () => {
    const { FrameAccumulator } = await import('../src/main/extras/frames')
    const acc = new FrameAccumulator()
    for (let i = 0; i < 90; i++) acc.add(5.1) // bin 4 (5 <= ms < 6)
    for (let i = 0; i < 9; i++) acc.add(16.5) // bin 13 (16 <= ms < 18)
    acc.add(700) // overflow -> last bin
    const h = acc.compactHistogram() as number[]
    expect(h).toHaveLength(24)
    expect(h[4]).toBe(900)
    expect(h[13]).toBe(90)
    expect(h[23]).toBe(10)
  })
})
