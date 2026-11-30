/**
 * Game Conductor: the pure shapes and logic behind the per-game "before / during / after" run sheet.
 *
 * It is NOT a second automation engine. The controller's game-start and game-exit code already
 * does every step listed here; this file only (a) names those steps, (b) builds the sheet a person
 * reads from the settings the game already has, and why each step will or will not run, and (c)
 * turns what actually happened into one summary line. The two things a person can change here
 * are a per-game "switched off" list and the order of the steps that do not depend on each other.
 *
 * No Node modules: the renderer imports this file.
 */
// conductor: begin
import { z } from 'zod'
import { featureLabel, type GateFeature } from './acgate'
import type { Translate } from './i18n'

export const CONDUCTOR_FILE = 'conductor.json'
export const CONDUCTOR_FILE_VERSION = 1

// ---- the steps ---------------------------------------------------------------------------------------------

/** One name each, used by the controller, the sheet and the file. Listed in the order the controller runs them by default. */
export const STEP_IDS = ['gate', 'stop-bypass', 'bypass', 'gamma', 'refresh-rate', 'overlay', 'crosshair', 'boost', 'advanced', 'mic'] as const
export type StepId = (typeof STEP_IDS)[number]

/** The steps that depend on nothing before them besides the gate: these are the ones that can be reordered. */
export const MOVABLE_STEPS = ['gamma', 'refresh-rate', 'overlay', 'crosshair', 'boost', 'advanced', 'mic'] as const satisfies readonly StepId[]
export type MovableStep = (typeof MOVABLE_STEPS)[number]

/** Steps a person can switch off for a game (the gate is a look, not an action). */
export const SWITCHABLE_STEPS = ['stop-bypass', 'bypass', ...MOVABLE_STEPS] as const satisfies readonly StepId[]
export type SwitchableStep = (typeof SWITCHABLE_STEPS)[number]

/** The order the game's exit puts things back in (the controller's order, not the start order). */
export const END_ORDER = ['advanced', 'mic', 'boost', 'bypass', 'gamma', 'overlay', 'crosshair', 'refresh-rate'] as const satisfies readonly StepId[]

/** A step's title (`games.step.<id>`) and where its own setting lives, in the words of the pages (`games.setting.<id>`). */
export function stepTitle(id: StepId, t: Translate): string {
  return t(`games.step.${id}`)
}

export function stepSetting(id: StepId, t: Translate): string {
  return t(`games.setting.${id}`)
}

/** The gate features each step stands for (a step is left out when all of its features are skipped). */
const STEP_FEATURES: Partial<Record<StepId, readonly GateFeature[]>> = {
  bypass: ['bypass'],
  gamma: ['gamma'],
  'refresh-rate': ['refresh-rate'],
  overlay: ['overlay'],
  crosshair: ['crosshair'],
  boost: ['boost-priority', 'boost-suspend'],
  advanced: ['boost-priority'],
  mic: ['mic-engine']
}

// ---- what is kept on disk ----------------------------------------------------------------------------------

const stepSchema = z.enum(STEP_IDS)

export const runResultSchema = z.object({
  id: stepSchema,
  /** The step changed something (so it has something to put back). */
  applied: z.boolean(),
  /** Why it did not run, or the error it raised (one sentence). */
  note: z.string().max(400),
  /** The start raised (a step that failed to start changed nothing and counts as failed). */
  startFailed: z.boolean(),
  undo: z.enum(['none', 'pending', 'restored', 'failed'])
})
export type RunResult = z.infer<typeof runResultSchema>

export const runRecordSchema = z.object({
  gameId: z.string().max(80),
  gameName: z.string().max(60),
  startedAt: z.string().max(40),
  endedAt: z.string().max(40).nullable(),
  steps: z.array(runResultSchema).max(20),
  /** What was put back after the exit, one sentence per problem. */
  problems: z.array(z.string().max(400)).max(20)
})
export type RunRecord = z.infer<typeof runRecordSchema>

export const gameConductorSchema = z.object({
  off: z.array(z.enum(SWITCHABLE_STEPS)).max(12),
  order: z.array(z.enum(MOVABLE_STEPS)).max(12),
  last: runRecordSchema.nullable()
})
export type GameConductor = z.infer<typeof gameConductorSchema>

export const conductorFileSchema = z
  .object({
    version: z.literal(CONDUCTOR_FILE_VERSION),
    games: z.record(z.string().max(80), gameConductorSchema)
  })
  .refine((f) => Object.keys(f.games).length <= 50, { message: 'at most 50 games' })
