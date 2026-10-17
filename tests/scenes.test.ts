import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SceneEngine, type SceneBackend } from '../src/main/scenes/engine'
import { createSceneBackend } from '../src/main/scenes/backend'
import { NO_RECORDER, type ChangeInput, type ChangeRecorder } from '../src/main/restore/types'
import { MAX_SCENES, MAX_STEPS, SCENES_FILE, scenesFileSchema, sceneSchema, wantedText, type SceneStep, type SceneStepKind } from '../src/shared/scenes'
import type { GateFeature } from '../src/shared/acgate'
import { VersionedFileError, parseVersioned } from '../src/main/versioned-store'
import { SCENES_SPEC } from '../src/main/scenes/engine'

let dir: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-scenes-test-'))
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

/** A PC in memory: one value per kind, worded like wantedText. */
class FakePc {
  values: Record<SceneStepKind, string> = {
    'display-refresh': '60 Hz',
    'power-plan': 'Balanced',
    gamma: 'off',
    bypass: 'stopped',
    overlay: 'hidden',
    'mic-preset': 'preset Natural'
  }
  failOn: SceneStepKind | null = null
  failUndoOn: SceneStepKind | null = null
  unavailable: SceneStepKind | null = null
  log: string[] = []
  backend: SceneBackend = {
    check: async (s) => (this.unavailable === s.kind ? 'not offered' : null),
    read: async (s) => this.values[s.kind],
    apply: async (s) => {
      if (this.failOn === s.kind) throw new Error(`${s.kind} refused`)
      const before = this.values[s.kind]
      this.values[s.kind] = wantedText(s)
      this.log.push(`apply ${s.kind}`)
      return { before }
    },
    undo: async (k, token) => {
      if (this.failUndoOn === k) throw new Error(`${k} would not go back`)
      this.values[k] = token['before'] as string
      this.log.push(`undo ${k}`)
    }
  }
}

class FakeRecorder implements ChangeRecorder {
  entries: { id: string; c: ChangeInput; status: string }[] = []
  begin(c: ChangeInput): string {
    const id = `j${this.entries.length + 1}`
    this.entries.push({ id, c, status: 'pending' })
    return id
  }
  applied(id: string): void {
    this.set(id, 'applied')
  }
  failed(id: string): void {
    this.set(id, 'failed')
  }
  discard(): void {}
  reverted(_s: string, target: string, o: { ok: boolean }): void {
    const e = [...this.entries].reverse().find((x) => x.c.target === target && ['applied', 'pending', 'restore-failed'].includes(x.status))
    if (e) e.status = o.ok ? 'restored' : 'restore-failed'
  }
  amended(): void {}
  private set(id: string, s: string): void {
    const e = this.entries.find((x) => x.id === id)
    if (e) e.status = s
  }
}

const STEPS: SceneStep[] = [
  { kind: 'display-refresh', hz: 240 },
  { kind: 'power-plan', guid: '8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c', label: 'High performance' },
  { kind: 'gamma', preset: 'light' }
]

function make(pc: FakePc, over: { recorder?: ChangeRecorder; blocked?: GateFeature[]; running?: { gameId: string; name: string }[]; onActiveChange?: () => void } = {}): SceneEngine {
  return new SceneEngine({
    filePath: path.join(dir, SCENES_FILE),
    backend: pc.backend,
    recorder: over.recorder ?? NO_RECORDER,
    now: () => new Date('2026-10-15T10:00:00Z'),
    newId: () => 'x',
    safeMode: true,
    log: () => undefined,
    onActiveChange: over.onActiveChange,
    runningGames: () => over.running ?? [],
    gameName: () => 'Valorant',
    blockedFor: (_g, features) => features.filter((f) => (over.blocked ?? []).includes(f))
  })
}

