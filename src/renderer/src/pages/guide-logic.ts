/**
 * The words and the state of the Game boost "How to use this page" list and of the status banner.
 * Pure functions of what the page already knows, so the wording can be tested without a window.
 */
import { PRESETS, tweakDef, type PresetId, type TweakId } from '../../../shared/boost2'

export type StepStatus = 'done' | 'todo' | 'blocked'
export type StepId = 'pick' | 'preset' | 'preview' | 'apply' | 'compare'

/** What the button on a step does. `scroll` moves to a part of the page; the others do the thing. */
export type StepAction =
  | { kind: 'enable'; label: string }
  | { kind: 'safePreset'; label: string }
  | { kind: 'preview'; label: string }
  | { kind: 'apply'; label: string }
  | { kind: 'overlay'; label: string }
  | { kind: 'scroll'; label: string; target: GuideTarget }

export interface GuideStep {
  id: StepId
  title: string
  status: StepStatus
  /** One or two short sentences about where this step stands. */
  text: string
  /** Why the step cannot be done right now (only when blocked). */
  reason: string | null
  action: StepAction | null
}

/** Element ids the guide scrolls to. */
export const GUIDE_TARGETS = {
  game: 'boost-game',
  plan: 'boost-advanced-plan',
  presets: 'boost-presets',
  preview: 'boost-advanced-actions',
  auto: 'boost-advanced-auto',
  compare: 'boost-compare'
} as const
export type GuideTarget = (typeof GUIDE_TARGETS)[keyof typeof GUIDE_TARGETS]

export interface GuideInput {
  gameName: string
  gameCount: number
  /** "Boost this game" is switched on for the selected game. */
  boostEnabled: boolean
  tweaks: readonly TweakId[]
  matchedPreset: PresetId | null
  /** A preview of the advanced boost was made on this page. */
  previewed: boolean
  gameRunning: boolean
  helperConnected: boolean
  /** The advanced boost is applied now to the selected game. */
  appliedHere: boolean
  /** The advanced boost is applied now to a different game. */
  appliedElsewhere: string | null
  autoOn: boolean
  overlayOn: boolean
  /** Runs recorded with the boost off and on; null while they are being read. */
  compareRuns: { off: number; on: number } | null
}

const PRESET_TITLE = (id: PresetId): string => PRESETS.find((p) => p.id === id)?.title ?? id

