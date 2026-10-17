/**
 * The scene engine: keeps scenes.json, shows what a scene would change, applies it step by step
 * through `SceneBackend` (which calls the features that already own each setting), and leaves it
 * again so every changed setting is put back exactly.
 *
 * Rules it keeps:
 *  - Every step is written to the restore points BEFORE the setting is touched; a journal that
 *    cannot be written stops that step.
 *  - A step that is already as wanted, unavailable, or blocked by a game's anti-cheat is left
 *    alone and said so. It is never a hidden skip.
 *  - A step that fails stops the scene: what was applied before it is put back, newest first, and
 *    the result names the step that failed. A step that cannot be put back stays listed as on, so
 *    "Leave" can try it again.
 *  - What is on is written to scenes.json after every step, so "Leave" works after a restart.
 */
// scenes: begin
import {
  createDefaultScenesFile,
  MAX_BINDINGS,
  MAX_SCENES,
  SCENE_KIND_GATE,
  SCENE_KIND_LABELS,
  SCENES_FILE_VERSION,
  scenesFileSchema,
  sceneInputSchema,
  stepSentence,
  wantedText,
  type ActiveScene,
  type ActiveStep,
  type PreviewRow,
  type Scene,
  type SceneApplyResult,
  type SceneBinding,
  type SceneInput,
  type SceneLeaveResult,
  type ScenePreview,
  type ScenesFile,
  type ScenesState,
  type SceneStep,
  type SceneStepKind,
  type StepOutcome
} from '../../shared/scenes'
import type { GateFeature } from '../../shared/acgate'
import type { JournalEntry } from '../../shared/restore'
import type { ChangeRecorder } from '../restore/types'
import { VersionedStore, type VersionedFileSpec } from '../versioned-store'

/** Upgrade steps from older scenes.json versions. Empty while version 1 is the only one. */
export const SCENES_MIGRATIONS: Record<number, (raw: unknown) => unknown> = {}

export const SCENES_SPEC: VersionedFileSpec<ScenesFile> = {
  label: 'scenes.json',
  version: SCENES_FILE_VERSION,
  schema: scenesFileSchema,
  migrations: SCENES_MIGRATIONS,
  createDefault: createDefaultScenesFile
}

/** What the engine needs from the rest of the app for each kind of step. Tests pass a fake. */
export interface SceneBackend {
  /** Why this step cannot be done right now (no helper, a rate the display does not offer), or null. */
  check(step: SceneStep): Promise<string | null>
  /** The value now, in the words `wantedText` uses. Raises when it cannot be read. */
  read(step: SceneStep): Promise<string>
  /** Make the change. Returns the facts needed to put exactly this step back. Raises when it fails. */
  apply(step: SceneStep, who: { sceneId: string; sceneName: string }): Promise<Record<string, unknown>>
  /** Put one step back from the facts `apply` returned. Raises when it cannot. */
  undo(kind: SceneStepKind, token: Record<string, unknown>): Promise<void>
}

export interface RunningGameRef {
  gameId: string
  name: string
}

export interface SceneEngineDeps {
  filePath: string
  backend: SceneBackend
  recorder: ChangeRecorder
  now: () => Date
  newId: () => string
  safeMode: boolean
  log: (line: string) => void
  /** Told after the scene that is on changed (applied, left or half-left). Optional. */
  onActiveChange?: () => void
  /** Games running now (their anti-cheat can block a step). */
  runningGames: () => RunningGameRef[]
  /** The name of a game by id, or null when it is not in the library. */
  gameName: (gameId: string) => string | null
  /** Which of these features the game's anti-cheat documents as risky and the gate would block. Empty for an unprotected game. */
  blockedFor: (gameId: string, features: readonly GateFeature[]) => GateFeature[]
}

const msg = (err: unknown): string => (err instanceof Error ? err.message : String(err))
const targetOf = (kind: SceneStepKind): string => `scene step ${kind}`

export class SceneEngine {
  private readonly store: VersionedStore<ScenesFile>
  private busy = false

  constructor(private readonly d: SceneEngineDeps) {
    this.store = VersionedStore.open(d.filePath, SCENES_SPEC)
  }

  // ---- reading ------------------------------------------------------------------------------------------

  state(): ScenesState {
    const f = this.store.get()
    return { scenes: f.scenes, bindings: f.bindings, active: f.active, loadError: this.store.loadError, safeMode: this.d.safeMode }
  }

  get loadError(): string | null {
    return this.store.loadError
  }

  private scene(id: string): Scene {
    const s = this.store.get().scenes.find((x) => x.id === id)
    if (!s) throw new Error('That scene does not exist any more.')
    return s
  }

  // ---- editing ------------------------------------------------------------------------------------------