describe('scene file schema and bounds', () => {
  it('accepts a normal scene and rejects a bad step, a repeated kind and a bad GUID', () => {
    expect(sceneSchema.safeParse({ id: 'comp', name: 'Competitive', steps: STEPS }).success).toBe(true)
    expect(sceneSchema.safeParse({ id: 'a', name: 'A', steps: [{ kind: 'display-refresh', hz: 5 }] }).success).toBe(false)
    expect(sceneSchema.safeParse({ id: 'a', name: 'A', steps: [{ kind: 'overlay', visible: true }, { kind: 'overlay', visible: false }] }).success).toBe(false)
    expect(sceneSchema.safeParse({ id: 'a', name: 'A', steps: [{ kind: 'power-plan', guid: 'nope' }] }).success).toBe(false)
    expect(sceneSchema.safeParse({ id: 'a', name: 'A', steps: [{ kind: 'run-anything', cmd: 'del' }] }).success).toBe(false)
  })

  it('refuses more than 40 steps and more than 30 scenes', () => {
    const many = Array.from({ length: MAX_STEPS + 1 }, () => ({ kind: 'overlay', visible: true }))
    const r = sceneSchema.safeParse({ id: 'a', name: 'A', steps: many })
    expect(r.success).toBe(false)
    const scenes = Array.from({ length: MAX_SCENES + 1 }, (_v, i) => ({ id: `s${i}`, name: `S${i}`, steps: [] }))
    expect(scenesFileSchema.safeParse({ version: 1, scenes, bindings: {}, active: null }).success).toBe(false)
    expect(scenesFileSchema.safeParse({ version: 1, scenes: scenes.slice(0, MAX_SCENES), bindings: {}, active: null }).success).toBe(true)
  })

  it('refuses a binding to a scene that does not exist and duplicate names', () => {
    expect(scenesFileSchema.safeParse({ version: 1, scenes: [], bindings: { g: { sceneId: 'x', auto: false } }, active: null }).success).toBe(false)
    const two = [{ id: 'a', name: 'Same', steps: [] }, { id: 'b', name: 'same', steps: [] }]
    expect(scenesFileSchema.safeParse({ version: 1, scenes: two, bindings: {}, active: null }).success).toBe(false)
  })

  it('refuses a file from a newer version and one without a version (migration table)', () => {
    expect(() => parseVersioned(SCENES_SPEC, { version: 2, scenes: [], bindings: {}, active: null })).toThrow(VersionedFileError)
    expect(() => parseVersioned(SCENES_SPEC, { scenes: [] })).toThrow(VersionedFileError)
    expect(parseVersioned(SCENES_SPEC, { version: 1, scenes: [], bindings: {}, active: null }).migratedFrom).toBeNull()
  })

  it('keeps a damaged file aside instead of overwriting it', () => {
    fs.writeFileSync(path.join(dir, SCENES_FILE), '{"version":1,"scenes":"no"}')
    const e = make(new FakePc())
    expect(e.loadError).not.toBeNull()
    expect(() => e.save(null, { name: 'A', steps: [] })).toThrow(/start fresh/)
    expect(fs.readFileSync(path.join(dir, SCENES_FILE), 'utf8')).toContain('"scenes":"no"')
  })
})

