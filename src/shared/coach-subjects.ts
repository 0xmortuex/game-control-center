/**
 * Turns what a page already shows (a Doctor finding, a lag incident, a verdict) into the subject
 * the coach explains. Pure. Every line is text the person can already see on that page; nothing is
 * read from anywhere else, so what the coach is given is never more than what is on screen. The
 * main process masks it again before it goes anywhere (src/shared/coach.ts, buildCoachPrompt).
 */
import type { CoachActionId, CoachSubject } from './coach'
import { CHECK_GROUP_LABELS, type CheckGroup, type DoctorCheck } from './doctor'
import type { LagCauseKind, LagIncident } from './lag'
import { adviceFor as bottleneckAdvice, evidenceLines, kindWithConfidence } from './bottleneck-advice'
import type { BottleneckVerdict } from './bottleneck'
import { adviceFor as throttleAdvice, kindTitle, reasonLabel, summaryLine, type ThrottleSummary } from './throttle'
import { i18nFor, type Translate } from './i18n'

// coach: begin

/**
 * The subjects are built in the language of the page that shows them. The functions called from
 * pages outside the insights area (Doctor, lag incidents, advanced boost) default to English until
 * those pages pass their translator.
 */
const EN: Translate = i18nFor('en').t

const GROUP_ACTIONS: Readonly<Record<CheckGroup, readonly CoachActionId[]>> = {
  helper: ['settings', 'doctor'],
  audio: ['settings'],
  bypass: ['bypass'],
  overlay: ['overlay', 'settings'],
  data: ['settings', 'doctor'],
  system: ['tools'],
  'game-ready': ['boost', 'overlay']
}

const CAUSE_ACTIONS: Readonly<Record<LagCauseKind, readonly CoachActionId[]>> = {
  disk: ['tools', 'boost'],
  'cpu-process': ['boost', 'tools'],
  'cpu-bound': ['boost'],
  'gpu-bound': ['boost'],
  memory: ['tools', 'boost'],
  network: ['network'],
  throttle: ['doctor']
}

const causeTitle = (kind: LagCauseKind, t: Translate): string => t(`insights.coach.cause.${kind}`)

export function doctorFindingSubject(c: DoctorCheck, t: Translate = EN): CoachSubject {
  return {
    kind: 'doctor-finding',
    title: c.title,
    facts: [t('insights.coach.fact.area', { area: CHECK_GROUP_LABELS[c.group] }), t(`insights.coach.fact.result.${c.status}`), c.detail],
    ruleBased: { summary: c.detail, steps: c.todo ? [c.todo] : [] },
    actions: [...GROUP_ACTIONS[c.group]]
  }
}

function incidentFacts(inc: LagIncident, t: Translate): string[] {
  const facts: string[] = [t(`insights.coach.fact.happened.${inc.kind}`, { seconds: inc.seconds }), t('insights.coach.fact.summary', { summary: inc.headline })]
  const value = Math.round(inc.value)
  const worst = t(`insights.coach.fact.worst.${inc.kind}`, { value })
  facts.push(inc.normal !== null ? t('insights.coach.fact.worstNormal', { worst, normal: Math.round(inc.normal) }) : worst)
  for (const c of inc.causes) {
    facts.push(
      c.confidence !== undefined
        ? t('insights.coach.fact.causeSure', { cause: causeTitle(c.kind, t), text: c.text, pct: Math.round(c.confidence * 100) })
        : t('insights.coach.fact.cause', { cause: causeTitle(c.kind, t), text: c.text })
    )
  }
  for (const d of inc.details) facts.push(d)
  for (const s of inc.suspects) facts.push(s.what === 'cpu' ? t('insights.coach.fact.busyCpu', { name: s.name, pct: s.share }) : t('insights.coach.fact.busyDisk', { name: s.name, pct: s.share }))
  return facts
}

export function lagIncidentSubject(inc: LagIncident, t: Translate = EN): CoachSubject {
  const actions = new Set<CoachActionId>()
  for (const c of inc.causes) for (const a of CAUSE_ACTIONS[c.kind]) actions.add(a)
  return {
    kind: 'lag-incident',
    title: inc.headline,
    facts: incidentFacts(inc, t),
    ruleBased: { summary: inc.headline, steps: inc.suggestion ? [inc.suggestion] : [] },
    actions: [...actions]
  }
}

