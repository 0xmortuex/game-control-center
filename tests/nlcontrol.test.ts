// nlcontrol: plain sentences -> a plan to confirm -> run through the real journal/restore -> undo.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { GateDecision } from '../src/shared/acgate'
import {
  interpretSentence,
  parseAssistAnswer,
  planStepSchema,
  AssistAnswerError,
  type NlContext
} from '../src/shared/nlcontrol'
import { createFakePc } from '../src/main/nlcontrol/fake'
import { NlControlService, type NlActions } from '../src/main/nlcontrol/service'
import { ChangeJournal } from '../src/main/restore/journal'
import { RestoreService } from '../src/main/restore/service'
import { isUndoable } from '../src/shared/restore'
import { i18nFor } from '../src/shared/i18n'

const en = i18nFor('en')

const ctx: NlContext = {
  games: [
    { id: 'valorant', name: 'Valorant', exe: 'VALORANT-Win64-Shipping.exe' },
    { id: 'apex', name: 'Apex Legends', exe: 'r5apex.exe' },
    { id: 'cs2', name: 'Counter-Strike 2', exe: 'cs2.exe' }
  ],
  startup: [
    { id: 'hkcu-run:Chat', name: 'Chat', enabled: true, canChange: true, isSelf: false, impact: 'high' },
    { id: 'hkcu-run:Notes', name: 'Notes', enabled: true, canChange: true, isSelf: false, impact: 'low' }
  ],
  supportedHz: [60, 144, 165]
}

const one = ctx.games.slice(0, 1)

describe('sentence reader (rules)', () => {
  const plans: [string, ReturnType<typeof stepsOf>][] = [
    ['get my PC ready for Valorant', ['boost.apply:valorant']],
    ['Make Apex run faster', ['boost.apply:apex']],
    ['prepare everything for counter-strike 2', ['boost.apply:cs2']],
    ['turn off startup apps that waste memory', ['startup.disable:hkcu-run:Chat']],
    ['disable Notes at startup', ['startup.disable:hkcu-run:Notes']],
    ['set my display to 144 Hz for Apex', ['display.set:apex:144']],
    ['use 165hz for valorant', ['display.set:valorant:165']],
    ['gamma off', ['gamma.set:off']],
    ['make dark scenes much brighter', ['gamma.set:strong']],
    ['hide the overlay', ['overlay.set:false']],
    ['show the crosshair', ['crosshair.set:true']],
    ['stop the boost', ['boost.restore']],
    ['check my pc', ['doctor.check']],
    ['gamma light and show the overlay', ['gamma.set:light', 'overlay.set:true']]
  ]
  it.each(plans)('"%s"', (text, expected) => {
    const r = interpretSentence(text, ctx, en.t)
    expect(r.kind).toBe('plan')
    if (r.kind === 'plan') expect(stepsOf(r.steps)).toEqual(expected)
  })

  it('reads undo phrasings', () => {
    for (const t of ['undo that', 'Undo', 'put it back', 'revert everything']) expect(interpretSentence(t, ctx, en.t).kind).toBe('undo')
  })

  it('asks instead of guessing', () => {
    const asks = [
      'get my PC ready', // which game
      'set my display to 144 Hz', // which game
      'set my display to 240 Hz for Apex', // not offered
      'gamma', // which level
      'turn the overlay', // on or off
      'turn off startup apps', // which ones
      'prepare apex and valorant' // two games in one clause
    ]
    for (const t of asks) {
      const r = interpretSentence(t, ctx, en.t)
      expect(r.kind, t).toBe('ask')
      if (r.kind === 'ask') {
        expect(r.question.length).toBeGreaterThan(5)
        // every offered option is a sentence the reader understands
        for (const o of r.options) expect(interpretSentence(o.text, ctx, en.t).kind, `${t} -> ${o.text}`).toBe('plan')
      }
    }
  })

  it('uses the only game when there is one, and says nothing for nonsense', () => {
    const r = interpretSentence('get my PC ready', { ...ctx, games: one }, en.t)
    expect(r.kind).toBe('plan')
    expect(interpretSentence('banana', ctx, en.t).kind).toBe('none')
    expect(interpretSentence('   ', ctx, en.t).kind).toBe('none')
  })

  it('never reads a command or path as an action', () => {
    const r = interpretSentence('run powershell -c "del C:\\Windows" for valorant', ctx, en.t)
    if (r.kind === 'plan') for (const s of r.steps) expect(planStepSchema.safeParse(s).success).toBe(true)
  })
})