describe('engine: save, apply and leave', () => {
  it('saves a scene, previews current -> new, applies, and leaves exactly', async () => {
    const pc = new FakePc()
    const rec = new FakeRecorder()
    const e = make(pc, { recorder: rec })
    const id = e.save(null, { name: 'Competitive', steps: STEPS }).scenes[0]?.id as string
    const pv = await e.preview(id)
    expect(pv.rows.map((r) => [r.label, r.current, r.wanted, r.verdict])).toEqual([
      ['Refresh rate', '60 Hz', '240 Hz', 'will-change'],
      ['Power plan', 'Balanced', 'High performance', 'will-change'],
      ['Screen colours', 'off', 'light', 'will-change']
    ])
    expect(pc.log).toEqual([]) // a preview changes nothing
    const r = await e.apply(id)
    expect(r.ok).toBe(true)
    expect(pc.values['display-refresh']).toBe('240 Hz')
    expect(rec.entries.map((x) => x.status)).toEqual(['applied', 'applied', 'applied'])
    expect(e.state().active?.steps).toHaveLength(3)
    const left = await e.leave()
    expect(left.ok).toBe(true)
    expect(pc.values).toMatchObject({ 'display-refresh': '60 Hz', 'power-plan': 'Balanced', gamma: 'off' })
    expect(pc.log.slice(-3)).toEqual(['undo gamma', 'undo power-plan', 'undo display-refresh']) // newest first
    expect(rec.entries.map((x) => x.status)).toEqual(['restored', 'restored', 'restored'])
    expect(e.state().active).toBeNull()
  })

  it('tells the app when the scene that is on changes (the Vex bridge profile follows it)', async () => {
    const pc = new FakePc()
    let calls = 0
    const e = make(pc, { onActiveChange: () => { calls++ } })
    const id = e.save(null, { name: 'Competitive', steps: STEPS }).scenes[0]?.id as string
    expect(calls).toBe(0)
    await e.apply(id)
    expect(calls).toBeGreaterThan(0)
    expect(e.state().active?.sceneName).toBe('Competitive')
    const afterApply = calls
    await e.leave()
    expect(calls).toBeGreaterThan(afterApply)
    expect(e.state().active).toBeNull()
  })

  it('a step already as wanted is listed and left alone', async () => {
    const pc = new FakePc()
    pc.values.gamma = 'light'
    const e = make(pc)
    const id = e.save(null, { name: 'A', steps: STEPS }).scenes[0]?.id as string
    const r = await e.apply(id)
    expect(r.outcomes.find((o) => o.kind === 'gamma')).toMatchObject({ result: 'skipped' })
    expect(pc.log).not.toContain('apply gamma')
  })

  it('keeps the active record on disk so Leave works after a restart', async () => {
    const pc = new FakePc()
    const e = make(pc)
    const id = e.save(null, { name: 'A', steps: STEPS }).scenes[0]?.id as string
    await e.apply(id)
    const again = make(pc)
    expect(again.state().active?.sceneName).toBe('A')
    expect((await again.leave()).ok).toBe(true)
    expect(pc.values['display-refresh']).toBe('60 Hz')
  })

  it('refuses a second scene while one is on', async () => {
    const e = make(new FakePc())
    const a = e.save(null, { name: 'A', steps: STEPS }).scenes[0]?.id as string
    const b = e.save(null, { name: 'B', steps: [{ kind: 'overlay', visible: true }] }).scenes[1]?.id as string
    await e.apply(a)
    await expect(e.apply(b)).rejects.toThrow(/Leave it before/)
    expect(() => e.remove(a)).toThrow(/Leave it/)
  })

  it('partial failure: puts back what was applied and names the step that failed', async () => {
    const pc = new FakePc()
    pc.failOn = 'gamma'
    const rec = new FakeRecorder()
    const e = make(pc, { recorder: rec })
    const id = e.save(null, { name: 'A', steps: STEPS }).scenes[0]?.id as string
    const r = await e.apply(id)
    expect(r.ok).toBe(false)
    expect(r.failedStep).toMatchObject({ kind: 'gamma', label: 'Screen colours', error: 'gamma refused' })
    expect(r.outcomes.map((o) => [o.kind, o.result])).toEqual([
      ['display-refresh', 'rolled-back'],
      ['power-plan', 'rolled-back'],
      ['gamma', 'failed']
    ])
    expect(pc.values).toMatchObject({ 'display-refresh': '60 Hz', 'power-plan': 'Balanced' })
    expect(e.state().active).toBeNull()
    expect(rec.entries.map((x) => x.status)).toEqual(['restored', 'restored', 'failed'])
  })

  it('a step that cannot be rolled back stays listed so Leave can retry', async () => {
    const pc = new FakePc()
    pc.failOn = 'gamma'
    pc.failUndoOn = 'display-refresh'
    const e = make(pc)
    const id = e.save(null, { name: 'A', steps: STEPS }).scenes[0]?.id as string
    const r = await e.apply(id)
    expect(r.stuck).toEqual(['Refresh rate'])
    expect(e.state().active?.steps.map((s) => s.kind)).toEqual(['display-refresh'])
    pc.failUndoOn = null
    expect((await e.leave()).ok).toBe(true)
    expect(pc.values['display-refresh']).toBe('60 Hz')
  })

  it('an unavailable step is shown and skipped, not hidden', async () => {
    const pc = new FakePc()
    pc.unavailable = 'power-plan'
    const e = make(pc)
    const id = e.save(null, { name: 'A', steps: STEPS }).scenes[0]?.id as string
    const pv = await e.preview(id)
    expect(pv.rows[1]).toMatchObject({ verdict: 'unavailable', reason: 'not offered' })
    const r = await e.apply(id)
    expect(r.outcomes.find((o) => o.kind === 'power-plan')).toMatchObject({ result: 'skipped', reason: 'not offered' })
  })
})

