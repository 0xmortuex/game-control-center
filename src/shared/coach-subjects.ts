/**
 * Turns what a page already shows (a Doctor finding, a lag incident, a verdict) into the subject
 * the coach explains. Pure. Every line is text the person can already see on that page; nothing is
 * read from anywhere else, so what the coach is given is never more than what is on screen. The
 * main process masks it again before it goes anywhere (src/shared/coach.ts, buildCoachPrompt).
 */
import type { CoachActionId, CoachSubject } from './coach'
import { CHECK_GROUP_LABELS, type CheckGroup, type DoctorCheck } from './doctor'
import type { LagCauseKind, LagIncident } from './lag'
import { adviceFor as bottleneckAdvice, evidenceLines, KIND_LABEL as BOTTLENECK_LABEL } from './bottleneck-advice'
import type { BottleneckVerdict } from './bottleneck'
import { adviceFor as throttleAdvice, KIND_TITLE, REASON_LABEL, summaryLine, type ThrottleSummary } from './throttle'

// coach: begin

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

const CAUSE_TITLE: Readonly<Record<LagCauseKind, string>> = {
  disk: 'Disk',
  'cpu-process': 'A program used the CPU',
  'cpu-bound': 'CPU limit',
  'gpu-bound': 'Graphics card limit',
  memory: 'Memory',
  network: 'Network',
  throttle: 'Heat or power limit'
}

const KIND_TITLE_LAG = { frametime: 'a long frame', 'fps-drop': 'an FPS drop', ping: 'a ping spike' } as const

const STATUS_WORD = { pass: 'passed', warn: 'needs a look', fail: 'failed' } as const

export function doctorFindingSubject(c: DoctorCheck): CoachSubject {
  return {
    kind: 'doctor-finding',
    title: c.title,
    facts: [`Area: ${CHECK_GROUP_LABELS[c.group]}`, `Result: ${STATUS_WORD[c.status]}`, c.detail],
    ruleBased: { summary: c.detail, steps: c.todo ? [c.todo] : [] },
    actions: [...GROUP_ACTIONS[c.group]]
  }
}

function incidentFacts(inc: LagIncident): string[] {
  const facts: string[] = [`What happened: ${KIND_TITLE_LAG[inc.kind]}, ${inc.seconds} s`, `Summary: ${inc.headline}`]
  const unit = inc.kind === 'ping' ? 'ms ping' : inc.kind === 'fps-drop' ? 'FPS' : 'ms frame time'
  facts.push(`Worst reading ${Math.round(inc.value)} ${unit}${inc.normal !== null ? `, normal just before ${Math.round(inc.normal)}` : ''}`)
  for (const c of inc.causes) facts.push(`${CAUSE_TITLE[c.kind]}: ${c.text}${c.confidence !== undefined ? ` (about ${Math.round(c.confidence * 100)}% sure)` : ''}`)
  for (const d of inc.details) facts.push(d)
  for (const s of inc.suspects) facts.push(`Busy program: ${s.name} (${s.what === 'cpu' ? 'CPU' : 'disk'} ${s.share}%)`)
  return facts
}

export function lagIncidentSubject(inc: LagIncident): CoachSubject {
  const actions = new Set<CoachActionId>()
  for (const c of inc.causes) for (const a of CAUSE_ACTIONS[c.kind]) actions.add(a)
  return {
    kind: 'lag-incident',
    title: inc.headline,
    facts: incidentFacts(inc),
    ruleBased: { summary: inc.headline, steps: inc.suggestion ? [inc.suggestion] : [] },
    actions: [...actions]
  }
}

/** One cause from the flight recorder, with the readings behind it. */
export function flightCauseSubject(inc: LagIncident, cause: LagIncident['causes'][number]): CoachSubject {
  const facts: string[] = [`Cause found: ${CAUSE_TITLE[cause.kind]}`, cause.text]
  if (cause.confidence !== undefined) facts.push(`How sure the analysis is: about ${Math.round(cause.confidence * 100)}%`)
  for (const e of cause.evidence ?? []) facts.push(e)
  facts.push(`It was part of ${KIND_TITLE_LAG[inc.kind]} lasting ${inc.seconds} s`)
  return {
    kind: 'flight-cause',
    title: `${CAUSE_TITLE[cause.kind]}: ${cause.text}`,
    facts,
    ruleBased: { summary: cause.text, steps: inc.suggestion ? [inc.suggestion] : [] },
    actions: [...CAUSE_ACTIONS[cause.kind]]
  }
}

export function throttleSubject(th: ThrottleSummary): CoachSubject {
  const facts: string[] = [summaryLine(th), `Held back ${th.throttledSec} s of ${th.playSec} s of play (${Math.round(th.share * 100)}%)`]
  if (th.bySec.thermal > 0) facts.push(`Heat: ${th.bySec.thermal} s`)
  if (th.bySec.powerLimit > 0) facts.push(`Power limit: ${th.bySec.powerLimit} s`)
  if (th.bySec.powerMode > 0) facts.push(`Battery or Windows power mode: ${th.bySec.powerMode} s`)
  if (th.bySec.unknown > 0) facts.push(`No reason reported: ${th.bySec.unknown} s`)
  if (th.worst) facts.push(`Worst stretch: ${th.worst.durSec} s, ${KIND_TITLE[th.worst.kind]}. ${th.worst.text}`)
  if (th.evidence.reasonsSeen.length > 0) facts.push(`Reasons seen: ${th.evidence.reasonsSeen.map((r) => REASON_LABEL[r]).join(', ')}`)
  if (th.evidence.gpuTempMax !== null) facts.push(`GPU temperature up to ${Math.round(th.evidence.gpuTempMax)} degrees C`)
  if (th.evidence.onBatterySec > 0) facts.push(`On battery for ${th.evidence.onBatterySec} s`)
  const advice = th.dominant ? throttleAdvice(th.dominant, th.worst?.scope ?? null, th.gpuVendor === 'nvidia') : null
  return {
    kind: 'throttle',
    title: advice ? advice.headline : summaryLine(th),
    facts,
    ruleBased: { summary: advice ? `${advice.headline} ${advice.explain}` : summaryLine(th), steps: advice ? advice.steps : [] },
    actions: ['doctor', 'boost']
  }
}

export function bottleneckSubject(v: BottleneckVerdict): CoachSubject {
  const a = bottleneckAdvice(v.kind)
  return {
    kind: 'bottleneck',
    title: `${BOTTLENECK_LABEL[v.kind]} (${v.level} confidence)`,
    facts: evidenceLines(v),
    ruleBased: { summary: `${a.headline} ${a.explain}`, steps: a.helps.map((h) => h.text) },
    actions: ['boost', 'overlay', 'doctor', 'sessions']
  }
}

/** A boost step that did not work: the problems the page already lists. */
export function boostFailureSubject(gameName: string | null, problems: readonly string[]): CoachSubject {
  return {
    kind: 'boost-failure',
    title: gameName ? `Advanced boost problem for ${gameName}` : 'Advanced boost problem',
    facts: problems.slice(0, 12).map((p) => (p.length > 300 ? `${p.slice(0, 299)}…` : p)),
    ruleBased: {
      summary: 'Some steps of the advanced boost could not be done or could not be put back. The app tries to put them back again at the next start.',
      steps: ['Check that the admin helper is connected (Settings), then switch the tweak off and on again.', 'Open Doctor to see whether anything else is reported.']
    },
    actions: ['boost', 'settings', 'doctor']
  }
}

// coach: end