describe('closed schema', () => {
  it('rejects an injected action, extra field or foreign id', () => {
    expect(planStepSchema.safeParse({ action: 'shell.run', args: { cmd: 'del *' } }).success).toBe(false)
    expect(planStepSchema.safeParse({ action: 'gamma.set', args: { mode: 'off', cmd: 'x' } }).success).toBe(false)
    expect(planStepSchema.safeParse({ action: 'gamma.set', args: { mode: 'off' }, run: 'x' }).success).toBe(false)
    expect(planStepSchema.safeParse({ action: 'boost.apply', args: { gameId: '..\\x' } }).success).toBe(false)
    const bad = JSON.stringify({ steps: [{ action: 'shell.run', args: { cmd: 'format c:' } }], question: null })
    expect(() => parseAssistAnswer(bad, ctx, en.t)).toThrow(AssistAnswerError)
    const unknownGame = JSON.stringify({ steps: [{ action: 'boost.apply', args: { gameId: 'nope' } }] })
    expect(() => parseAssistAnswer(unknownGame, ctx, en.t)).toThrow(/not on the Games page/)
    const badHz = JSON.stringify({ steps: [{ action: 'display.set', args: { gameId: 'apex', hz: 999 } }] })
    expect(() => parseAssistAnswer(badHz, ctx, en.t)).toThrow(/does not offer/)
    const good = JSON.stringify({ steps: [{ action: 'gamma.set', args: { mode: 'light' } }], question: null })
    const r = parseAssistAnswer(`Sure! ${good}`, ctx, en.t)
    expect(r.kind === 'plan' && r.source === 'ai').toBe(true)
  })
})

function stepsOf(steps: { action: string; args: Record<string, unknown> }[]): string[] {
  return steps.map((s) => {
    const a = s.args
    if (s.action === 'boost.apply' || s.action === 'boost2.apply') return `${s.action}:${String(a['gameId'])}`
    if (s.action === 'display.set') return `display.set:${String(a['gameId'])}:${String(a['hz'])}`
    if (s.action === 'startup.disable') return `startup.disable:${String(a['entryId'])}`
    if (s.action === 'gamma.set') return `gamma.set:${String(a['mode'])}`
    if (s.action === 'overlay.set' || s.action === 'crosshair.set') return `${s.action}:${String(a['visible'])}`
    return s.action
  })
}

// ---- service over the fake PC + the real journal and restore service ----------------------------------

function setup(gateMode: 'off' | 'warn' | 'block') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-nl-test-'))
  let n = 0
  const journal = new ChangeJournal({ filePath: path.join(dir, 'journal.json'), now: () => new Date(), newId: () => `j-${n++}`, context: () => null, onProblem: (l) => { throw new Error(l) } })
  const restore = new RestoreService({ journal, now: () => new Date(), safeMode: true, log: () => undefined })
  const gate: NlActions['gate'] = (gameId, features) => {
    const protectedGame = gameId === 'valorant'
    const risky = protectedGame ? features.filter((f) => f === 'boost-priority' || f === 'boost-suspend') : []
    const decision: GateDecision = { active: protectedGame && gateMode !== 'off', mode: gateMode, risky, skip: gateMode === 'block' ? risky : [], unknown: [] }
    return { decision, name: protectedGame ? 'Vanguard' : null }
  }
  const pc = createFakePc({ journal, games: () => ctx.games.map((g) => ({ ...g })), gate })
  for (const o of pc.owners) restore.register(o)
  const calls: string[] = []
  const actions: NlActions = { ...pc.actions, perform: async (s) => { calls.push(s.action); return pc.actions.perform(s) } }
  let id = 0
  const svc = new NlControlService({
    filePath: path.join(dir, 'nlcontrol.json'),
    actions,
    journalIds: () => journal.entries().map((e) => e.id),
    undoable: (ids) => ids.filter((x) => { const e = journal.find(x); return e !== undefined && isUndoable(e) }),
    undoEntries: (ids) => restore.undoMany(ids),
    assist: null,
    mask: (t) => t,
    now: () => new Date(),
    newId: () => `nl-${id++}`
  })
  return { svc, pc, journal, calls, dir }
}

