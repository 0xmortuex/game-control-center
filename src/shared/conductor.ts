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
import { FEATURE_LABELS, type GateFeature } from './acgate'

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

export const STEP_TITLES: Record<StepId, string> = {
  gate: 'Look at the anti-cheat gate',
  'stop-bypass': 'Stop the bypass first',
  bypass: 'Start the bypass',
  gamma: 'Set the screen gamma',
  'refresh-rate': 'Switch the refresh rate',
  overlay: 'Show the stats overlay',
  crosshair: 'Show the crosshair',
  boost: 'Boost the PC',
  advanced: 'Apply the advanced boost',
  mic: 'Set the microphone preset'
}

/** Where each step's own setting lives, in the words of the pages. */
export const STEP_SETTINGS: Record<StepId, string> = {
  gate: 'Games page, Anti-cheat',
  'stop-bypass': 'Games page, Anti-cheat: stop the bypass before this game',
  bypass: 'Games page, Bypass profile',
  gamma: 'Games page, Gamma preset',
  'refresh-rate': 'Games page, Display refresh rate',
  overlay: 'Games page, Stats overlay',
  crosshair: 'Games page, Crosshair',
  boost: 'Boost page, Game boost (apply by itself)',
  advanced: 'Advanced boost page, apply when the game starts',
  mic: 'Audio page, Microphone preset for this game'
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

function gateReason(f: ConductorFacts, features: readonly GateFeature[]): string {
  const who = f.gate.product ?? 'its anti-cheat'
  return `Left out because ${who} documents ${features.map((x) => FEATURE_LABELS[x]).join(' and ')} as risky and this game's gate is set to block them.`
}

/** The decision for one start step, from the same inputs the controller reads. */
export function stepVerdict(f: ConductorFacts, id: StepId): Verdict {
  const off = (f.choice.off as readonly string[]).includes(id)
  const base = (detail: string, configured: boolean, notSet: string): Verdict | null => {
    if (!configured) return { outcome: 'not-set', reason: notSet, detail }
    if (off) return { outcome: 'switched-off', reason: 'You switched this step off for this game in the run sheet. The setting itself is kept.', detail }
    if (f.weakReason) {
      return { outcome: 'skipped', reason: `Nothing is applied by itself because ${f.game.exe} is a shared or generic program name (${f.weakReason}).`, detail }
    }
    return null
  }
  switch (id) {
    case 'gate': {
      const detail = 'Before anything is switched on, what the game\'s anti-cheat documents as risky is looked at. Nothing holds the game back.'
      if (f.weakReason) return { outcome: 'skipped', reason: 'Not looked at: the program name is shared or generic, so nothing is applied.', detail }
      if (f.gate.mode === 'off') return { outcome: 'not-set', reason: 'The gate is off for this game.', detail }
      if (!f.gate.active) return { outcome: 'not-set', reason: 'No kernel-level anti-cheat is known for this game, so there is nothing to look at.', detail }
      const n = f.gate.risky.length
      const what = n === 0 ? 'nothing documented as risky is switched on' : `${n} switched-on action${n === 1 ? ' is' : 's are'} documented as risky`
      return {
        outcome: 'runs',
        reason: `${f.gate.product ?? 'Its anti-cheat'}: ${what}. ${f.gate.mode === 'block' ? 'Risky ones are left out without asking.' : 'You get a notice and can skip them with one click.'}`,
        detail
      }
    }
    case 'stop-bypass': {
      const detail = 'Stops the bypass (through its own stop path) before the game starts, so the game never sees it.'
      const b = base(detail, f.bypass.stopFirst, 'Not set for this game.')
      if (b) return b
      if (f.bypass.state !== 'running' && f.bypass.state !== 'starting') return { outcome: 'skipped', reason: 'The bypass is not running, so there is nothing to stop.', detail }
      return { outcome: 'runs', reason: 'The bypass is running, so it is stopped first.', detail }
    }
    case 'bypass': {
      const name = f.bypass.profileName
      const detail = name ? `Starts the bypass profile "${name}" for this game and stops it again when the game ends.` : 'Starts the chosen bypass profile for this game and stops it again when the game ends.'
      const b = base(detail, name !== null, 'No bypass profile is chosen for this game.')
      if (b) return b
      if (f.bypass.stopFirst && !(f.choice.off as readonly string[]).includes('stop-bypass')) {
        return { outcome: 'skipped', reason: '"Stop the bypass first" is on for this game, so the bypass is not started.', detail }
      }
      const g = gateSkips(f, 'bypass')
      if (g.length > 0) return { outcome: 'skipped', reason: gateReason(f, g), detail }
      if (f.bypass.state !== 'stopped' && f.bypass.state !== 'error') {
        return { outcome: 'skipped', reason: `The bypass is already ${f.bypass.state}, so it is left as it is.`, detail }
      }
      return { outcome: 'runs', reason: 'A bypass profile is chosen and the bypass is stopped.', detail }
    }
    case 'gamma': {
      const detail = `Sets the screen gamma to the "${f.gamma.preset}" preset and puts it back to normal when the game ends.`
      const b = base(detail, f.gamma.preset !== 'off', 'The gamma preset is off for this game.')
      if (b) return b
      const g = gateSkips(f, 'gamma')
      if (g.length > 0) return { outcome: 'skipped', reason: gateReason(f, g), detail }
      if (f.gamma.activeNow !== 'off') return { outcome: 'skipped', reason: `Gamma is already set to "${f.gamma.activeNow}", so it is left as it is.`, detail }
      return { outcome: 'runs', reason: 'A gamma preset is chosen and gamma is at normal.', detail }
    }
    case 'refresh-rate': {
      const detail = `Switches the main display to ${f.refreshHz ?? 'the chosen'} Hz (only the refresh rate) and puts it back when the game ends.`
      const b = base(detail, f.refreshHz !== null, 'No refresh rate is chosen for this game.')
      if (b) return b
      const g = gateSkips(f, 'refresh-rate')
      if (g.length > 0) return { outcome: 'skipped', reason: gateReason(f, g), detail }
      return { outcome: 'runs', reason: `A refresh rate of ${f.refreshHz} Hz is chosen. Skipped at the time only if another game already holds a change or the display no longer offers it.`, detail }
    }
    case 'overlay': {
      const detail = 'Shows the stats overlay (and starts FPS capture for the running game); hides it again when the game ends.'
      const b = base(detail, f.overlay.wanted, 'The overlay is off for this game.')
      if (b) return b
      const g = gateSkips(f, 'overlay')
      if (g.length > 0) return { outcome: 'skipped', reason: gateReason(f, g), detail }
      if (f.overlay.visibleNow) return { outcome: 'skipped', reason: 'The overlay is already showing, so it is left as it is (FPS capture follows it).', detail }
      return { outcome: 'runs', reason: 'The overlay is on for this game and not showing yet.', detail }
    }
    case 'crosshair': {
      const detail = 'Shows the crosshair overlay window over the game; hides it when the game ends.'
      const b = base(detail, f.crosshair, 'No crosshair is switched on for this game.')
      if (b) return b
      const g = gateSkips(f, 'crosshair')
      if (g.length > 0) return { outcome: 'skipped', reason: gateReason(f, g), detail }
      return { outcome: 'runs', reason: 'A crosshair is switched on for this game.', detail }
    }
    case 'boost': {
      const parts: string[] = []
      if (f.boost.closeApps > 0) parts.push(`closes ${f.boost.closeApps} app${f.boost.closeApps === 1 ? '' : 's'}`)
      if (f.boost.suspendApps > 0) parts.push(`suspends ${f.boost.suspendApps}`)
      if (f.boost.raisePriority) parts.push('raises the game\'s priority')
      if (f.boost.powerPlan !== 'none') parts.push('switches the power plan')
      const detail = `${parts.length > 0 ? `Game boost ${parts.join(', ')}` : 'Game boost (nothing chosen to change)'}; everything it changed is put back when the game ends.`
      const b = base(detail, f.boost.enabled, 'Game boost is off for this game.')
      if (b) return b
      if (f.boost.activeNow) return { outcome: 'skipped', reason: 'A boost is already active, so this one is not started.', detail }
      if (!f.boost.auto) return { outcome: 'asks', reason: 'Boost does not apply by itself for this game: you get a notice and the Boost page, and decide there.', detail }
      const left = (STEP_FEATURES.boost ?? []).filter((x) => f.gate.skip.includes(x))
      if (left.length > 0) {
        const keepsPriority = f.boost.raisePriority && !left.includes('boost-priority')
        const keepsSuspend = f.boost.suspendApps > 0 && !left.includes('boost-suspend')
        const anything = f.boost.closeApps > 0 || f.boost.powerPlan !== 'none' || keepsPriority || keepsSuspend
        if (!anything) return { outcome: 'skipped', reason: gateReason(f, left), detail }
        return { outcome: 'runs', reason: `Applies by itself, with ${left.map((x) => FEATURE_LABELS[x]).join(' and ')} left out by the anti-cheat gate.`, detail }
      }
      return { outcome: 'runs', reason: 'Boost is on and applies by itself for this game.', detail }
    }
    case 'advanced': {
      const detail = `Applies the advanced tweaks chosen for this game${f.advanced.tweaks > 0 ? ` (${f.advanced.tweaks})` : ''} and restores each one when the game ends.`
      const configured = f.advanced.auto && f.advanced.tweaks > 0
      const b = base(detail, configured, f.advanced.tweaks === 0 ? 'No advanced tweak is chosen for this game.' : '"Apply when the game starts" is off for this game.')
      if (b) return b
      const g = gateSkips(f, 'advanced')
      if (g.length > 0 && f.advanced.tuned === false) {
        return { outcome: 'runs', reason: `Applies by itself, with the tweaks that change another program's priority, cores or efficiency mode left out by the anti-cheat gate.`, detail }
      }
      if (f.advanced.tuned) return { outcome: 'runs', reason: 'Auto-tune is on for this game and decides what is applied (what it kept, plus at most one trial).', detail }
      return { outcome: 'runs', reason: '"Apply when the game starts" is on and tweaks are chosen.', detail }
    }
    case 'mic': {
      const detail = 'Sets the microphone preset chosen for this game and puts the earlier microphone settings back when the game ends.'
      const b = base(detail, f.mic, 'No microphone preset is chosen for this game.')
      if (b) return b
      const g = gateSkips(f, 'mic')
      if (g.length > 0) return { outcome: 'skipped', reason: gateReason(f, g), detail }
      return { outcome: 'runs', reason: 'A microphone preset is chosen for this game.', detail }
    }
  }
}

const UNDO_DETAIL: Record<(typeof END_ORDER)[number], string> = {
  advanced: 'Puts every advanced tweak back to what it was before.',
  mic: 'Puts the earlier microphone settings back.',
  boost: 'Puts back what boost changed (priority, power plan, suspended and closed apps).',
  bypass: 'Stops the bypass that this game started.',
  gamma: 'Puts the screen gamma back to normal.',
  overlay: 'Hides the stats overlay and stops FPS capture.',
  crosshair: 'Hides the crosshair.',
  'refresh-rate': 'Puts the refresh rate back to what it was.'
}

/** The sheet of one game, from facts. Pure: nothing is read or changed here. */
export function buildRunSheet(f: ConductorFacts, last: RunRecord | null = null, live: RunRecord | null = null): RunSheet {
  const order: StepId[] = ['gate', 'stop-bypass', 'bypass', ...movableOrder(f.choice.order)]
  const verdicts = new Map<StepId, Verdict>()
  for (const id of order) verdicts.set(id, stepVerdict(f, id))

  const before: SheetStep[] = order.map((id, i) => {
    const v = { ...(verdicts.get(id) as Verdict) }
    const done = live?.steps.find((s) => s.id === id)
    if (done) {
      // The game is running: show what this run really did instead of what would happen now.
      if (done.applied) Object.assign(v, { outcome: 'runs', reason: 'Done in this run.' })
      else if (done.startFailed) Object.assign(v, { outcome: 'skipped', reason: `Failed in this run: ${done.note}` })
      else if (v.outcome === 'runs') Object.assign(v, { outcome: 'skipped', reason: `Not applied in this run: ${done.note}` })
    }
    return {
      key: `before:${id}`,
      id,
      phase: 'before',
      position: i + 1,
      title: STEP_TITLES[id],
      detail: v.detail,
      setting: STEP_SETTINGS[id],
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
  add('session', 'Keep the session history', 'The clock of the run, what was switched on, and what was put back, in the Sessions page.', 'Sessions page', f.weakReason ? 'skipped' : 'runs', f.weakReason ? 'Counted as played; nothing is applied for a shared program name.' : 'Always on for a game in the list.')
  add('frames', 'Record the frame summary', 'The frame times seen during the run become the session\'s summary when FPS capture has data.', 'Overlay page', 'runs', 'Follows FPS capture; no data means no summary.')
  const ov = verdicts.get('overlay') as Verdict
  const fpsOn = f.overlay.visibleNow || ov.outcome === 'runs'
  add('fps', 'Capture FPS', 'Reads the running game\'s frame times while the stats overlay is showing.', 'Games page, Stats overlay', fpsOn ? 'runs' : 'skipped', fpsOn ? 'The stats overlay is showing (or will be), so frame times are read.' : 'The stats overlay is off, so there is no FPS reading.')
  if (f.advanced.tuned) add('tune', 'Auto-tune measures the session', 'Auto-tune compares frame times with and without a trial tweak.', 'Auto-tune page', f.overlay.visibleNow || ov.outcome === 'runs' ? 'runs' : 'skipped', f.overlay.visibleNow || ov.outcome === 'runs' ? 'The stats overlay gives it an FPS reading.' : 'No FPS reading without the stats overlay, so no trial this session.')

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
      title: `Undo: ${STEP_TITLES[id].toLowerCase()}`,
      detail: UNDO_DETAIL[id as (typeof END_ORDER)[number]],
      setting: STEP_SETTINGS[id],
      outcome: runs ? 'runs' : asks ? 'asks' : 'skipped',
      reason: runs ? 'The start step runs, so this puts it back.' : asks ? 'Runs only if you applied the boost yourself during the game.' : 'Nothing was changed by the start step, so there is nothing to put back.',
      canSwitch: false,
      canMove: false
    })
  }
  after.push({
    key: 'after:record',
    id: null,
    phase: 'after',
    position: after.length + 1,
    title: 'Write the summary',
    detail: 'Closes the restore points and the session, and says how many changes were put back and how many failed.',
    setting: 'Sessions page',
    outcome: 'runs',
    reason: 'Always runs when the game ends.',
    canSwitch: false,
    canMove: false
  })

  let note = ''
  if (f.weakReason) note = `${f.game.exe} is a shared or generic program name (${f.weakReason}), so nothing below is applied by itself.`
  else if (f.gate.active && f.gate.mode === 'block' && f.gate.risky.length > 0) note = `The anti-cheat gate blocks ${f.gate.risky.length} documented-risky action${f.gate.risky.length === 1 ? '' : 's'} for this game.`

  return { gameId: f.game.id, gameName: f.game.name, note, before, during, after, choice: f.choice, last, lastSummary: last ? summarizeRun(last).line : null }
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

export function summarizeRun(r: RunRecord): RunSummary {
  const changed = r.steps.filter((s) => s.applied)
  const startFailed = r.steps.filter((s) => s.startFailed).length
  const restored = changed.filter((s) => s.undo === 'restored').length
  const undoFailed = changed.filter((s) => s.undo === 'failed').length
  const failed = startFailed + undoFailed
  const finished = r.endedAt !== null
  let line: string
  if (!finished) {
    line = changed.length === 0 ? 'Running: nothing was changed for this run.' : `Running: ${changed.length} change${changed.length === 1 ? '' : 's'} applied so far, ${failed} failed.`
  } else if (changed.length === 0 && failed === 0) {
    line = 'Nothing was changed for this run, so there was nothing to put back.'
  } else {
    line = `Restored ${restored} of ${changed.length} change${changed.length === 1 ? '' : 's'}, ${failed} failed.`
  }
  return { changes: changed.length, restored, failed, line, finished }
}
// conductor: end