export function deriveGuideSteps(i: GuideInput): GuideStep[] {
  const steps: GuideStep[] = []
  const noTweaks = i.tweaks.length === 0
  const needHelper = i.tweaks.filter((t) => tweakDef(t).needsHelper).length
  const allNeedHelper = !noTweaks && needHelper === i.tweaks.length

  // 1. Pick the game
  steps.push({
    id: 'pick',
    title: 'Pick the game',
    status: i.boostEnabled ? 'done' : 'todo',
    text: i.boostEnabled
      ? `${i.gameName} is selected and its boost is on.${i.gameCount > 1 ? ' Use the game buttons at the top to pick another.' : ''}`
      : `${i.gameName} is selected, but its boost is switched off.`,
    reason: null,
    action: i.boostEnabled
      ? i.gameCount > 1
        ? { kind: 'scroll', label: 'Change game', target: GUIDE_TARGETS.game }
        : null
      : { kind: 'enable', label: `Switch on boost for ${i.gameName}` }
  })

  // 2. Choose a preset
  steps.push({
    id: 'preset',
    title: 'Choose a preset',
    status: noTweaks ? 'todo' : 'done',
    text: noTweaks
      ? 'Safe changes only your power setting and the game. Competitive adds your background apps. Everything situational turns on every tweak that has some evidence.'
      : i.matchedPreset
        ? `The ${PRESET_TITLE(i.matchedPreset)} preset is on (${i.tweaks.length} tweak${i.tweaks.length === 1 ? '' : 's'}).`
        : `A custom mix is on (${i.tweaks.length} tweak${i.tweaks.length === 1 ? '' : 's'}).`,
    reason: null,
    action: noTweaks ? { kind: 'safePreset', label: 'Use the Safe preset' } : { kind: 'scroll', label: 'Show the presets', target: GUIDE_TARGETS.presets }
  })

  // 3. Preview
  steps.push({
    id: 'preview',
    title: 'Preview what will change',
    status: noTweaks ? 'blocked' : i.previewed ? 'done' : 'todo',
    text: i.previewed ? 'You looked at the preview. Nothing has changed yet.' : 'The preview lists every change before it happens. Nothing changes yet.',
    reason: noTweaks ? 'Choose a preset first, so there is something to preview.' : null,
    action: noTweaks ? null : { kind: 'preview', label: i.previewed ? 'Preview again' : 'Preview' }
  })

  // 4. Start the game, then apply
  let apply: GuideStep
  if (i.appliedHere) {
    apply = { id: 'apply', title: 'Start the game, then apply', status: 'done', text: `Applied now to ${i.gameName}. It is put back when the game exits.`, reason: null, action: null }
  } else if (noTweaks) {
    apply = { id: 'apply', title: 'Start the game, then apply', status: 'blocked', text: 'Apply puts your chosen tweaks to work while the game runs.', reason: 'Choose a preset first.', action: null }
  } else if (i.appliedElsewhere) {
    apply = {
      id: 'apply',
      title: 'Start the game, then apply',
      status: 'blocked',
      text: 'Only one game is boosted at a time.',
      reason: `The boost is applied to ${i.appliedElsewhere} right now. It is put back when that game exits.`,
      action: null
    }
  } else if (allNeedHelper && !i.helperConnected) {
    apply = {
      id: 'apply',
      title: 'Start the game, then apply',
      status: 'blocked',
      text: 'Apply puts your chosen tweaks to work while the game runs.',
      reason: 'The admin helper is not connected, and every tweak you chose needs it. Set it up in Settings.',
      action: null
    }
  } else if (!i.gameRunning && i.autoOn) {
    apply = { id: 'apply', title: 'Start the game, then apply', status: 'done', text: `Set to apply by itself when ${i.gameName} starts.`, reason: null, action: null }
  } else if (!i.gameRunning) {
    apply = {
      id: 'apply',
      title: 'Start the game, then apply',
      status: 'blocked',
      text: 'Start the game, then press Apply now. Or switch on "Apply when the game starts" and just play.',
      reason: `${i.gameName} is not running.`,
      action: { kind: 'scroll', label: 'Show the auto-apply switch', target: GUIDE_TARGETS.auto }
    }
  } else {
    const helperNote = !i.helperConnected && needHelper > 0 ? ` ${needHelper} of your tweaks need the admin helper, which is not connected; they will be skipped.` : ''
    apply = {
      id: 'apply',
      title: 'Start the game, then apply',
      status: 'todo',
      text: `${i.gameName} is running. Press Apply now.${helperNote}`,
      reason: null,
      action: { kind: 'apply', label: 'Apply now' }
    }
  }
  steps.push(apply)

  // 5. Compare
  const done = i.compareRuns !== null && i.compareRuns.off > 0 && i.compareRuns.on > 0
  let compare: GuideStep
  if (done) {
    compare = {
      id: 'compare',
      title: 'Check it helped',
      status: 'done',
      text: 'You have runs with the boost off and on. The comparison is in the Compare card.',
      reason: null,
      action: { kind: 'scroll', label: 'Show the comparison', target: GUIDE_TARGETS.compare }
    }
  } else if (!i.overlayOn) {
    compare = {
      id: 'compare',
      title: 'Check it helped',
      status: 'blocked',
      text: 'Compare measures the game once with the boost off and once with it on.',
      reason: 'The overlay is off, and Compare needs its readings. Turn it on first.',
      action: { kind: 'overlay', label: 'Turn the overlay on' }
    }
  } else if (!i.gameRunning) {
    compare = {
      id: 'compare',
      title: 'Check it helped',
      status: 'blocked',
      text: 'Compare measures the game once with the boost off and once with it on.',
      reason: `${i.gameName} is not running. Start it first.`,
      action: { kind: 'scroll', label: 'Show Compare', target: GUIDE_TARGETS.compare }
    }
  } else {
    compare = {
      id: 'compare',
      title: 'Check it helped',
      status: 'todo',
      text: 'Measure once with the boost off and once with it on, in the same place in the game.',
      reason: null,
      action: { kind: 'scroll', label: 'Go to Compare', target: GUIDE_TARGETS.compare }
    }
  }
  steps.push(compare)
  return steps
}