  /** Create a scene (id null) or replace one. Raises with the reason for a bad name, step or bound. */
  save(id: string | null, input: SceneInput): ScenesState {
    const parsed = sceneInputSchema.safeParse(input)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      throw new Error(`This scene cannot be saved: ${issue ? `${issue.path.join('.') || 'scene'}: ${issue.message}` : 'it is not valid.'}`)
    }
    const f = this.store.get()
    if (id === null && f.scenes.length >= MAX_SCENES) throw new Error(`There are already ${MAX_SCENES} scenes, the most there can be. Delete one first.`)
    if (id !== null && f.active?.sceneId === id) throw new Error(`"${f.active.sceneName}" is on. Leave it before changing it.`)
    const name = parsed.data.name
    if (f.scenes.some((s) => s.id !== id && s.name.toLowerCase() === name.toLowerCase())) throw new Error(`There is already a scene called "${name}".`)
    const newId = id ?? this.freshId(name)
    if (id !== null && !f.scenes.some((s) => s.id === id)) throw new Error('That scene does not exist any more.')
    this.store.update((file) => {
      const scene: Scene = { id: newId, name, steps: parsed.data.steps }
      const scenes = id === null ? [...file.scenes, scene] : file.scenes.map((s) => (s.id === id ? scene : s))
      return { ...file, scenes }
    })
    return this.state()
  }

  private freshId(name: string): string {
    const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'scene'
    const taken = new Set(this.store.get().scenes.map((s) => s.id))
    let id = base
    for (let n = 2; taken.has(id); n++) id = `${base}-${n}`
    return id
  }

  remove(id: string): ScenesState {
    this.scene(id)
    const f = this.store.get()
    if (f.active?.sceneId === id) throw new Error(`"${f.active.sceneName}" is on. Leave it before deleting it.`)
    this.store.update((file) => ({
      ...file,
      scenes: file.scenes.filter((s) => s.id !== id),
      bindings: Object.fromEntries(Object.entries(file.bindings).filter(([, b]) => b.sceneId !== id))
    }))
    return this.state()
  }

  /** Bind a scene to a game (or clear it with null). `auto` = apply it when the game starts without asking. */
  bind(gameId: string, binding: SceneBinding | null): ScenesState {
    if (binding !== null) {
      this.scene(binding.sceneId)
      const f = this.store.get()
      if (f.bindings[gameId] === undefined && Object.keys(f.bindings).length >= MAX_BINDINGS) throw new Error(`At most ${MAX_BINDINGS} games can have a scene.`)
    }
    this.store.update((file) => {
      const rest = Object.fromEntries(Object.entries(file.bindings).filter(([g]) => g !== gameId))
      return { ...file, bindings: binding === null ? rest : { ...rest, [gameId]: binding } }
    })
    return this.state()
  }

  resetBroken(): ScenesState {
    this.store.resetBroken()
    return this.state()
  }

  // ---- preview -----------------------------------------------------------------------------------------------

  async preview(sceneId: string, forGameId: string | null = null): Promise<ScenePreview> {
    const scene = this.scene(sceneId)
    const active = this.store.get().active
    const games = this.gatedGames(forGameId)
    const protectedBy = new Set<string>()
    const rows: PreviewRow[] = []
    for (const [index, step] of scene.steps.entries()) {
      const label = SCENE_KIND_LABELS[step.kind]
      const wanted = wantedText(step)
      const base = { index, step, kind: step.kind, label, sentence: stepSentence(step), wanted }
      const feature = SCENE_KIND_GATE[step.kind]
      if (feature) {
        const hit = games.find((g) => this.d.blockedFor(g.gameId, [feature]).includes(feature))
        if (hit) {
          protectedBy.add(hit.name)
          rows.push({ ...base, current: await this.tryRead(step), verdict: 'blocked', reason: `${hit.name}'s anti-cheat documents this as risky, so the scene leaves it alone.` })
          continue
        }
      }
      let current: string | null = null
      let readProblem: string | null = null
      try {
        current = await this.d.backend.read(step)
      } catch (err) {
        readProblem = msg(err)
      }
      if (current !== null && current === wanted) {
        rows.push({ ...base, current, verdict: 'already', reason: 'Already as the scene wants it.' })
        continue
      }
      let unavailable: string | null = readProblem === null ? null : `The current value could not be read (${readProblem}).`
      if (unavailable === null) {
        try {
          unavailable = await this.d.backend.check(step)
        } catch (err) {
          unavailable = msg(err)
        }
      }
      rows.push(unavailable === null ? { ...base, current, verdict: 'will-change', reason: null } : { ...base, current, verdict: 'unavailable', reason: unavailable })
    }
    return {
      sceneId,
      sceneName: scene.name,
      rows,
      willChange: rows.filter((r) => r.verdict === 'will-change').length,
      protectedBy: [...protectedBy],
      activeElsewhere: active ? active.sceneName : null
    }
  }

  private async tryRead(step: SceneStep): Promise<string | null> {
    try {
      return await this.d.backend.read(step)
    } catch {
      return null
    }
  }

  /** The games whose anti-cheat the scene is checked against: everything running, plus the game it is applied for. */
  private gatedGames(forGameId: string | null): RunningGameRef[] {
    const out = [...this.d.runningGames()]
    if (forGameId !== null && !out.some((g) => g.gameId === forGameId)) {
      out.push({ gameId: forGameId, name: this.d.gameName(forGameId) ?? 'the game' })
    }
    return out
  }

  // ---- apply -----------------------------------------------------------------------------------------------------

  /**
   * Apply a scene. Raises (with the reason) when another scene is on, the file or the journal is
   * unusable, or another change is still running. A failed step is NOT a raise: the result says
   * which step failed and what was put back.
   */
  async apply(sceneId: string, opts: { forGameId?: string | null } = {}): Promise<SceneApplyResult> {
    if (this.busy) throw new Error('Another scene change is still running.')
    this.busy = true
    try {
      return await this.applyOnce(sceneId, opts.forGameId ?? null)
    } finally {
      this.busy = false
    }
  }

  private async applyOnce(sceneId: string, forGameId: string | null): Promise<SceneApplyResult> {
    if (this.store.loadError) throw new Error(`${this.store.loadError}. Use "Keep a copy and start fresh" first.`)
    const f = this.store.get()
    if (f.active) throw new Error(`"${f.active.sceneName}" is on. Leave it before applying another scene.`)
    const scene = this.scene(sceneId)
    const pv = await this.preview(sceneId, forGameId)
    const outcomes: StepOutcome[] = []
    const todo: PreviewRow[] = []
    for (const r of pv.rows) {
      if (r.verdict === 'will-change') todo.push(r)
      else outcomes.push({ index: r.index, kind: r.kind, label: r.label, result: 'skipped', reason: r.reason })
    }
    if (todo.length === 0) return { ok: true, sceneName: scene.name, outcomes, failedStep: null, stuck: [] }

    const startedAt = this.d.now().toISOString()
    this.setActive({ sceneId, sceneName: scene.name, startedAt, forGameId, steps: [] })
    const applied: ActiveStep[] = []
    for (const r of todo) {
      const target = targetOf(r.kind)
      let jid = ''
      try {
        jid = this.d.recorder.begin({
          source: 'scene',
          what: `${r.sentence} (scene "${scene.name}")`,
          target,
          before: r.current ?? 'unknown',
          after: r.wanted,
          reversible: 'yes',
          ref: { sceneId, kind: r.kind, step: r.step }
        })
        const token = await this.d.backend.apply(r.step, { sceneId, sceneName: scene.name })
        this.d.recorder.applied(jid)
        const entry: ActiveStep = { kind: r.kind, before: r.current ?? 'unknown', after: r.wanted, token, journalId: jid }
        applied.push(entry)
        this.setActive({ sceneId, sceneName: scene.name, startedAt, forGameId, steps: [...applied] })
        outcomes.push({ index: r.index, kind: r.kind, label: r.label, result: 'applied', reason: null })
        this.d.log(`scenes: ${scene.name}: ${r.sentence}`)
      } catch (err) {
        if (jid !== '') this.d.recorder.failed(jid, msg(err))
        outcomes.push({ index: r.index, kind: r.kind, label: r.label, result: 'failed', reason: msg(err) })
        const stuck = await this.rollBack(applied, outcomes)
        this.setActive(stuck.length > 0 ? { sceneId, sceneName: scene.name, startedAt, forGameId, steps: applied.filter((a) => stuck.includes(a.kind)) } : null)
        this.d.log(`scenes: ${scene.name}: step "${r.label}" failed (${msg(err)}); ${applied.length - stuck.length} step(s) put back`)
        return {
          ok: false,
          sceneName: scene.name,
          outcomes: outcomes.sort((a, b) => a.index - b.index),
          failedStep: { index: r.index, kind: r.kind, label: r.label, error: msg(err) },
          stuck: stuck.map((k) => SCENE_KIND_LABELS[k])
        }
      }
    }
    return { ok: true, sceneName: scene.name, outcomes: outcomes.sort((a, b) => a.index - b.index), failedStep: null, stuck: [] }
  }

  /** Put applied steps back, newest first. Returns the kinds that could not be put back. */
  private async rollBack(applied: readonly ActiveStep[], outcomes: StepOutcome[]): Promise<SceneStepKind[]> {
    const stuck: SceneStepKind[] = []
    for (const a of [...applied].reverse()) {
      const i = outcomes.findIndex((o) => o.kind === a.kind)
      try {
        await this.d.backend.undo(a.kind, a.token)
        this.d.recorder.reverted('scene', targetOf(a.kind), { ok: true, note: 'Put back because a later step of the scene failed.' })
        if (i >= 0) outcomes[i] = { ...(outcomes[i] as StepOutcome), result: 'rolled-back', reason: null }
      } catch (err) {
        this.d.recorder.reverted('scene', targetOf(a.kind), { ok: false, error: msg(err) })
        stuck.push(a.kind)
        if (i >= 0) outcomes[i] = { ...(outcomes[i] as StepOutcome), result: 'rollback-failed', reason: msg(err) }
      }
    }
    return stuck
  }

  // ---- leave ------------------------------------------------------------------------------------------------------

  /** Put back every step the scene changed, newest first. A step that cannot be put back stays listed as on. */
  async leave(): Promise<SceneLeaveResult> {
    if (this.busy) throw new Error('Another scene change is still running.')
    this.busy = true
    try {
      return await this.leaveOnce()
    } finally {
      this.busy = false
    }
  }

  private async leaveOnce(): Promise<SceneLeaveResult> {
    const active = this.store.get().active
    if (!active) throw new Error('No scene is on.')
    const outcomes: StepOutcome[] = []
    const left: ActiveStep[] = []
    for (const [i, a] of [...active.steps].reverse().entries()) {
      const label = SCENE_KIND_LABELS[a.kind]
      try {
        await this.d.backend.undo(a.kind, a.token)
        this.d.recorder.reverted('scene', targetOf(a.kind), { ok: true })
        outcomes.push({ index: i, kind: a.kind, label, result: 'rolled-back', reason: null })
      } catch (err) {
        this.d.recorder.reverted('scene', targetOf(a.kind), { ok: false, error: msg(err) })
        outcomes.push({ index: i, kind: a.kind, label, result: 'rollback-failed', reason: msg(err) })
        left.unshift(a)
      }
    }
    this.setActive(left.length > 0 ? { ...active, steps: left } : null)
    this.d.log(`scenes: left "${active.sceneName}"${left.length > 0 ? ` (${left.length} step(s) could not be put back)` : ''}`)
    return { ok: left.length === 0, sceneName: active.sceneName, outcomes, stuck: left.map((s) => SCENE_KIND_LABELS[s.kind]) }
  }

  private setActive(active: ActiveScene | null): void {
    this.store.update((f) => ({ ...f, active }))
    this.d.onActiveChange?.()
  }

  // ---- hooks the game start / exit use ------------------------------------------------------------------------

  /** The scene bound to a game, or null. */
  bindingFor(gameId: string): { scene: Scene; auto: boolean } | null {
    const f = this.store.get()
    const b = f.bindings[gameId]
    if (!b) return null
    const scene = f.scenes.find((s) => s.id === b.sceneId)
    return scene ? { scene, auto: b.auto } : null
  }

  /** The scene that was applied for this game, if it is on. */
  activeFor(gameId: string): ActiveScene | null {
    const a = this.store.get().active
    return a && a.forGameId === gameId ? a : null
  }

  /** Start-up: a scene left on by a crash is left now. Returns a line to log, or null. */
  async recoverOnStartup(): Promise<string | null> {
    const a = this.store.get().active
    if (!a || this.store.loadError) return null
    const r = await this.leave()
    return r.ok ? `left "${a.sceneName}", which was still on from the last run` : `"${a.sceneName}" was still on from the last run and ${r.stuck.join(', ')} could not be put back`
  }

  // ---- restore points (the History tab's Undo and the start-up settle) ---------------------------------------------

  /** The step an entry of the journal belongs to while it is still on. */
  private stepOf(entry: JournalEntry): ActiveStep | null {
    return this.store.get().active?.steps.find((s) => s.journalId === entry.id) ?? null
  }

  hasRecord(entry: JournalEntry): boolean {
    return this.stepOf(entry) !== null
  }

  /** The value now for one journal line, read through the same backend a preview uses. */
  async currentFor(entry: JournalEntry): Promise<string | null> {
    const step = entry.ref?.['step']
    const parsed = sceneInputSchema.shape.steps.safeParse([step])
    if (!parsed.success || parsed.data[0] === undefined) return null
    return this.d.backend.read(parsed.data[0])
  }

  /** Put back ONE step from the History tab. The scene stays on for its other steps. */
  async undoEntry(entry: JournalEntry): Promise<void> {
    const a = this.stepOf(entry)
    if (!a) throw new Error('This scene step is not on any more, so there is nothing to put back.')
    await this.d.backend.undo(a.kind, a.token)
    const active = this.store.get().active as ActiveScene
    const rest = active.steps.filter((s) => s.journalId !== entry.id)
    this.setActive(rest.length > 0 ? { ...active, steps: rest } : null)
  }
}
// scenes: end