describe('service', () => {
  it('shows a preview and changes nothing until run', async () => {
    const t = setup('off')
    const r = await t.svc.interpret('turn off startup apps that waste memory and gamma light')
    expect(r.kind).toBe('plan')
    expect(t.calls).toEqual([])
    expect(t.journal.entries()).toHaveLength(0)
    if (r.kind !== 'plan') return
    expect(r.preview.steps.map((s) => s.action)).toEqual(['startup.disable', 'startup.disable', 'gamma.set'].slice(0, r.preview.steps.length))
    expect(r.preview.steps.every((s) => s.effect.length > 10 && s.undoText.length > 0)).toBe(true)
    expect(t.pc.state()['gamma']).toBe('off')
  })

  it('runs only ticked steps, journals them, and undo that puts everything back', async () => {
    const t = setup('off')
    const r = await t.svc.interpret('gamma strong and turn off ChatClient at startup and hide the overlay')
    if (r.kind !== 'plan') throw new Error('no plan')
    expect(r.preview.steps).toHaveLength(3)
    const res = await t.svc.run(r.preview.planId, [0, 1]) // the overlay step is left unticked
    expect(res.outcomes.map((o) => o.result)).toEqual(['done', 'done', 'skipped'])
    expect(t.pc.state()['gamma']).toBe('strong')
    expect(t.journal.entries().length).toBe(2)
    await expect(t.svc.run(r.preview.planId, [0])).rejects.toThrow(/not available any more/)

    const u = await t.svc.interpret('undo that')
    expect(u.kind).toBe('undo')
    if (u.kind !== 'undo' || !u.preview) throw new Error('no undo preview')
    expect(u.preview.possible).toBe(2)
    const back = await t.svc.undo(u.preview.runId)
    expect(back.restored).toBe(2)
    expect(back.problems).toBe(0)
    expect(t.pc.state()['gamma']).toBe('off')
    expect(t.journal.entries().every((e) => e.status === 'restored')).toBe(true)
    expect(await t.svc.undoPreview()).toBeNull()
  })

  it('undoes a saved setting through its own action', async () => {
    const t = setup('off')
    const r = await t.svc.interpret('set my display to 144 Hz for Apex')
    if (r.kind !== 'plan') throw new Error('no plan')
    await t.svc.run(r.preview.planId, [0])
    expect((t.pc.state()['hz'] as Record<string, number>)['apex']).toBe(144)
    const p = await t.svc.undoPreview()
    if (!p) throw new Error('no preview')
    await t.svc.undo(p.runId)
    expect((t.pc.state()['hz'] as Record<string, number>)['apex']).toBeUndefined()
  })

  it('anti-cheat block refuses the step at preview and at run time', async () => {
    const t = setup('block')
    const r = await t.svc.interpret('get my PC ready for Valorant')
    if (r.kind !== 'plan') throw new Error('no plan')
    const s = r.preview.steps[0]
    expect(s?.gate.state).toBe('blocked')
    expect(s?.defaultOn).toBe(false)
    const res = await t.svc.run(r.preview.planId, [0]) // even when the page ticks it
    expect(res.outcomes[0]?.result).toBe('refused')
    expect(t.calls).toEqual([])
    expect(t.journal.entries()).toHaveLength(0)
  })

  it('anti-cheat warn leaves the step unticked by default', async () => {
    const t = setup('warn')
    const r = await t.svc.interpret('get my PC ready for Valorant')
    if (r.kind !== 'plan') throw new Error('no plan')
    expect(r.preview.steps[0]?.gate.state).toBe('warn')
    expect(r.preview.steps[0]?.defaultOn).toBe(false)
  })

  it('refuses a stale or invalid selection', async () => {
    const t = setup('off')
    const r = await t.svc.interpret('gamma light')
    if (r.kind !== 'plan') throw new Error('no plan')
    await expect(t.svc.run(r.preview.planId, [5])).rejects.toThrow(/not part of that plan/)
    await expect(t.svc.run('nl-unknown', [0])).rejects.toThrow(/not available any more/)
  })
})
