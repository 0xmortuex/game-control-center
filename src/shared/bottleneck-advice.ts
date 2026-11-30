/**
 * Bottleneck coach, part 2: plain-language advice for a verdict. Pure text and a mapping: no
 * numbers are invented here. Every sentence about FPS is a class of effect (high / low / none),
 * never an exact gain, and each class says what would NOT help.
 *
 * `evidenceLines` turns the stored numbers into the sentences the card shows ("GPU 97% for 8 min,
 * busiest CPU core 61%"), and `missingHelp` says exactly what to enable for a missing reading.
 * The texts are in the "insights" catalog (src/shared/i18n/<lang>/insights.ts); every function that
 * builds one takes the translator. English is the default only for callers outside the insights
 * area that have not been converted yet (see docs/I18N.md, i18n-g5 notes).
 */
import { i18nFor, type MessageKey, type Translate } from './i18n'
import { BOTTLENECK_KINDS, type BottleneckEvidence, type BottleneckKind, type BottleneckVerdict, type ConfidenceLevel, type MissingCode } from './bottleneck'

// bottleneck: begin

const EN: Translate = i18nFor('en').t

export type EffectClass = 'high' | 'low' | 'none'
/** GCC things a suggestion can offer as a button; the page maps each to a real route/action. */
export type CoachAction = 'boost-preset' | 'overlay-on' | 'doctor' | 'sessions'

export interface Suggestion {
  text: string
  effect: EffectClass
  action?: CoachAction
}

export interface Advice {
  headline: string
  explain: string
  helps: Suggestion[]
  wontHelp: string[]
}

export const KIND_KEY = {
  'gpu-bound': 'insights.bn.kind.gpu-bound',
  'cpu-main-thread': 'insights.bn.kind.cpu-main-thread',
  'cpu-wide': 'insights.bn.kind.cpu-wide',
  'memory-pressure': 'insights.bn.kind.memory-pressure',
  'frame-cap': 'insights.bn.kind.frame-cap',
  thermal: 'insights.bn.kind.thermal',
  'disk-stalls': 'insights.bn.kind.disk-stalls',
  network: 'insights.bn.kind.network',
  unclear: 'insights.bn.kind.unclear'
} as const satisfies Record<BottleneckKind, MessageKey>

/** The verdict kind in words ("GPU-bound"). */
export function kindLabel(kind: BottleneckKind, t: Translate): string {
  return t(KIND_KEY[kind])
}

/**
 * English labels, for callers outside the insights area that are not converted yet (runcard).
 * Built from the English catalog, so there is one source for the text.
 */
export const KIND_LABEL: Readonly<Record<BottleneckKind, string>> = Object.fromEntries(BOTTLENECK_KINDS.map((k) => [k, EN(KIND_KEY[k])])) as Record<BottleneckKind, string>

/** "GPU-bound (high confidence)". */
export function kindWithConfidence(kind: BottleneckKind, level: ConfidenceLevel, t: Translate): string {
  const label = kindLabel(kind, t)
  return level === 'high' ? t('insights.bn.withHigh', { label }) : level === 'medium' ? t('insights.bn.withMedium', { label }) : t('insights.bn.withLow', { label })
}

export const ACTION_KEY = {
  'boost-preset': 'insights.bn.action.boost-preset',
  'overlay-on': 'insights.bn.action.overlay-on',
  doctor: 'insights.bn.action.doctor',
  sessions: 'insights.bn.action.sessions'
} as const satisfies Record<CoachAction, MessageKey>

interface SuggestionDef {
  /** Key suffix under insights.bn.<kind>. */
  key: string
  effect: EffectClass
  action?: CoachAction
}
interface AdviceDef {
  helps: SuggestionDef[]
  /** How many "would not help" sentences (insights.bn.<kind>.wont1..n). */
  wont: number
}

const ADVICE: Record<BottleneckKind, AdviceDef> = {
  'gpu-bound': {
    helps: [
      { key: 'help1', effect: 'high' },
      { key: 'help2', effect: 'high' },
      { key: 'help3', effect: 'low', action: 'boost-preset' },
      { key: 'help4', effect: 'low' },
      { key: 'help5', effect: 'low' }
    ],
    wont: 3
  },
  'cpu-main-thread': {
    helps: [
      { key: 'help1', effect: 'high' },
      { key: 'help2', effect: 'low', action: 'boost-preset' },
      { key: 'help3', effect: 'low' },
      { key: 'help4', effect: 'high' }
    ],
    wont: 3
  },
  'cpu-wide': {
    helps: [
      { key: 'help1', effect: 'high', action: 'boost-preset' },
      { key: 'help2', effect: 'high' },
      { key: 'help3', effect: 'low', action: 'doctor' },
      { key: 'help4', effect: 'low' }
    ],
    wont: 2
  },
  'memory-pressure': {
    helps: [
      { key: 'help1', effect: 'high', action: 'boost-preset' },
      { key: 'help2', effect: 'low' },
      { key: 'help3', effect: 'low' },
      { key: 'help4', effect: 'high' }
    ],
    wont: 2
  },
  'frame-cap': {
    helps: [
      { key: 'help1', effect: 'high' },
      { key: 'help2', effect: 'high' },
      { key: 'help3', effect: 'none' }
    ],
    wont: 2
  },
  thermal: {
    helps: [
      { key: 'help1', effect: 'high' },
      { key: 'help2', effect: 'low' },
      { key: 'help3', effect: 'low', action: 'doctor' },
      { key: 'help4', effect: 'low' }
    ],
    wont: 2
  },
  'disk-stalls': {
    helps: [
      { key: 'help1', effect: 'high' },
      { key: 'help2', effect: 'high', action: 'boost-preset' },
      { key: 'help3', effect: 'low', action: 'doctor' }
    ],
    wont: 2
  },
  network: {
    helps: [
      { key: 'help1', effect: 'high' },
      { key: 'help2', effect: 'low' },
      { key: 'help3', effect: 'high' }
    ],
    wont: 2
  },
  unclear: {
    helps: [{ key: 'help1', effect: 'low', action: 'overlay-on' }],
    wont: 1
  }
}

