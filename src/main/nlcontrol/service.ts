/**
 * Plain-sentence PC control, main side.
 *
 * A sentence becomes a PLAN (a list of steps from the closed list in src/shared/nlcontrol.ts). The
 * plan is shown first; nothing runs until `run` is called with the plan's id and the steps the person
 * left ticked. Every step then goes through the action's own code (the `NlActions` the app wires in),
 * which validates and journals exactly as when its own page's button is pressed. "Undo that" goes
 * through the restore points (`undoEntries`) for what was journalled, and through the action's own
 * "put the saved choice back" for settings. The anti-cheat gate is asked again at run time and its
 * answer wins over anything the page sent.
 *
 * This file has no Electron or Windows calls of its own: everything real arrives through `NlDeps`, so
 * the tests and the safe-mode probe run it on an in-memory fake.
 */
// nlcontrol: begin
import {
  buildAssistPrompt,
  createDefaultNlFile,
  interpretSentence,
  nlFileSchema,
  nlTextSchema,
  NL_FILE_VERSION,
  NL_MAX_RUNS,
  parseAssistAnswer,
  planStepSchema,
  stepFacts,
  AssistAnswerError,
  type NlAssistState,
  type NlContext,
  type NlFile,
  type NlGame,
  type NlInterpretation,
  type NlResult,
  type NlRunResult,
  type NlStartupEntry,
  type NlUndoResult,
  type PlanPreview,
  type PlanStep,
  type PreviewGate,
  type PreviewStep,
  type RunRecord,
  type StepOutcome,
  type StepRecord,
  type UndoPreview,
  type UndoPreviewItem
} from '../../shared/nlcontrol'
import { FEATURE_LABELS, type GateDecision, type GateFeature } from '../../shared/acgate'
import type { UndoBatchResult } from '../../shared/restore'
import { VersionedStore, type VersionedFileSpec } from '../versioned-store'
import { t } from '../i18n'

export const NL_SPEC: VersionedFileSpec<NlFile> = {
  label: 'nlcontrol.json',
  version: NL_FILE_VERSION,
  schema: nlFileSchema,
  migrations: {},
  createDefault: createDefaultNlFile
}

/** How long a shown plan stays valid. An old preview describes a PC that may have changed. */
export const PLAN_LIFETIME_MS = 15 * 60_000
const MAX_PENDING_PLANS = 5

/** The local model, when one is chosen. Talks to this PC only. */
export interface NlAssistClient {
  models(): Promise<string[]>
  ask(model: string, system: string, user: string): Promise<string>
}

/** What the sentence's steps call. Each is the app's own function for that action. */
export interface NlActions {
  games(): NlGame[]
  startup(): Promise<NlStartupEntry[]>
  supportedHz(): number[]
  runningGameIds(): string[]
  /** The anti-cheat gate's decision for this game and these features (never throws for an unknown game: inactive). */
  gate(gameId: string, features: readonly GateFeature[]): { decision: GateDecision; name: string | null }
  /** Why the step cannot run right now (read from the same view the quick strip uses), or null. */
  availability(step: PlanStep): Promise<string | null>
  /** One line about what a boost would do, for the preview; null when unknown. */
  describe(step: PlanStep): Promise<string | null>
  /** The step that sets a saved choice back to what it is now (null: nothing to set back). Read BEFORE the step runs. */
  inverse(step: PlanStep): Promise<PlanStep | null>
  /** Run the step through the action's own code. Raises with the action's own reason. Resolves to a plain sentence. */
  perform(step: PlanStep): Promise<string>
}

export interface NlDeps {
  filePath: string
  actions: NlActions
  /** Ids of every journal entry now, in order. A step's entries are the ids that appear while it runs. */
  journalIds(): string[]
  /** Of these journal ids, the ones the History can still undo. */
  undoable(ids: readonly string[]): string[]
  /** The restore points' own undo (`RestoreService.undoMany`). */
  undoEntries(ids: string[]): Promise<UndoBatchResult>
  /** The person's own local-model helper; null when none exists on this build. */
  assist: NlAssistClient | null
  /** Masks a text before it goes to the model (user name, folders, PC name, e-mail, secrets). */
  mask(text: string): string
  now(): Date
  newId(): string
  language?: string
}

interface PendingPlan {
  id: string
  text: string
  source: 'rules' | 'ai'
  steps: PlanStep[]
  at: number
}