export type ConductorFile = z.infer<typeof conductorFileSchema>

export function createDefaultConductorFile(): ConductorFile {
  return { version: CONDUCTOR_FILE_VERSION, games: {} }
}

/** What a person changed for one game: a step switched off, or the order of the movable steps. */
export interface ConductorChoice {
  off: SwitchableStep[]
  order: MovableStep[]
}
export const EMPTY_CHOICE: ConductorChoice = { off: [], order: [] }

/** The order the controller runs the movable steps in: the saved one first (known names only), then the rest as before. */
export function movableOrder(saved: readonly string[]): MovableStep[] {
  const out: MovableStep[] = []
  for (const s of saved) {
    const id = s as MovableStep
    if ((MOVABLE_STEPS as readonly string[]).includes(id) && !out.includes(id)) out.push(id)
  }
  for (const s of MOVABLE_STEPS) if (!out.includes(s)) out.push(s)
  return out
}

// ---- the facts the sheet is built from ---------------------------------------------------------------------

export interface ConductorFacts {
  game: { id: string; name: string; exe: string }
  /** A weak (shared or generic) program name: nothing is applied by itself. */
  weakReason: string | null
  bypass: { profileName: string | null; stopFirst: boolean; state: string }
  gamma: { preset: string; activeNow: string }
  refreshHz: number | null
  overlay: { wanted: boolean; visibleNow: boolean }
  crosshair: boolean
  boost: { enabled: boolean; auto: boolean; closeApps: number; suspendApps: number; raisePriority: boolean; powerPlan: string; activeNow: boolean }
  advanced: { auto: boolean; tweaks: number; tuned: boolean }
  mic: boolean
  gate: { active: boolean; mode: 'warn' | 'block' | 'off'; product: string | null; risky: GateFeature[]; skip: GateFeature[] }
  choice: ConductorChoice
}

export type StepOutcome = 'runs' | 'asks' | 'skipped' | 'switched-off' | 'not-set'

export interface SheetStep {
  /** Unique within the sheet: the step id, prefixed by its phase for the rows that are not a start step. */
  key: string
  id: StepId | null
  phase: 'before' | 'during' | 'after'
  /** 1-based position inside the phase. */
  position: number
  title: string
  /** What it does, in the words of the app. */
  detail: string
  /** Where its own setting lives. */
  setting: string
  outcome: StepOutcome
  /** Why it will run, or why it will not (one sentence). */
  reason: string
  canSwitch: boolean
  canMove: boolean
}

export interface RunSheet {
  gameId: string
  gameName: string
  /** One sentence above the list (weak name, gate mode). Empty when there is nothing to say. */
  note: string
  before: SheetStep[]
  during: SheetStep[]
  after: SheetStep[]
  choice: ConductorChoice
  last: RunRecord | null
  lastSummary: string | null
}

// ---- the sheet ---------------------------------------------------------------------------------------------

interface Verdict {
  outcome: StepOutcome
  reason: string
  detail: string
}

const gateSkips = (f: ConductorFacts, id: StepId): GateFeature[] => (STEP_FEATURES[id] ?? []).filter((x) => f.gate.skip.includes(x))

function andList(features: readonly GateFeature[], t: Translate): string {
  return features.map((x) => featureLabel(x, t)).join(t('games.cond.and'))
}

function gateReason(f: ConductorFacts, features: readonly GateFeature[], t: Translate): string {
  return t('games.cond.gateReason', { who: f.gate.product ?? t('games.ac.its'), features: andList(features, t) })
}

/** A bypass state ("running") in words. */
function bypassStateWord(state: string, t: Translate): string {
  return state === 'running' || state === 'starting' || state === 'stopping' || state === 'external' ? t(`games.bypassState.${state}`) : t('games.bypassState.other', { state })
}

/** A gamma preset id ("light") in words; a name the app does not know is shown as it is. */
function gammaWord(preset: string, t: Translate): string {
  return preset === 'off' || preset === 'light' || preset === 'strong' || preset === 'custom' ? t(`games.gammaPreset.${preset}`) : preset
}