describe('anti-cheat gate', () => {
  it('blocks the steps the game documents as risky and applies the rest', async () => {
    const pc = new FakePc()
    const e = make(pc, { blocked: ['refresh-rate', 'gamma'], running: [{ gameId: 'vct', name: 'Valorant' }] })
    const id = e.save(null, { name: 'A', steps: STEPS }).scenes[0]?.id as string
    const pv = await e.preview(id)
    expect(pv.protectedBy).toEqual(['Valorant'])
    expect(pv.rows.map((r) => r.verdict)).toEqual(['blocked', 'will-change', 'blocked'])
    await e.apply(id)
    expect(pc.log).toEqual(['apply power-plan'])
    expect(pc.values['display-refresh']).toBe('60 Hz')
    expect(pc.values.gamma).toBe('off')
  })

  it('also blocks for the game the scene is applied for, even if it is not running yet', async () => {
    const pc = new FakePc()
    const e = make(pc, { blocked: ['gamma'] })
    const id = e.save(null, { name: 'A', steps: STEPS }).scenes[0]?.id as string
    const r = await e.apply(id, { forGameId: 'vct' })
    expect(r.outcomes.find((o) => o.kind === 'gamma')).toMatchObject({ result: 'skipped' })
    expect(pc.values.gamma).toBe('off')
  })
})

describe('bindings and the real backend adapters', () => {
  it('binds a scene to a game, and deleting the scene drops the binding', () => {
    const e = make(new FakePc())
    const id = e.save(null, { name: 'A', steps: STEPS }).scenes[0]?.id as string
    e.bind('game-1', { sceneId: id, auto: false })
    expect(e.bindingFor('game-1')?.auto).toBe(false)
    expect(() => e.bind('game-1', { sceneId: 'ghost', auto: true })).toThrow(/does not exist/)
    e.remove(id)
    expect(e.bindingFor('game-1')).toBeNull()
  })

  it('the display adapter reads, switches and restores through the display service calls', async () => {
    const calls: string[] = []
    let hz = 60
    const b = createSceneBackend({
      safeMode: false,
      display: {
        current: () => ({ refreshHz: hz }),
        supportedHz: () => [60, 144],
        held: () => null,
        switchForScene: (_w, h) => {
          hz = h
          calls.push(`switch ${h}`)
          return null
        },
        restoreNow: () => {
          hz = 60
          calls.push('restore')
        }
      },
      power: { list: async () => [], setActive: async () => undefined },
      gamma: { active: () => 'off', apply: () => undefined },
      bypass: { status: () => ({ state: 'stopped', profileId: null, pid: null, startedAt: null, externalPids: [], autoStartedFor: null, message: null }), hasProfile: () => true, start: async () => undefined, stop: async () => undefined },
      overlay: { visible: () => false, set: () => undefined },
      mic: { settings: () => ({}) as never, engineFound: () => true, setPreset: async () => undefined, restoreSettings: async () => undefined }
    })
    const step: SceneStep = { kind: 'display-refresh', hz: 144 }
    expect(await b.check({ kind: 'display-refresh', hz: 240 })).toMatch(/does not offer 240/)
    expect(await b.read(step)).toBe('60 Hz')
    const token = await b.apply(step, { sceneId: 's', sceneName: 'S' })
    expect(await b.read(step)).toBe('144 Hz')
    await b.undo('display-refresh', token)
    expect(calls).toEqual(['switch 144', 'restore'])
  })
})
