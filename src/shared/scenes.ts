/**
 * Scenes: named bundles of settings the app already has, switched on and off as one unit.
 *
 * A scene is a short list of typed steps. Each step names ONE existing setting and the value to put
 * it at (the refresh rate, the power plan, the screen colours, the bypass profile, the overlay, a
 * microphone preset). Nothing here is a new capability: the main process applies each step through
 * the feature that already owns that setting, and writes what it changed to the restore points.
 *
 * Pure module (schemas, wording, bounds): the main process and the renderer build the same text.
 * scenes.json has its own version and never lives in data.json.
 */
import { z } from 'zod'
import type { GateFeature } from './acgate'
import { MIC_PRESET_NAMES } from './mic'
import { gammaPresetIdSchema, idSchema } from './schemas'
import type { Translate } from './i18n'

export const SCENES_FILE = 'scenes.json'
export const SCENES_FILE_VERSION = 1
export const MAX_SCENES = 30
export const MAX_STEPS = 40
/** Games that can have a scene bound to them. */
export const MAX_BINDINGS = 500

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** The name of what a step points at ("Power saver", "My profile"), kept so the list reads well when it is gone. */
const labelSchema = z.string().trim().max(80).optional()

export const SCENE_STEP_KINDS = ['display-refresh', 'power-plan', 'gamma', 'bypass', 'overlay', 'mic-preset'] as const
export type SceneStepKind = (typeof SCENE_STEP_KINDS)[number]

export const SCENE_KIND_LABELS: Record<SceneStepKind, string> = {
  'display-refresh': 'Refresh rate',
  'power-plan': 'Power plan',
  gamma: 'Screen colours',
  bypass: 'Discord bypass',
  overlay: 'Stats overlay',
  'mic-preset': 'Microphone preset'
}

/** The anti-cheat gate's name for the kinds the gate documents. Kinds not listed are never gated. */
export const SCENE_KIND_GATE: Partial<Record<SceneStepKind, GateFeature>> = {
  'display-refresh': 'refresh-rate',
  gamma: 'gamma',
  bypass: 'bypass',
  overlay: 'overlay',
  'mic-preset': 'mic-engine'
}

export const sceneStepSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('display-refresh'), hz: z.number().int().min(24).max(1000) }).strict(),
  z.object({ kind: z.literal('power-plan'), guid: z.string().regex(GUID_RE, 'a power plan id (GUID)'), label: labelSchema }).strict(),
  z.object({ kind: z.literal('gamma'), preset: gammaPresetIdSchema }).strict(),
  z.object({ kind: z.literal('bypass'), profileId: idSchema, label: labelSchema }).strict(),
  z.object({ kind: z.literal('overlay'), visible: z.boolean() }).strict(),
  z.object({ kind: z.literal('mic-preset'), preset: z.enum(MIC_PRESET_NAMES) }).strict()
])
export type SceneStep = z.infer<typeof sceneStepSchema>

const stepsSchema = z
  .array(sceneStepSchema)
  .max(MAX_STEPS, `a scene has at most ${MAX_STEPS} steps`)
  .superRefine((steps, ctx) => {
    const seen = new Set<string>()
    steps.forEach((st, i) => {
      if (seen.has(st.kind)) ctx.addIssue({ code: 'custom', path: [i], message: `"${SCENE_KIND_LABELS[st.kind]}" is in this scene twice` })
      seen.add(st.kind)
    })
  })
const sceneNameSchema = z.string().trim().min(1).max(40)

export const sceneSchema = z.object({ id: idSchema, name: sceneNameSchema, steps: stepsSchema }).strict()
export type Scene = z.infer<typeof sceneSchema>

export const bindingSchema = z.object({ sceneId: idSchema, auto: z.boolean() }).strict()
export type SceneBinding = z.infer<typeof bindingSchema>

/** What is on right now: enough to put every changed step back, even after a restart. */
export const activeStepSchema = z
  .object({
    kind: z.enum(SCENE_STEP_KINDS),
    before: z.string().max(200),
    after: z.string().max(200),
    /** Owner-specific facts needed to undo exactly this step. */
    token: z.record(z.string(), z.unknown()),
    journalId: z.string().max(80)
  })
  .strict()
