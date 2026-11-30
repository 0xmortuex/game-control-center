/**
 * Bottleneck coach advice: the mapping never offers the wrong fix, never promises exact gains,
 * and the evidence/missing text says what was read and what to enable.
 */
import { describe, expect, it } from 'vitest'
import { i18nFor } from '../src/shared/i18n'
import { BOTTLENECK_KINDS, MISSING_CODES, type BottleneckVerdict } from '../src/shared/bottleneck'
import { adviceFor, evidenceLines, formatDuration, KIND_LABEL, missingHelp, shortVerdict } from '../src/shared/bottleneck-advice'

const en = i18nFor('en')

const emptyEvidence: BottleneckVerdict['evidence'] = {
  fpsAvg: null,
  gpuAvg: null,
  gpuHighSec: 0,
  cpuAvg: null,
  maxCoreAvg: null,
  maxCoreP95: null,
  ramFreeMinPct: null,
  commitMaxPct: null,
  diskAvg: null,
  diskP95: null,
  gpuTempMax: null,
  cpuTempMax: null,
  clockRatioMin: null,
  frametimeCv: null,
  spikeSec: 0,
  spikeDiskSec: 0,
  pingAvg: null,
  pingP95: null,
  capFps: null
}

function verdict(kind: BottleneckVerdict['kind'], e: Partial<BottleneckVerdict['evidence']> = {}, rest: Partial<BottleneckVerdict> = {}): BottleneckVerdict {
  return { v: 1, kind, confidence: 0.9, level: 'high', activeSec: 480, totalSec: 520, evidence: { ...emptyEvidence, ...e }, secondary: null, inferred: false, missing: [], ...rest }
}

describe('advice mapping', () => {
  it('every kind has a headline, an explanation and at least one honest "will not help" or suggestion', () => {
    for (const k of BOTTLENECK_KINDS) {
      const a = adviceFor(k, en.t)
      expect(a.headline.length).toBeGreaterThan(10)
      expect(a.explain.length).toBeGreaterThan(20)
      expect(a.helps.length + a.wontHelp.length).toBeGreaterThan(0)
      expect(KIND_LABEL[k].length).toBeGreaterThan(2)
    }
  })

  it('GPU-bound: graphics settings help, a faster CPU is named as not helping', () => {
    const a = adviceFor('gpu-bound', en.t)
    expect(a.helps.some((s) => /resolution|DLSS/i.test(s.text) && s.effect === 'high')).toBe(true)
    expect(a.wontHelp.join(' ')).toMatch(/faster CPU will not help/i)
    expect(a.helps.some((s) => /faster CPU|more cores/i.test(s.text) && s.effect !== 'none')).toBe(false)
  })

  it('CPU-bound kinds never recommend lowering resolution or a faster GPU, and say it will not help', () => {
    for (const k of ['cpu-main-thread', 'cpu-wide'] as const) {
      const a = adviceFor(k, en.t)
      expect(a.helps.some((s) => /resolution scale|DLSS|texture quality|faster graphics card/i.test(s.text) && s.effect === 'high')).toBe(false)
      expect(a.wontHelp.join(' ')).toMatch(/resolution/i)
      expect(a.wontHelp.join(' ')).toMatch(/graphics card/i)
    }
  })

  it('a single busy thread: more cores do not help', () => {
    expect(adviceFor('cpu-main-thread', en.t).wontHelp.join(' ')).toMatch(/more cores/i)
  })

  it('memory pressure does not offer GPU or CPU upgrades as fixes', () => {
    const a = adviceFor('memory-pressure', en.t)
    expect(a.helps.some((s) => /faster (CPU|GPU|graphics)/i.test(s.text))).toBe(false)
    expect(a.wontHelp.join(' ')).toMatch(/CPU or GPU/i)
  })

  it('frame cap: hardware upgrades are not suggested and the cap is named', () => {
    const a = adviceFor('frame-cap', en.t)
    expect(a.helps.some((s) => /frame limit|V-Sync/i.test(s.text))).toBe(true)
    expect(a.wontHelp.join(' ')).toMatch(/Faster hardware will not/i)
  })

  it('network: makes no FPS promise and rules out a faster PC', () => {
    const a = adviceFor('network', en.t)
    expect(a.explain).toMatch(/no claim about FPS/i)
    expect(a.wontHelp.join(' ')).toMatch(/faster PC/i)
  })

  it('unclear: no hardware or settings change is recommended', () => {
    const a = adviceFor('unclear', en.t)
    expect(a.helps.every((s) => s.effect !== 'high')).toBe(true)
  })

  it('never states an exact gain', () => {
    for (const k of BOTTLENECK_KINDS) {
      const text = adviceFor(k, en.t).helps.map((s) => s.text).join(' ')
      expect(text).not.toMatch(/\d+\s?(%|fps)/i)
    }
  })

  it('every action offered is one that exists', () => {
    const allowed = new Set(['boost-preset', 'overlay-on', 'doctor', 'sessions'])
    for (const k of BOTTLENECK_KINDS) for (const s of adviceFor(k, en.t).helps) if (s.action) expect(allowed.has(s.action)).toBe(true)
  })

  it('returns copies', () => {
    const a = adviceFor('gpu-bound', en.t)
    a.helps.pop()
    expect(adviceFor('gpu-bound', en.t).helps.length).toBeGreaterThan(a.helps.length)
  })
})

describe('evidence text', () => {
  it('quotes the numbers that led there', () => {
    const lines = evidenceLines(verdict('gpu-bound', { gpuAvg: 97, gpuHighSec: 470, maxCoreP95: 61, cpuAvg: 38, fpsAvg: 86, frametimeCv: 0.12 }), en.t)
    const t = lines.join(' ')
    expect(t).toMatch(/GPU 97% on average/)
    expect(t).toMatch(/8 min/)
    expect(t).toMatch(/Busiest CPU core up to 61%/)
    expect(t).toMatch(/86 FPS/)
  })

  it('says per-core load was not read when it was inferred', () => {
    const t = evidenceLines(verdict('cpu-main-thread', { cpuAvg: 9, gpuAvg: 50 }, { inferred: true }), en.t).join(' ')
    expect(t).toMatch(/per-core load was not read/)
    expect(t).toMatch(/inferred/)
  })

  it('formats durations', () => {
    expect(formatDuration(45, en.t)).toBe('45 s')
    expect(formatDuration(600, en.t)).toBe('10 min')
  })

  it('has a one-line verdict for the Dashboard', () => {
    expect(shortVerdict(verdict('gpu-bound'), en.t)).toBe('Last session: GPU-bound (high confidence)')
    expect(shortVerdict(verdict('unclear'), en.t)).toMatch(/no single limit/)
  })

  it('every missing reading has a how-to-enable sentence', () => {
    for (const c of MISSING_CODES) expect(missingHelp(c, en.t).length).toBeGreaterThan(20)
    expect(missingHelp('frames', en.t)).toMatch(/overlay/i)
    expect(missingHelp('temps', en.t)).toMatch(/LibreHardwareMonitor/)
  })
})