const msg = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export class NlControlService {
  private readonly store: VersionedStore<NlFile>
  private readonly plans = new Map<string, PendingPlan>()
  private busy = false

  constructor(private readonly d: NlDeps) {
    this.store = VersionedStore.open(d.filePath, NL_SPEC)
  }

  get loadError(): string | null {
    return this.store.loadError
  }

  resetBroken(): string {
    return this.store.resetBroken()
  }

  // ---- the context the reader needs --------------------------------------------------------------------------

  private async context(): Promise<NlContext> {
    const a = this.d.actions
    return { games: a.games(), startup: await a.startup(), supportedHz: a.supportedHz() }
  }

  // ---- sentence -> plan ----------------------------------------------------------------------------------------

  /** Read a sentence. Changes nothing: the result is a question, a message, the undo preview or a plan to confirm. */
  async interpret(sentence: string): Promise<NlResult> {
    const text = nlTextSchema.parse(sentence).trim()
    const ctx = await this.context()
    let r: NlInterpretation = interpretSentence(text, ctx, t, this.d.language ?? 'en')
    if (r.kind === 'none') r = await this.tryAssist(text, ctx, r)
    switch (r.kind) {
      case 'none':
        return { kind: 'none', message: r.message }
      case 'ask':
        return { kind: 'ask', question: r.question, options: r.options }
      case 'undo': {
        const preview = await this.undoPreview()
        return { kind: 'undo', preview, message: preview ? t('assist.nl.svc.undoWould') : t('assist.nl.svc.undoNothing') }
      }
      case 'plan':
        return { kind: 'plan', preview: await this.preview(text, r, ctx) }
    }
  }

  private async tryAssist(text: string, ctx: NlContext, rules: Extract<NlInterpretation, { kind: 'none' }>): Promise<NlInterpretation> {
    const model = this.store.get().model
    if (model === null || this.d.assist === null) return rules
    const { system, user } = buildAssistPrompt(text, ctx, this.d.mask)
    let raw: string
    try {
      raw = await this.d.assist.ask(model, system, user)
    } catch (err) {
      return { kind: 'none', message: t('assist.nl.svc.modelFailed', { message: rules.message, model, error: msg(err) }) }
    }
    try {
      return parseAssistAnswer(raw, ctx, t)
    } catch (err) {
      if (err instanceof AssistAnswerError) return { kind: 'none', message: t('assist.nl.svc.twoMessages', { first: rules.message, second: err.message }) }
      throw err
    }
  }

  private async gateFor(step: PlanStep): Promise<PreviewGate> {
    const facts = stepFacts(step, { games: this.d.actions.games(), startup: [], supportedHz: [] }, t)
    if (facts.features.length === 0) return { state: 'ok', text: '' }
    const gameIds = facts.gameId !== null ? [facts.gameId] : this.d.actions.runningGameIds()
    let warn: string | null = null
    for (const id of gameIds) {
      const { decision, name } = this.d.actions.gate(id, facts.features)
      if (!decision.active || decision.risky.length === 0) continue
      const list = decision.risky.map((f) => FEATURE_LABELS[f]).join(', ')
      if (decision.mode === 'block') {
        return { state: 'blocked', text: name !== null ? t('assist.nl.svc.blocked', { who: name, list }) : t('assist.nl.svc.blockedUnnamed', { list }) }
      }
      warn = name !== null ? t('assist.nl.svc.warn', { who: name, list }) : t('assist.nl.svc.warnUnnamed', { list })
    }
    return warn === null ? { state: 'ok', text: '' } : { state: 'warn', text: warn }
  }

  private async preview(text: string, r: Extract<NlInterpretation, { kind: 'plan' }>, ctx: NlContext): Promise<PlanPreview> {
    const steps: PreviewStep[] = []
    let i = 0
    for (const s of r.steps) {
      const facts = stepFacts(s, ctx, t)
      const gate = await this.gateFor(s)
      let unavailable = await this.d.actions.availability(s)
      if (gate.state === 'blocked') unavailable = gate.text
      const more = await this.d.actions.describe(s)
      steps.push({
        ...facts,
        effect: more ? `${facts.effect} ${more}` : facts.effect,
        index: i++,
        action: s.action,
        args: { ...s.args },
        gate,
        unavailable,
        defaultOn: unavailable === null && gate.state === 'ok'
      })
    }
    const id = this.d.newId()
    this.plans.set(id, { id, text, source: r.source, steps: r.steps, at: this.d.now().getTime() })
    while (this.plans.size > MAX_PENDING_PLANS) {
      const oldest = this.plans.keys().next().value
      if (oldest === undefined) break
      this.plans.delete(oldest)
    }
    const n = steps.length
    return {
      planId: id,
      text,
      source: r.source,
      steps,
      notes: r.notes,
      headline: t('assist.nl.svc.planned', { count: n })
    }
  }

  // ---- running ----------------------------------------------------------------------------------------------------

  /** Run the ticked steps of a shown plan, in order. A plan can be run once. */
  async run(planId: string, selected: readonly number[]): Promise<NlRunResult> {
    if (this.store.loadError) throw new Error(t('assist.nl.svc.loadErrorRun', { error: this.store.loadError }))
    if (this.busy) throw new Error(t('assist.nl.svc.busy'))
    const plan = this.plans.get(planId)
    if (!plan) throw new Error(t('assist.nl.svc.planGone'))
    if (this.d.now().getTime() - plan.at > PLAN_LIFETIME_MS) {
      this.plans.delete(planId)
      throw new Error(t('assist.nl.svc.planOld'))
    }
    const picked = [...new Set(selected)].sort((a, b) => a - b)
    for (const i of picked) if (!Number.isInteger(i) || i < 0 || i >= plan.steps.length) throw new Error(t('assist.nl.svc.notInPlan', { n: i + 1 }))
    if (picked.length === 0) throw new Error(t('assist.nl.svc.noneTicked'))
    this.plans.delete(planId)
    this.busy = true
    try {
      return await this.runSteps(plan, picked)
    } finally {
      this.busy = false
    }
  }

  private async runSteps(plan: PendingPlan, picked: number[]): Promise<NlRunResult> {
    const ctx = await this.context()
    const outcomes: StepOutcome[] = []
    const records: StepRecord[] = []
    let stopped = false
    for (let index = 0; index < plan.steps.length; index++) {
      const raw = plan.steps[index] as PlanStep
      const facts = stepFacts(raw, ctx, t)
      const title = facts.title
      const base = { index, title }
      if (!picked.includes(index)) {
        outcomes.push({ ...base, result: 'skipped', detail: t('assist.nl.svc.unticked') })
        continue
      }
      if (stopped) {
        outcomes.push({ ...base, result: 'not-run', detail: t('assist.nl.svc.earlierFailed') })
        continue
      }
      // Validate again: what runs is what the closed schema accepts, whatever was stored.
      const parsed = planStepSchema.safeParse(raw)
      if (!parsed.success) {
        outcomes.push({ ...base, result: 'refused', detail: t('assist.nl.svc.notAccepted') })
        stopped = true
        continue
      }
      const step = parsed.data
      const gate = await this.gateFor(step)
      if (gate.state === 'blocked') {
        outcomes.push({ ...base, result: 'refused', detail: gate.text })
        continue
      }
      const why = await this.d.actions.availability(step)
      if (why !== null) {
        outcomes.push({ ...base, result: 'refused', detail: why })
        continue
      }
      let inverse: PlanStep | null = null
      if (facts.undo === 'setting') {
        try {
          inverse = await this.d.actions.inverse(step)
        } catch (err) {
          outcomes.push({ ...base, result: 'failed', detail: t('assist.nl.svc.readFirst', { error: msg(err) }) })
          stopped = true
          continue
        }
      }
      const before = new Set(this.d.journalIds())
      try {
        const said = await this.d.actions.perform(step)
        const entryIds = this.d.journalIds().filter((id) => !before.has(id))
        outcomes.push({ ...base, result: 'done', detail: said })
        records.push({ action: step.action, title, result: 'done', detail: said.slice(0, 400), entryIds: entryIds.slice(0, 200), inverse, undone: false })
      } catch (err) {
        const entryIds = this.d.journalIds().filter((id) => !before.has(id))
        outcomes.push({ ...base, result: 'failed', detail: msg(err) })
        records.push({ action: step.action, title, result: 'failed', detail: msg(err).slice(0, 400), entryIds: entryIds.slice(0, 200), inverse: null, undone: false })
        stopped = true
      }
    }
    const runId = this.d.newId()
    const record: RunRecord = { id: runId, at: this.d.now().toISOString(), text: plan.text, source: plan.source, steps: records }
    if (records.length > 0) {
      this.store.update((f) => ({ ...f, runs: [...f.runs, record].slice(-NL_MAX_RUNS) }))
    }
    return { runId, outcomes, done: outcomes.filter((o) => o.result === 'done').length, problems: outcomes.filter((o) => o.result === 'failed' || o.result === 'refused').length }
  }

  // ---- undo that ---------------------------------------------------------------------------------------------------

  private lastRun(): RunRecord | null {
    const runs = this.store.get().runs
    for (let i = runs.length - 1; i >= 0; i--) {
      const r = runs[i] as RunRecord
      if (r.steps.some((s) => s.result === 'done' && !s.undone && (s.entryIds.length > 0 || s.inverse !== null))) return r
    }
    return null
  }

  /** What "undo that" would do, or null when no sentence run has anything left to take back. */
  async undoPreview(): Promise<UndoPreview | null> {
    const run = this.lastRun()
    if (!run) return null
    const items: UndoPreviewItem[] = []
    for (const s of run.steps) {
      if (s.result !== 'done' || s.undone) continue
      if (s.entryIds.length > 0) {
        const can = this.d.undoable(s.entryIds)
        items.push({
          title: s.title,
          possible: can.length > 0,
          how: can.length > 0 ? t('assist.nl.svc.howHistory') : t('assist.nl.svc.howAlready')
        })
      } else if (s.inverse !== null) {
        const f = stepFacts(s.inverse, { games: this.d.actions.games(), startup: [], supportedHz: [] }, t)
        items.push({ title: s.title, possible: true, how: `${f.title}.` })
      }
    }
    if (items.length === 0) return null
    return { runId: run.id, at: run.at, text: run.text, items, possible: items.filter((i) => i.possible).length }
  }

  /** Take back the steps of one run. History entries go through the restore points; settings go back through their own action. */
  async undo(runId: string): Promise<NlUndoResult> {
    if (this.store.loadError) throw new Error(t('assist.nl.svc.loadErrorUndo', { error: this.store.loadError }))
    if (this.busy) throw new Error(t('assist.nl.svc.busy'))
    const run = this.store.get().runs.find((r) => r.id === runId)
    if (!run) throw new Error(t('assist.nl.svc.runGone'))
    this.busy = true
    try {
      const lines: NlUndoResult['lines'] = []
      const done = new Set<number>()
      // Newest step first, like the History's own batch.
      for (let i = run.steps.length - 1; i >= 0; i--) {
        const s = run.steps[i] as StepRecord
        if (s.result !== 'done' || s.undone) continue
        if (s.entryIds.length > 0) {
          const batch = await this.d.undoEntries(s.entryIds)
          const bad = batch.outcomes.filter((o) => o.result !== 'restored' && o.result !== 'already-back')
          if (bad.length === 0) {
            done.add(i)
            lines.push({ title: s.title, result: batch.outcomes.every((o) => o.result === 'already-back') ? 'already-back' : 'restored', detail: t('assist.nl.svc.putBackHistory') })
          } else {
            const first = bad[0]
            const kind = first?.result === 'refused' ? 'refused' : first?.result === 'cannot' ? 'cannot' : 'failed'
            lines.push({ title: s.title, result: kind, detail: first?.reason ?? t('assist.nl.svc.couldNotPutBack') })
          }
        } else if (s.inverse !== null) {
          const inv = planStepSchema.parse(s.inverse)
          const gate = await this.gateFor(inv)
          if (gate.state === 'blocked') {
            lines.push({ title: s.title, result: 'refused', detail: gate.text })
            continue
          }
          try {
            const said = await this.d.actions.perform(inv)
            done.add(i)
            lines.push({ title: s.title, result: 'restored', detail: said })
          } catch (err) {
            lines.push({ title: s.title, result: 'failed', detail: msg(err) })
          }
        }
      }
      if (done.size > 0) {
        this.store.update((f) => ({
          ...f,
          runs: f.runs.map((r) => (r.id === runId ? { ...r, steps: r.steps.map((s, i) => (done.has(i) ? { ...s, undone: true } : s)) } : r))
        }))
      }
      const restored = lines.filter((l) => l.result === 'restored' || l.result === 'already-back').length
      return { runId, lines, restored, problems: lines.length - restored }
    } finally {
      this.busy = false
    }
  }

  // ---- the optional local model --------------------------------------------------------------------------------------

  async assistState(): Promise<NlAssistState> {
    const model = this.store.get().model
    if (this.d.assist === null) return { model: null, models: [], message: t('assist.nl.svc.noHelper') }
    let models: string[] = []
    let reachable = true
    try {
      models = await this.d.assist.models()
    } catch {
      reachable = false
    }
    if (!reachable) return { model, models: [], message: t('assist.nl.svc.noOllama') }
    if (model === null) {
      return { model: null, models, message: models.length === 0 ? t('assist.nl.svc.noModels') : t('assist.nl.svc.rulesOnly') }
    }
    if (!models.includes(model)) return { model, models, message: t('assist.nl.svc.modelGone', { model }) }
    return { model, models, message: t('assist.nl.svc.modelReady', { model }) }
  }

  async setModel(model: string | null): Promise<NlAssistState> {
    if (model !== null) {
      if (this.d.assist === null) throw new Error(t('assist.nl.svc.noHelperShort'))
      let models: string[]
      try {
        models = await this.d.assist.models()
      } catch (err) {
        throw new Error(t('assist.nl.svc.noOllamaChoose', { error: msg(err) }), { cause: err })
      }
      if (!models.includes(model)) throw new Error(t('assist.nl.svc.noSuchModel', { model }))

    }
    this.store.update((f) => ({ ...f, model }))
    return this.assistState()
  }
}
// nlcontrol: end