export type ActiveStep = z.infer<typeof activeStepSchema>

export const activeSceneSchema = z
  .object({
    sceneId: z.string().max(80),
    sceneName: z.string().max(40),
    startedAt: z.string().max(40),
    /** The game this was applied for: leaving happens when that game exits. null = applied by hand. */
    forGameId: z.string().max(80).nullable(),
    steps: z.array(activeStepSchema).max(MAX_STEPS)
  })
  .strict()
export type ActiveScene = z.infer<typeof activeSceneSchema>

export const scenesFileSchema = z
  .object({
    version: z.literal(SCENES_FILE_VERSION),
    scenes: z.array(sceneSchema).max(MAX_SCENES, `there are at most ${MAX_SCENES} scenes`),
    /** gameId -> the scene offered when that game starts. */
    bindings: z.record(z.string().min(1).max(80), bindingSchema),
    active: activeSceneSchema.nullable()
  })
  .strict()
  .superRefine((f, ctx) => {
    const ids = new Set<string>()
    const names = new Set<string>()
    f.scenes.forEach((s, i) => {
      if (ids.has(s.id)) ctx.addIssue({ code: 'custom', path: ['scenes', i, 'id'], message: `scene id "${s.id}" is used twice` })
      ids.add(s.id)
      const n = s.name.toLowerCase()
      if (names.has(n)) ctx.addIssue({ code: 'custom', path: ['scenes', i, 'name'], message: `there are two scenes called "${s.name}"` })
      names.add(n)
    })
    const entries = Object.entries(f.bindings)
    if (entries.length > MAX_BINDINGS) ctx.addIssue({ code: 'custom', path: ['bindings'], message: `at most ${MAX_BINDINGS} games can have a scene` })
    for (const [gameId, b] of entries) {
      if (!ids.has(b.sceneId)) ctx.addIssue({ code: 'custom', path: ['bindings', gameId], message: `the scene "${b.sceneId}" does not exist` })
    }
  })
export type ScenesFile = z.infer<typeof scenesFileSchema>

export function createDefaultScenesFile(): ScenesFile {
  return { version: SCENES_FILE_VERSION, scenes: [], bindings: {}, active: null }
}

// ---- wording --------------------------------------------------------------------------------------------

/**
 * The value a step wants as a fixed code ("240 Hz", "shown", "running (Roblox)", "preset Clear"). It is
 * compared with what the backend reads and kept in the change journal, so it is never translated: the
 * page shows it through `sceneValueText`.
 */
export function wantedText(step: SceneStep): string {
  switch (step.kind) {
    case 'display-refresh':
      return `${step.hz} Hz`
    case 'power-plan':
      return step.label && step.label !== '' ? step.label : step.guid
    case 'gamma':
      return step.preset === 'off' ? 'off' : step.preset
    case 'bypass':
      return step.label && step.label !== '' ? `running (${step.label})` : `running (${step.profileId})`
    case 'overlay':
      return step.visible ? 'shown' : 'hidden'
    case 'mic-preset':
      return `preset ${step.preset}`
  }
}

/** The name of a kind of step, for people. (SCENE_KIND_LABELS stays English for the file schema's messages.) */
export function sceneKindLabel(kind: SceneStepKind, t: Translate): string {
  return t(`dashboard.scenes.kind.${kind}`)
}

function gammaPresetText(preset: string, t: Translate): string {
  if (preset === 'off' || preset === 'light' || preset === 'strong' || preset === 'custom') return t(`dashboard.scenes.gamma.${preset}`)
  return preset
}

/** A value code from `wantedText` or the backend's read, in words for the page. */
export function sceneValueText(kind: SceneStepKind, value: string, t: Translate): string {
  switch (kind) {
    case 'gamma':
      return gammaPresetText(value, t)
    case 'overlay':
      return value === 'shown' ? t('dashboard.scenes.value.shown') : value === 'hidden' ? t('dashboard.scenes.value.hidden') : value
    case 'bypass': {
      if (value === 'stopped') return t('dashboard.scenes.value.stopped')
      const m = /^running \((.*)\)$/.exec(value)
      return m ? t('dashboard.scenes.value.running', { name: m[1] ?? '' }) : value
    }
    case 'mic-preset': {
      const m = /^preset (.*)$/.exec(value)
      return m ? t('dashboard.scenes.value.preset', { name: m[1] ?? '' }) : value
    }
    default:
      return value
  }
}