/** The first step that is not done yet, or null when all five are. */
export function nextStep(steps: readonly GuideStep[]): GuideStep | null {
  return steps.find((s) => s.status !== 'done') ?? null
}

// ---- the status banner ---------------------------------------------------------------------------------------

export interface BannerInput {
  selectedName: string
  selectedRunning: boolean
  tweakCount: number
  autoOn: boolean
  session: { gameName: string; persistentOnly: boolean; itemCount: number; errors: string[] } | null
  /** Names of the games that are running now. */
  runningNames: readonly string[]
  last: { gameName: string; errors: string[]; notes: string[] } | null
}

export interface Banner {
  tone: 'ok' | 'warn' | 'info'
  title: string
  body: string
}

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`

export function advancedBanner(i: BannerInput): Banner {
  const sel = i.selectedName
  const selState = i.selectedRunning ? 'running' : 'not running'
  const s = i.session
  if (s) {
    const same = s.gameName === sel
    const problems = s.errors.length > 0 ? ` Problems: ${s.errors.join('; ')}` : ''
    const tone = s.errors.length > 0 ? 'warn' : 'ok'
    if (s.persistentOnly) {
      const body = `${plural(s.itemCount, 'change')} recorded (the fullscreen flag; it applies the next time the game starts). Use "Restore everything now" to undo it.${problems}`
      return {
        tone,
        title: same ? `Left on for ${s.gameName} until you undo it.` : `Left on for ${s.gameName} until you undo it. You are editing ${sel} (${selState}).`,
        body
      }
    }
    const running = i.runningNames.some((n) => n.toLowerCase() === s.gameName.toLowerCase())
    const there = running ? 'running' : 'exited, being put back'
    if (same) {
      return {
        tone,
        title: `Applied now to ${s.gameName} (${there}).`,
        body: `${plural(s.itemCount, 'change')} recorded; they are put back when the game exits.${problems}`
      }
    }
    return {
      tone,
      title: `Applied now to ${s.gameName} (${there}). You are editing ${sel} (${selState}).`,
      body: `${plural(s.itemCount, 'change')} recorded for ${s.gameName}; they are put back when it exits. Only one game is boosted at a time, so ${sel} has to wait until then.${problems}`
    }
  }
  const lastLine = i.last ? ` Last restore (${i.last.gameName}): ${[...i.last.errors, ...i.last.notes].join(' ') || 'everything was put back.'}` : ''
  if (i.selectedRunning) {
    return {
      tone: 'info',
      title: `Nothing is applied yet. ${sel} is running.`,
      body: (i.tweakCount === 0 ? 'Choose a preset, then press Apply now.' : 'Press Apply now to use the tweaks you chose.') + lastLine
    }
  }
  let what: string
  if (i.tweakCount === 0) what = 'Choose a preset, then start the game.'
  else if (i.autoOn) what = `Start ${sel}; the boost applies by itself when it starts.`
  else what = `Start ${sel}, then press Apply now. Or switch on "Apply when the game starts" and just play.`
  return { tone: 'info', title: `Nothing is applied. ${sel} is not running.`, body: what + lastLine }
}

// ---- the preview ---------------------------------------------------------------------------------------------

/** True when most of the "Left alone" list is "already set the good way", so the page can say why. */
export function showAlreadyOnHint(skipped: readonly { reason: string }[]): boolean {
  if (skipped.length < 3) return false
  const already = skipped.filter((s) => /\balready\b/i.test(s.reason)).length
  return already >= 2 && already * 2 >= skipped.length
}

export const ALREADY_ON_HINT = 'Why do most rows say "already on"? Your Windows already has these set the good way, so there is nothing to change.'

// ---- recommended setup ---------------------------------------------------------------------------------------

/** What "Recommended setup" set, as lines for the page. */
export function recommendedSummary(r: { gameName: string; presetTitle: string; tweakTitles: readonly string[]; boostEnabled: boolean; auto: boolean }): string[] {
  return [
    `${r.presetTitle} preset: ${r.tweakTitles.join(', ')}.`,
    `Boost this game: ${r.boostEnabled ? 'on' : 'off'} for ${r.gameName}.`,
    r.auto ? `Apply when the game starts: on. ${r.gameName} is boosted by itself next time it starts.` : 'Apply when the game starts: off. You press Apply now yourself.'
  ]
}