/** The decision for one start step, from the same inputs the controller reads. */
export function stepVerdict(f: ConductorFacts, id: StepId, t: Translate): Verdict {
  const off = (f.choice.off as readonly string[]).includes(id)
  const base = (detail: string, configured: boolean, notSet: string): Verdict | null => {
    if (!configured) return { outcome: 'not-set', reason: notSet, detail }
    if (off) return { outcome: 'switched-off', reason: t('games.cond.switchedOff'), detail }
    if (f.weakReason) {
      return { outcome: 'skipped', reason: t('games.cond.weak', { exe: f.game.exe, reason: f.weakReason }), detail }
    }
    return null
  }
  switch (id) {
    case 'gate': {
      const detail = t('games.cond.gate.detail')
      if (f.weakReason) return { outcome: 'skipped', reason: t('games.cond.gate.weak'), detail }
      if (f.gate.mode === 'off') return { outcome: 'not-set', reason: t('games.cond.gate.off'), detail }
      if (!f.gate.active) return { outcome: 'not-set', reason: t('games.cond.gate.inactive'), detail }
      const n = f.gate.risky.length
      const what = n === 0 ? t('games.cond.gate.nothingRisky') : t('games.cond.gate.risky', { count: n })
      return {
        outcome: 'runs',
        reason: t('games.cond.gate.reason', {
          who: f.gate.product ?? t('games.cond.gate.its'),
          what,
          mode: f.gate.mode === 'block' ? t('games.cond.gate.block') : t('games.cond.gate.warn')
        }),
        detail
      }
    }
    case 'stop-bypass': {
      const detail = t('games.cond.stop.detail')
      const b = base(detail, f.bypass.stopFirst, t('games.cond.stop.notSet'))
      if (b) return b
      if (f.bypass.state !== 'running' && f.bypass.state !== 'starting') return { outcome: 'skipped', reason: t('games.cond.stop.notRunning'), detail }
      return { outcome: 'runs', reason: t('games.cond.stop.runs'), detail }
    }
    case 'bypass': {
      const name = f.bypass.profileName
      const detail = name ? t('games.cond.bypass.detailNamed', { name }) : t('games.cond.bypass.detail')
      const b = base(detail, name !== null, t('games.cond.bypass.notSet'))
      if (b) return b
      if (f.bypass.stopFirst && !(f.choice.off as readonly string[]).includes('stop-bypass')) {
        return { outcome: 'skipped', reason: t('games.cond.bypass.stopFirst'), detail }
      }
      const g = gateSkips(f, 'bypass')
      if (g.length > 0) return { outcome: 'skipped', reason: gateReason(f, g, t), detail }
      if (f.bypass.state !== 'stopped' && f.bypass.state !== 'error') {
        return { outcome: 'skipped', reason: t('games.cond.bypass.busy', { state: bypassStateWord(f.bypass.state, t) }), detail }
      }
      return { outcome: 'runs', reason: t('games.cond.bypass.runs'), detail }
    }
    case 'gamma': {
      const detail = t('games.cond.gamma.detail', { preset: gammaWord(f.gamma.preset, t) })
      const b = base(detail, f.gamma.preset !== 'off', t('games.cond.gamma.notSet'))
      if (b) return b
      const g = gateSkips(f, 'gamma')
      if (g.length > 0) return { outcome: 'skipped', reason: gateReason(f, g, t), detail }
      if (f.gamma.activeNow !== 'off') return { outcome: 'skipped', reason: t('games.cond.gamma.busy', { preset: gammaWord(f.gamma.activeNow, t) }), detail }
      return { outcome: 'runs', reason: t('games.cond.gamma.runs'), detail }
    }
    case 'refresh-rate': {
      const detail = f.refreshHz === null ? t('games.cond.refresh.detailUnset') : t('games.cond.refresh.detail', { hz: f.refreshHz })
      const b = base(detail, f.refreshHz !== null, t('games.cond.refresh.notSet'))
      if (b) return b
      const g = gateSkips(f, 'refresh-rate')
      if (g.length > 0) return { outcome: 'skipped', reason: gateReason(f, g, t), detail }
      return { outcome: 'runs', reason: t('games.cond.refresh.runs', { hz: f.refreshHz ?? '' }), detail }
    }
    case 'overlay': {
      const detail = t('games.cond.overlay.detail')
      const b = base(detail, f.overlay.wanted, t('games.cond.overlay.notSet'))
      if (b) return b
      const g = gateSkips(f, 'overlay')
      if (g.length > 0) return { outcome: 'skipped', reason: gateReason(f, g, t), detail }
      if (f.overlay.visibleNow) return { outcome: 'skipped', reason: t('games.cond.overlay.busy'), detail }
      return { outcome: 'runs', reason: t('games.cond.overlay.runs'), detail }
    }
    case 'crosshair': {
      const detail = t('games.cond.crosshair.detail')
      const b = base(detail, f.crosshair, t('games.cond.crosshair.notSet'))
      if (b) return b
      const g = gateSkips(f, 'crosshair')
      if (g.length > 0) return { outcome: 'skipped', reason: gateReason(f, g, t), detail }
      return { outcome: 'runs', reason: t('games.cond.crosshair.runs'), detail }
    }
    case 'boost': {
      const parts: string[] = []
      if (f.boost.closeApps > 0) parts.push(t('games.cond.boost.closes', { count: f.boost.closeApps }))
      if (f.boost.suspendApps > 0) parts.push(t('games.cond.boost.suspends', { n: f.boost.suspendApps }))
      if (f.boost.raisePriority) parts.push(t('games.cond.boost.priority'))
      if (f.boost.powerPlan !== 'none') parts.push(t('games.cond.boost.power'))
      const detail = parts.length > 0 ? t('games.cond.boost.detail', { parts: parts.join(', ') }) : t('games.cond.boost.detailEmpty')
      const b = base(detail, f.boost.enabled, t('games.cond.boost.notSet'))
      if (b) return b
      if (f.boost.activeNow) return { outcome: 'skipped', reason: t('games.cond.boost.active'), detail }
      if (!f.boost.auto) return { outcome: 'asks', reason: t('games.cond.boost.asks'), detail }
      const left = (STEP_FEATURES.boost ?? []).filter((x) => f.gate.skip.includes(x))
      if (left.length > 0) {
        const keepsPriority = f.boost.raisePriority && !left.includes('boost-priority')
        const keepsSuspend = f.boost.suspendApps > 0 && !left.includes('boost-suspend')
        const anything = f.boost.closeApps > 0 || f.boost.powerPlan !== 'none' || keepsPriority || keepsSuspend
        if (!anything) return { outcome: 'skipped', reason: gateReason(f, left, t), detail }
        return { outcome: 'runs', reason: t('games.cond.boost.partial', { features: andList(left, t) }), detail }
      }
      return { outcome: 'runs', reason: t('games.cond.boost.runs'), detail }
    }
    case 'advanced': {
      const detail = f.advanced.tweaks > 0 ? t('games.cond.advanced.detailCount', { n: f.advanced.tweaks }) : t('games.cond.advanced.detail')
      const configured = f.advanced.auto && f.advanced.tweaks > 0
      const b = base(detail, configured, f.advanced.tweaks === 0 ? t('games.cond.advanced.noTweaks') : t('games.cond.advanced.notAuto'))
      if (b) return b
      const g = gateSkips(f, 'advanced')
      if (g.length > 0 && f.advanced.tuned === false) {
        return { outcome: 'runs', reason: t('games.cond.advanced.gated'), detail }
      }
      if (f.advanced.tuned) return { outcome: 'runs', reason: t('games.cond.advanced.tuned'), detail }
      return { outcome: 'runs', reason: t('games.cond.advanced.runs'), detail }
    }
    case 'mic': {
      const detail = t('games.cond.mic.detail')
      const b = base(detail, f.mic, t('games.cond.mic.notSet'))
      if (b) return b
      const g = gateSkips(f, 'mic')
      if (g.length > 0) return { outcome: 'skipped', reason: gateReason(f, g, t), detail }
      return { outcome: 'runs', reason: t('games.cond.mic.runs'), detail }
    }
  }
}