/** One plain line for what the step does. */
export function stepSentence(step: SceneStep, t: Translate): string {
  switch (step.kind) {
    case 'display-refresh':
      return t('dashboard.scenes.step.refresh', { hz: step.hz })
    case 'power-plan':
      return t('dashboard.scenes.step.powerPlan', { plan: wantedText(step) })
    case 'gamma':
      return step.preset === 'off' ? t('dashboard.scenes.step.gammaOff') : t('dashboard.scenes.step.gamma', { preset: gammaPresetText(step.preset, t) })
    case 'bypass':
      return t('dashboard.scenes.step.bypass', { profile: step.label && step.label !== '' ? step.label : step.profileId })
    case 'overlay':
      return step.visible ? t('dashboard.scenes.step.overlayShow') : t('dashboard.scenes.step.overlayHide')
    case 'mic-preset':
      return t('dashboard.scenes.step.mic', { preset: step.preset })
  }
}

// ---- what the page gets ----------------------------------------------------------------------------------

export type PreviewVerdict = 'will-change' | 'already' | 'blocked' | 'unavailable'

export interface PreviewRow {
  index: number
  step: SceneStep
  kind: SceneStepKind
  label: string
  sentence: string
  /** The value now; null when it could not be read. */
  current: string | null
  wanted: string
  verdict: PreviewVerdict
  /** Why a step is blocked or unavailable, or why it is already as wanted. */
  reason: string | null
}

export interface ScenePreview {
  sceneId: string
  sceneName: string
  rows: PreviewRow[]
  willChange: number
  /** Games running now whose anti-cheat blocked a step, named for the page. */
  protectedBy: string[]
  /** Another scene is on: it must be left first. */
  activeElsewhere: string | null
}

export interface StepOutcome {
  index: number
  kind: SceneStepKind
  label: string
  result: 'applied' | 'skipped' | 'failed' | 'rolled-back' | 'rollback-failed'
  reason: string | null
}

export interface SceneApplyResult {
  ok: boolean
  sceneName: string
  outcomes: StepOutcome[]
  /** The step that failed (and so stopped the scene), when one did. */
  failedStep: { index: number; kind: SceneStepKind; label: string; error: string } | null
  /** What could not be rolled back after a failure; still listed as on so Leave can try again. */
  stuck: string[]
}

export interface SceneLeaveResult {
  ok: boolean
  sceneName: string
  outcomes: StepOutcome[]
  stuck: string[]
}

/** What the sentences on the page say a step did, one line each. */
export function outcomeLine(o: StepOutcome, t: Translate): string {
  const label = o.label
  const reason = o.reason ?? ''
  switch (o.result) {
    case 'applied':
      return t('dashboard.scenes.outcome.applied', { label })
    case 'skipped':
      return reason ? t('dashboard.scenes.outcome.skippedWhy', { label, reason }) : t('dashboard.scenes.outcome.skipped', { label })
    case 'failed':
      return reason ? t('dashboard.scenes.outcome.failedWhy', { label, reason }) : t('dashboard.scenes.outcome.failed', { label })
    case 'rolled-back':
      return t('dashboard.scenes.outcome.rolledBack', { label })
    case 'rollback-failed':
      return reason ? t('dashboard.scenes.outcome.rollbackFailedWhy', { label, reason }) : t('dashboard.scenes.outcome.rollbackFailed', { label })
  }
}

export interface ScenesState {
  scenes: Scene[]
  bindings: Record<string, SceneBinding>
  active: ActiveScene | null
  loadError: string | null
  safeMode: boolean
}

// ---- IPC argument schemas (used by src/main/ipc-validation.ts) ----------------------------------------------

export const sceneInputSchema = z.object({ name: sceneNameSchema, steps: stepsSchema }).strict()
export type SceneInput = z.infer<typeof sceneInputSchema>