/** The advice for a verdict kind, in the given language (a fresh copy every call). */
export function adviceFor(kind: BottleneckKind, t: Translate): Advice {
  const a = ADVICE[kind]
  // The keys are built from the kind and the table above; every one exists in the catalog (tests/i18n.test.ts checks the catalog, tests/bottleneck-advice.test.ts every kind).
  const k = (suffix: string): string => t(`insights.bn.${kind}.${suffix}` as MessageKey as 'insights.bn.gpu-bound.headline')
  return {
    headline: k('headline'),
    explain: k('explain'),
    helps: a.helps.map((s) => ({ text: k(s.key), effect: s.effect, ...(s.action ? { action: s.action } : {}) })),
    wontHelp: Array.from({ length: a.wont }, (_, i) => k(`wont${i + 1}`))
  }
}

/** Seconds as "8 min" / "45 s". */
export function formatDuration(sec: number, t: Translate): string {
  if (sec < 90) return t('insights.bn.sec', { n: Math.max(0, Math.round(sec)) })
  return t('insights.bn.min', { n: Math.round(sec / 60) })
}

/** The numbers that led to the verdict, as sentences. Only what was actually read. */
export function evidenceLines(v: BottleneckVerdict, t: Translate): string[] {
  const e: BottleneckEvidence = v.evidence
  const out: string[] = []
  const n = (x: number): number => Math.round(x)
  out.push(t('insights.bn.ev.based', { play: formatDuration(v.activeSec, t) }))
  if (e.fpsAvg !== null) {
    out.push(e.frametimeCv !== null ? t('insights.bn.ev.fpsCv', { fps: n(e.fpsAvg), cv: n(e.frametimeCv * 100) }) : t('insights.bn.ev.fps', { fps: n(e.fpsAvg) }))
  }
  if (e.gpuAvg !== null) {
    out.push(e.gpuHighSec >= 10 ? t('insights.bn.ev.gpuHigh', { gpu: n(e.gpuAvg), high: 93, time: formatDuration(e.gpuHighSec, t) }) : t('insights.bn.ev.gpu', { gpu: n(e.gpuAvg) }))
  }
  if (e.maxCoreP95 !== null) {
    out.push(e.cpuAvg !== null ? t('insights.bn.ev.coreCpu', { core: n(e.maxCoreP95), cpu: n(e.cpuAvg) }) : t('insights.bn.ev.core', { core: n(e.maxCoreP95) }))
  } else if (e.cpuAvg !== null) {
    out.push(v.inferred ? t('insights.bn.ev.cpuInferred', { cpu: n(e.cpuAvg) }) : t('insights.bn.ev.cpu', { cpu: n(e.cpuAvg) }))
  }
  if (e.ramFreeMinPct !== null) {
    out.push(e.commitMaxPct !== null ? t('insights.bn.ev.ramCommit', { free: n(e.ramFreeMinPct), commit: n(e.commitMaxPct) }) : t('insights.bn.ev.ram', { free: n(e.ramFreeMinPct) }))
  }
  if (e.diskAvg !== null) {
    out.push(e.spikeSec > 0 ? t('insights.bn.ev.diskSpikes', { disk: n(e.diskAvg), busy: e.spikeDiskSec, spikes: e.spikeSec }) : t('insights.bn.ev.disk', { disk: n(e.diskAvg) }))
  }
  if (e.gpuTempMax !== null || e.cpuTempMax !== null) {
    const parts: string[] = []
    if (e.gpuTempMax !== null) parts.push(t('insights.bn.ev.gpuTemp', { c: n(e.gpuTempMax) }))
    if (e.cpuTempMax !== null) parts.push(t('insights.bn.ev.cpuTemp', { c: n(e.cpuTempMax) }))
    const temps = parts.join(', ')
    out.push(e.clockRatioMin !== null ? t('insights.bn.ev.tempsClock', { temps, clock: n(e.clockRatioMin * 100) }) : t('insights.bn.ev.temps', { temps }))
  }
  if (e.pingAvg !== null) {
    out.push(e.pingP95 !== null ? t('insights.bn.ev.pingP95', { ping: n(e.pingAvg), p95: n(e.pingP95) }) : t('insights.bn.ev.ping', { ping: n(e.pingAvg) }))
  }
  if (v.kind === 'frame-cap' && e.capFps !== null) out.push(t('insights.bn.ev.cap', { fps: e.capFps }))
  return out
}

/** One line for the Dashboard: "Last session: GPU-bound" (+ confidence). */
export function shortVerdict(v: BottleneckVerdict, t: Translate): string {
  return v.kind === 'unclear' ? t('insights.bn.lastUnclear') : t('insights.bn.last', { verdict: kindWithConfidence(v.kind, v.level, t) })
}

export function missingHelp(code: MissingCode, t: Translate): string {
  return t(`insights.bn.missing.${code}`)
}

// bottleneck: end