/** One cause from the flight recorder, with the readings behind it. */
export function flightCauseSubject(inc: LagIncident, cause: LagIncident['causes'][number], t: Translate = EN): CoachSubject {
  const facts: string[] = [t('insights.coach.fact.causeFound', { cause: causeTitle(cause.kind, t) }), cause.text]
  if (cause.confidence !== undefined) facts.push(t('insights.coach.fact.howSure', { pct: Math.round(cause.confidence * 100) }))
  for (const e of cause.evidence ?? []) facts.push(e)
  facts.push(t(`insights.coach.fact.partOf.${inc.kind}`, { seconds: inc.seconds }))
  return {
    kind: 'flight-cause',
    title: t('insights.coach.fact.cause', { cause: causeTitle(cause.kind, t), text: cause.text }),
    facts,
    ruleBased: { summary: cause.text, steps: inc.suggestion ? [inc.suggestion] : [] },
    actions: [...CAUSE_ACTIONS[cause.kind]]
  }
}

export function throttleSubject(th: ThrottleSummary, t: Translate): CoachSubject {
  const facts: string[] = [summaryLine(th, t), t('insights.coach.fact.heldBack', { held: th.throttledSec, play: th.playSec, pct: Math.round(th.share * 100) })]
  if (th.bySec.thermal > 0) facts.push(t('insights.coach.fact.heat', { s: th.bySec.thermal }))
  if (th.bySec.powerLimit > 0) facts.push(t('insights.coach.fact.powerLimit', { s: th.bySec.powerLimit }))
  if (th.bySec.powerMode > 0) facts.push(t('insights.coach.fact.powerMode', { s: th.bySec.powerMode }))
  if (th.bySec.unknown > 0) facts.push(t('insights.coach.fact.noReason', { s: th.bySec.unknown }))
  if (th.worst) facts.push(t('insights.coach.fact.worstStretch', { s: th.worst.durSec, kind: kindTitle(th.worst.kind, t), text: th.worst.text }))
  if (th.evidence.reasonsSeen.length > 0) facts.push(t('insights.coach.fact.reasons', { reasons: th.evidence.reasonsSeen.map((r) => reasonLabel(r, t)).join(', ') }))
  if (th.evidence.gpuTempMax !== null) facts.push(t('insights.coach.fact.gpuTemp', { c: Math.round(th.evidence.gpuTempMax) }))
  if (th.evidence.onBatterySec > 0) facts.push(t('insights.coach.fact.onBattery', { s: th.evidence.onBatterySec }))
  const advice = th.dominant ? throttleAdvice(th.dominant, th.worst?.scope ?? null, t, th.gpuVendor === 'nvidia') : null
  return {
    kind: 'throttle',
    title: advice ? advice.headline : summaryLine(th, t),
    facts,
    ruleBased: { summary: advice ? `${advice.headline} ${advice.explain}` : summaryLine(th, t), steps: advice ? advice.steps : [] },
    actions: ['doctor', 'boost']
  }
}

export function bottleneckSubject(v: BottleneckVerdict, t: Translate): CoachSubject {
  const a = bottleneckAdvice(v.kind, t)
  return {
    kind: 'bottleneck',
    title: kindWithConfidence(v.kind, v.level, t),
    facts: evidenceLines(v, t),
    ruleBased: { summary: `${a.headline} ${a.explain}`, steps: a.helps.map((h) => h.text) },
    actions: ['boost', 'overlay', 'doctor', 'sessions']
  }
}

/** A boost step that did not work: the problems the page already lists. */
export function boostFailureSubject(gameName: string | null, problems: readonly string[], t: Translate = EN): CoachSubject {
  return {
    kind: 'boost-failure',
    title: gameName ? t('insights.coach.boost.titleFor', { game: gameName }) : t('insights.coach.boost.title'),
    facts: problems.slice(0, 12).map((p) => (p.length > 300 ? `${p.slice(0, 299)}…` : p)),
    ruleBased: {
      summary: t('insights.coach.boost.summary'),
      steps: [t('insights.coach.boost.step1'), t('insights.coach.boost.step2')]
    },

    actions: ['boost', 'settings', 'doctor']
  }
}

// coach: end
