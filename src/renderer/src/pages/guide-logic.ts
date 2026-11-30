/**
 * The words and the state of the Game boost "How to use this page" list and of the status banner.
 * Pure functions of what the page already knows, so the wording can be tested without a window.
 * The texts come from the "boost" catalog through the translator the caller passes.
 */
import { tweakDef, type PresetId, type TweakId } from '../../../shared/boost2'
import type { Translate } from '../../../shared/i18n'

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


/** Join whole sentences with a space, skipping empty ones. */
const sentences = (...parts: string[]): string => parts.filter((p) => p !== '').join(' ')

export function deriveGuideSteps(i: GuideInput, t: Translate): GuideStep[] {
  const steps: GuideStep[] = []
  const noTweaks = i.tweaks.length === 0
  const needHelper = i.tweaks.filter((tw) => tweakDef(tw).needsHelper).length
  const allNeedHelper = !noTweaks && needHelper === i.tweaks.length
  const game = i.gameName

  // 1. Pick the game
  steps.push({
    id: 'pick',
    title: t('boost.step.pick.title'),
    status: i.boostEnabled ? 'done' : 'todo',
    text: i.boostEnabled
      ? i.gameCount > 1
        ? t('boost.step.pick.onMany', { game })
        : t('boost.step.pick.on', { game })
      : t('boost.step.pick.off', { game }),
    reason: null,
    action: i.boostEnabled
      ? i.gameCount > 1
        ? { kind: 'scroll', label: t('boost.step.pick.change'), target: GUIDE_TARGETS.game }
        : null
      : { kind: 'enable', label: t('boost.step.pick.enable', { game }) }
  })

  // 2. Choose a preset
  steps.push({
    id: 'preset',
    title: t('boost.step.preset.title'),
    status: noTweaks ? 'todo' : 'done',
    text: noTweaks
      ? t('boost.step.preset.none')
      : i.matchedPreset
        ? t('boost.step.preset.on', { preset: t(`tune.preset.${i.matchedPreset}.title`), count: i.tweaks.length })
        : t('boost.step.preset.custom', { count: i.tweaks.length }),
    reason: null,
    action: noTweaks
      ? { kind: 'safePreset', label: t('boost.step.preset.useSafe') }
      : { kind: 'scroll', label: t('boost.step.preset.show'), target: GUIDE_TARGETS.presets }
  })

  // 3. Preview
  steps.push({
    id: 'preview',
    title: t('boost.step.preview.title'),
    status: noTweaks ? 'blocked' : i.previewed ? 'done' : 'todo',
    text: i.previewed ? t('boost.step.preview.done') : t('boost.step.preview.todo'),
    reason: noTweaks ? t('boost.step.preview.reason') : null,
    action: noTweaks ? null : { kind: 'preview', label: i.previewed ? t('boost.step.preview.again') : t('boost.step.preview.action') }
  })

  // 4. Start the game, then apply
  const applyTitle = t('boost.step.apply.title')
  let apply: GuideStep
  if (i.appliedHere) {
    apply = { id: 'apply', title: applyTitle, status: 'done', text: t('boost.step.apply.appliedHere', { game }), reason: null, action: null }
  } else if (noTweaks) {
    apply = { id: 'apply', title: applyTitle, status: 'blocked', text: t('boost.step.apply.what'), reason: t('boost.step.apply.reasonPreset'), action: null }
  } else if (i.appliedElsewhere) {
    apply = {
      id: 'apply',
      title: applyTitle,
      status: 'blocked',
      text: t('boost.step.apply.oneGame'),
      reason: t('boost.step.apply.reasonElsewhere', { game: i.appliedElsewhere }),
      action: null
    }
  } else if (allNeedHelper && !i.helperConnected) {
    apply = {
      id: 'apply',
      title: applyTitle,
      status: 'blocked',
      text: t('boost.step.apply.what'),
      reason: t('boost.step.apply.reasonHelper'),
      action: null
    }
  } else if (!i.gameRunning && i.autoOn) {
    apply = { id: 'apply', title: applyTitle, status: 'done', text: t('boost.step.apply.auto', { game }), reason: null, action: null }
  } else if (!i.gameRunning) {
    apply = {
      id: 'apply',
      title: applyTitle,
      status: 'blocked',
      text: t('boost.step.apply.start'),
      reason: t('boost.step.apply.notRunning', { game }),
      action: { kind: 'scroll', label: t('boost.step.apply.showAuto'), target: GUIDE_TARGETS.auto }
    }
  } else {
    const helperNote = !i.helperConnected && needHelper > 0 ? t('boost.step.apply.helperNote', { count: needHelper }) : ''
    apply = {
      id: 'apply',
      title: applyTitle,
      status: 'todo',
      text: sentences(t('boost.step.apply.running', { game }), helperNote),
      reason: null,
      action: { kind: 'apply', label: t('boost.step.apply.action') }
    }
  }
  steps.push(apply)

  // 5. Compare
  const compareTitle = t('boost.step.compare.title')
  const done = i.compareRuns !== null && i.compareRuns.off > 0 && i.compareRuns.on > 0
  let compare: GuideStep
  if (done) {
    compare = {
      id: 'compare',
      title: compareTitle,
      status: 'done',
      text: t('boost.step.compare.done'),
      reason: null,
      action: { kind: 'scroll', label: t('boost.step.compare.showComparison'), target: GUIDE_TARGETS.compare }
    }
  } else if (!i.overlayOn) {
    compare = {
      id: 'compare',
      title: compareTitle,
      status: 'blocked',
      text: t('boost.step.compare.what'),
      reason: t('boost.step.compare.reasonOverlay'),
      action: { kind: 'overlay', label: t('boost.step.compare.overlayOn') }
    }
  } else if (!i.gameRunning) {
    compare = {
      id: 'compare',
      title: compareTitle,
      status: 'blocked',
      text: t('boost.step.compare.what'),
      reason: t('boost.step.compare.reasonNotRunning', { game }),
      action: { kind: 'scroll', label: t('boost.step.compare.show'), target: GUIDE_TARGETS.compare }
    }
  } else {
    compare = {
      id: 'compare',
      title: compareTitle,
      status: 'todo',
      text: t('boost.step.compare.todo'),
      reason: null,
      action: { kind: 'scroll', label: t('boost.step.compare.go'), target: GUIDE_TARGETS.compare }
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

export function advancedBanner(i: BannerInput, t: Translate): Banner {
  const selected = i.selectedName
  const state = i.selectedRunning ? t('boost.banner.running') : t('boost.banner.notRunning')
  const s = i.session
  if (s) {
    const same = s.gameName === selected
    const problems = s.errors.length > 0 ? t('boost.banner.problems', { errors: s.errors.join('; ') }) : ''
    const tone = s.errors.length > 0 ? 'warn' : 'ok'
    const count = s.itemCount
    const game = s.gameName
    if (s.persistentOnly) {
      return {
        tone,
        title: same ? t('boost.banner.leftOn', { game }) : t('boost.banner.leftOnEditing', { game, selected, state }),
        body: sentences(t('boost.banner.persistBody', { count }), problems)
      }
    }
    const running = i.runningNames.some((n) => n.toLowerCase() === s.gameName.toLowerCase())
    const there = running ? t('boost.banner.running') : t('boost.banner.exited')
    if (same) {
      return {
        tone,
        title: t('boost.banner.applied', { game, there }),
        body: sentences(t('boost.banner.appliedBody', { count }), problems)
      }
    }
    return {
      tone,
      title: t('boost.banner.appliedEditing', { game, there, selected, state }),
      body: sentences(t('boost.banner.appliedEditingBody', { count, game, selected }), problems)
    }
  }
  let lastLine = ''
  if (i.last) {
    const details = [...i.last.errors, ...i.last.notes].join(' ')
    lastLine = details ? t('boost.banner.lastRestore', { game: i.last.gameName, details }) : t('boost.banner.lastRestoreClean', { game: i.last.gameName })
  }
  if (i.selectedRunning) {
    return {
      tone: 'info',
      title: t('boost.banner.idleRunning', { selected }),
      body: sentences(i.tweakCount === 0 ? t('boost.banner.idleRunningNoPreset') : t('boost.banner.idleRunningPress'), lastLine)
    }
  }
  let what: string
  if (i.tweakCount === 0) what = t('boost.banner.idleNoPreset')
  else if (i.autoOn) what = t('boost.banner.idleAuto', { selected })
  else what = t('boost.banner.idleStart', { selected })
  return { tone: 'info', title: t('boost.banner.idle', { selected }), body: sentences(what, lastLine) }
}

// ---- the preview ---------------------------------------------------------------------------------------------

/**
 * True when most of the "Left alone" list is "already set the good way", so the page can say why.
 * The reasons are built in the active language, so the Turkish "zaten" counts as well as "already".
 */
export function showAlreadyOnHint(skipped: readonly { reason: string }[]): boolean {
  if (skipped.length < 3) return false
  const already = skipped.filter((s) => /\balready\b|(^|\s)zaten(\s|$)/i.test(s.reason)).length
  return already >= 2 && already * 2 >= skipped.length
}

/** Why most rows of the "Left alone" list say "already on". */
export function alreadyOnHint(t: Translate): string {
  return t('boost.alreadyOnHint')
}

// ---- recommended setup ---------------------------------------------------------------------------------------

/** What "Recommended setup" set, as lines for the page. */
export function recommendedSummary(
  r: { gameName: string; presetTitle: string; tweakTitles: readonly string[]; boostEnabled: boolean; auto: boolean },
  t: Translate
): string[] {
  const game = r.gameName
  return [
    t('boost.summary.preset', { preset: r.presetTitle, tweaks: r.tweakTitles.join(', ') }),
    r.boostEnabled ? t('boost.summary.enabledOn', { game }) : t('boost.summary.enabledOff', { game }),
    r.auto ? t('boost.summary.autoOn', { game }) : t('boost.summary.autoOff')
  ]
}