/** The sheet of one game, from facts. Pure: nothing is read or changed here. `t` words it (the main process's language). */
export function buildRunSheet(f: ConductorFacts, t: Translate, last: RunRecord | null = null, live: RunRecord | null = null): RunSheet {
  const order: StepId[] = ['gate', 'stop-bypass', 'bypass', ...movableOrder(f.choice.order)]
  const verdicts = new Map<StepId, Verdict>()
  for (const id of order) verdicts.set(id, stepVerdict(f, id, t))

  const before: SheetStep[] = order.map((id, i) => {
    const v = { ...(verdicts.get(id) as Verdict) }
    const done = live?.steps.find((s) => s.id === id)
    if (done) {
      // The game is running: show what this run really did instead of what would happen now.
      if (done.applied) Object.assign(v, { outcome: 'runs', reason: t('games.run.done') })
      else if (done.startFailed) Object.assign(v, { outcome: 'skipped', reason: t('games.run.failed', { note: done.note }) })
      else if (v.outcome === 'runs') Object.assign(v, { outcome: 'skipped', reason: t('games.run.notApplied', { note: done.note }) })
    }
    return {
      key: `before:${id}`,
      id,
      phase: 'before',
      position: i + 1,
      title: stepTitle(id, t),
      detail: v.detail,
      setting: stepSetting(id, t),
      outcome: v.outcome,
      reason: v.reason,
      canSwitch: (SWITCHABLE_STEPS as readonly string[]).includes(id),
      canMove: (MOVABLE_STEPS as readonly string[]).includes(id)
    }
  })

  const during: SheetStep[] = []
  const add = (key: string, title: string, detail: string, setting: string, outcome: StepOutcome, reason: string): void => {
    during.push({ key: `during:${key}`, id: null, phase: 'during', position: during.length + 1, title, detail, setting, outcome, reason, canSwitch: false, canMove: false })
  }
  add('session', t('games.during.session'), t('games.during.sessionDetail'), t('games.setting.sessions'), f.weakReason ? 'skipped' : 'runs', f.weakReason ? t('games.during.sessionWeak') : t('games.during.sessionRuns'))
  add('frames', t('games.during.frames'), t('games.during.framesDetail'), t('games.setting.overlayPage'), 'runs', t('games.during.framesReason'))
  const ov = verdicts.get('overlay') as Verdict
  const fpsOn = f.overlay.visibleNow || ov.outcome === 'runs'
  add('fps', t('games.during.fps'), t('games.during.fpsDetail'), t('games.setting.overlay'), fpsOn ? 'runs' : 'skipped', fpsOn ? t('games.during.fpsOn') : t('games.during.fpsOff'))
  if (f.advanced.tuned) add('tune', t('games.during.tune'), t('games.during.tuneDetail'), t('games.setting.autotune'), fpsOn ? 'runs' : 'skipped', fpsOn ? t('games.during.tuneOn') : t('games.during.tuneOff'))

  const ranIds = new Set(before.filter((s) => s.id !== null && s.outcome === 'runs').map((s) => s.id))
  const after: SheetStep[] = []
  for (const id of END_ORDER) {
    const v = before.find((s) => s.id === id) as SheetStep
    const runs = ranIds.has(id)
    const asks = id === 'boost' && v.outcome === 'asks'
    after.push({
      key: `after:${id}`,
      id,
      phase: 'after',
      position: after.length + 1,
      title: t(`games.undoTitle.${id}`),
      detail: t(`games.undo.${id}`),
      setting: stepSetting(id, t),
      outcome: runs ? 'runs' : asks ? 'asks' : 'skipped',
      reason: runs ? t('games.after.runs') : asks ? t('games.after.asks') : t('games.after.nothing'),
      canSwitch: false,
      canMove: false
    })
  }
  after.push({
    key: 'after:record',
    id: null,
    phase: 'after',
    position: after.length + 1,
    title: t('games.after.record'),
    detail: t('games.after.recordDetail'),
    setting: t('games.setting.sessions'),
    outcome: 'runs',
    reason: t('games.after.recordReason'),
    canSwitch: false,
    canMove: false
  })

  let note = ''
  if (f.weakReason) note = t('games.note.weak', { exe: f.game.exe, reason: f.weakReason })
  else if (f.gate.active && f.gate.mode === 'block' && f.gate.risky.length > 0) note = t('games.note.blocks', { count: f.gate.risky.length })

  return { gameId: f.game.id, gameName: f.game.name, note, before, during, after, choice: f.choice, last, lastSummary: last ? summarizeRun(last, t).line : null }
}

// ---- the outcome of a real run ----------------------------------------------------------------------------

export interface RunSummary {
  /** Changes the run made that had something to put back. */
  changes: number
  restored: number
  failed: number
  /** One sentence for the page. */
  line: string
  finished: boolean
}

export function summarizeRun(r: RunRecord, t: Translate): RunSummary {
  const changed = r.steps.filter((s) => s.applied)
  const startFailed = r.steps.filter((s) => s.startFailed).length
  const restored = changed.filter((s) => s.undo === 'restored').length
  const undoFailed = changed.filter((s) => s.undo === 'failed').length
  const failed = startFailed + undoFailed
  const finished = r.endedAt !== null
  let line: string
  if (!finished) {
    line = changed.length === 0 ? t('games.summary.runningNone') : t('games.summary.running', { count: changed.length, failed })
  } else if (changed.length === 0 && failed === 0) {
    line = t('games.summary.none')
  } else {
    line = t('games.summary.done', { count: changed.length, restored, failed })
  }
  return { changes: changed.length, restored, failed, line, finished }
}
// conductor: end
