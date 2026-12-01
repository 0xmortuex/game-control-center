/**
 * Boost Quick test end to end against the fake system: the boost is switched through the real
 * advanced boost service, the game's frame rate is read from the FAKE PC's state (is "minimum
 * processor state" at 100 right now?), and every end of a test (finished, stopped, game closed,
 * switched by hand, readings gone) leaves the PC as the rules say. Nothing touches the real system.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { GameProfile } from '../src/shared/schemas'
import { AdvancedBoostService, type MetricsLike } from '../src/main/boost2/service'
import type { AdvancedHooks } from '../src/main/controller'
import { NO_FPS_END_SECONDS, QUICK_PLAN, SETTLE_SECONDS } from '../src/main/boost2/quick-logic'
import { QuickTestService } from '../src/main/boost2/quick-service'
import { FakeSystem, SCHEME } from './boost2-fakes'
import { normal, rng } from './tune-sim'

const GAME = { id: 'shooter', name: 'Shooter', exe: 'Shooter.exe' }

interface Rig {
  dir: string
  sys: FakeSystem
  advanced: AdvancedBoostService
  quick: QuickTestService
  clock: { ms: number }
  running: { on: boolean }
  trial: { on: boolean }
  errors: string[]
}

let rig: Rig
const dirs: string[] = []

function build(): Rig {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-quick-test-'))
  dirs.push(dir)
  const sys = new FakeSystem()
  sys.addProc({ pid: 200, name: 'Shooter.exe', path: 'D:\\Games\\Shooter\\Shooter.exe' })
  const clock = { ms: Date.parse('2026-02-01T10:00:00Z') }
  const running = { on: true }
  const trial = { on: false }
  const errors: string[] = []
  const advanced = new AdvancedBoostService({
    dataDir: dir,
    ops: sys.ops(),
    reader: sys.reader(),
    games: () => [GAME],
    ownPids: new Set([999]),
    runningPids: () => (running.on ? [200] : []),
    helperConnected: () => true,
    changed: () => undefined,
    now: () => new Date(clock.ms)
  })
  advanced.setConfig(GAME.id, { tweaks: ['power.minProcessor'] })
  const quick = new QuickTestService({
    advanced,
    games: () => [GAME],
    runningPids: () => (running.on ? [200] : []),
    trialRunning: () => trial.on,
    changed: () => undefined,
    reportError: (m) => errors.push(m),
    now: () => new Date(clock.ms)
  })
  return { dir, sys, advanced, quick, clock, running, trial, errors }
}

beforeEach(() => {
  rig = build()
})
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

const minProc = (sys: FakeSystem): number | undefined => sys.power.get(`${SCHEME}|minProcessorState`)
const systemState = (sys: FakeSystem): string => JSON.stringify({ power: [...sys.power.entries()].sort(), registry: [...sys.registry.entries()].sort() })

function metrics(fps: number | null, frames?: number[]): MetricsLike {
  return {
    fps: { value: fps },
    fpsLow1: { value: fps === null ? null : fps * 0.7 },
    fpsLow01: { value: null },
    sensors: { cpuLoad: { value: 40 }, gpuLoad: { value: 85 } },
    ...(frames ? { frametimesMs: frames } : {})
  }
}

/** The game on this fake PC: `gain` (relative) more FPS while the minimum processor state is at 100. */
function fpsNow(sys: FakeSystem, gain: number, r: () => number): number {
  return 100 * (minProc(sys) === 100 ? 1 + gain : 1) * (1 + normal(r) * 0.02)
}

/** One second of play: readings to the compare recorder and the test, then the test's timer. */
async function second(g: Rig, fps: number | null): Promise<void> {
  g.clock.ms += 1000
  const frames = fps === null ? undefined : Array.from({ length: Math.round(fps) }, () => 1000 / fps)
  const m = metrics(fps, frames)
  g.advanced.onMetrics(m)
  g.quick.onMetrics(m)
  await g.quick.tick()
}

/** Plays until the test ends (or `maxSeconds`), with a callback each second. */
async function play(g: Rig, gain: number, opts: { maxSeconds?: number; each?: (s: number) => void | Promise<void>; fps?: (s: number) => number | null } = {}): Promise<void> {
  const r = rng(7)
  for (let s = 0; s < (opts.maxSeconds ?? 1000); s++) {
    await opts.each?.(s)
    await second(g, opts.fps ? opts.fps(s) : fpsNow(g.sys, gain, r))
    if (!g.quick.snapshot(GAME.id).progress) return
  }
}

async function ready(g: Rig): Promise<void> {
  await second(g, 100) // an FPS reading has arrived
}

describe('starting', () => {
  it('is blocked until the game runs, a tweak is on and FPS readings arrive', async () => {
    expect(rig.quick.snapshot(GAME.id).blocked).toMatch(/Needs FPS readings/)
    await ready(rig)
    expect(rig.quick.snapshot(GAME.id)).toMatchObject({ canStart: true, blocked: null })
    rig.running.on = false
    expect(rig.quick.snapshot(GAME.id).blocked).toBe('Start Shooter first; the test runs while you play.')
    rig.running.on = true
    rig.advanced.setConfig(GAME.id, { tweaks: [] })
    expect(rig.quick.snapshot(GAME.id).canStart).toBe(false)
    rig.advanced.setConfig(GAME.id, { tweaks: ['power.minProcessor'] })
    rig.trial.on = true
    expect(rig.quick.snapshot(GAME.id).blocked).toMatch(/Auto-tune is measuring a trial/)
    await expect(rig.quick.start(GAME.id)).rejects.toThrow(/Auto-tune is measuring a trial/)
  })

  it('a running compare measurement blocks it', async () => {
    await ready(rig)
    rig.advanced.startCompare(GAME.id, 60)
    expect(rig.quick.snapshot(GAME.id).blocked).toMatch(/A Compare measurement is running/)
  })
})

describe('a full test', () => {
  it('runs the parts in plan order, saves each as a compare run, and "better" keeps the boost on', async () => {
    await ready(rig)
    const before = systemState(rig.sys)
    await rig.quick.start(GAME.id)
    const arms: string[] = []
    await play(rig, 0.1, {
      each: () => {
        const p = rig.quick.snapshot(GAME.id).progress
        if (p && arms[p.part - 1] === undefined) arms[p.part - 1] = p.arm
        // The PC is in the state of the part (after the switch).
        if (p && p.phase !== 'switching') expect(minProc(rig.sys) === 100).toBe(p.arm === 'on')
      }
    })
    expect(arms).toEqual([...QUICK_PLAN])
    const snap = rig.quick.snapshot(GAME.id)
    expect(snap.progress).toBeNull()
    expect(snap.result).toMatchObject({ outcome: 'better', action: 'none', canUndo: false, problems: [] })
    expect(snap.result?.sentence).toMatch(/^Boost gave \+\d+(\.\d)? avg FPS and \+[\d.]+ 1% low in this session \(95% range/)
    expect(snap.result?.actionText).toBe('The boost stays on for the rest of this session.')
    expect(snap.result?.caveat).toMatch(/one play session.*Auto-tune/)
    // Kept on: the boost is applied (it goes back at game exit as always).
    expect(rig.advanced.boostOn(GAME.id)).toBe(true)
    expect(minProc(rig.sys)).toBe(100)
    const runs = rig.advanced.compareSnapshot(GAME.id).runs
    expect(runs.map((r) => (r.boostOn ? 'on' : 'off'))).toEqual([...QUICK_PLAN])
    await rig.advanced.gameExited(GAME)
    expect(systemState(rig.sys)).toBe(before)
  })

  it('"worse" turns the boost off for this game, and Undo brings it back', async () => {
    rig.advanced.setConfig(GAME.id, { auto: true })
    await rig.advanced.apply(GAME.id)
    await ready(rig)
    await rig.quick.start(GAME.id)
    await play(rig, -0.1)
    const res = rig.quick.snapshot(GAME.id).result
    expect(res).toMatchObject({ outcome: 'worse', action: 'turned-off', canUndo: true })
    expect(res?.sentence).toMatch(/^Boost made it worse in this session: -/)
    expect(res?.actionText).toBe('So the boost was turned off for Shooter: it was put back now and will not be applied when the game starts.')
    expect(rig.advanced.boostOn(GAME.id)).toBe(false)
    expect(minProc(rig.sys)).toBe(5)
    expect(rig.advanced.config(GAME.id).auto).toBe(false)

    await rig.quick.undo(GAME.id)
    expect(rig.advanced.config(GAME.id).auto).toBe(true)
    expect(rig.advanced.boostOn(GAME.id)).toBe(true)
    expect(minProc(rig.sys)).toBe(100)
    expect(rig.quick.snapshot(GAME.id).result).toMatchObject({ canUndo: false, actionText: 'Undone: the boost for Shooter is set up as it was before.' })
    await expect(rig.quick.undo(GAME.id)).rejects.toThrow('There is nothing to undo.')
  })

  it('"no clear difference" puts it back as it was and only OFFERS to turn it off', async () => {
    rig.advanced.setConfig(GAME.id, { auto: true })
    await rig.advanced.apply(GAME.id)
    await ready(rig)
    await rig.quick.start(GAME.id)
    await play(rig, 0)
    const res = rig.quick.snapshot(GAME.id).result
    expect(res).toMatchObject({ outcome: 'no-clear-difference', action: 'offer-off', canUndo: false })
    expect(rig.advanced.boostOn(GAME.id)).toBe(true)
    expect(rig.advanced.config(GAME.id).auto).toBe(true)

    await rig.quick.turnOff(GAME.id)
    expect(rig.advanced.boostOn(GAME.id)).toBe(false)
    expect(rig.advanced.config(GAME.id).auto).toBe(false)
    expect(rig.quick.snapshot(GAME.id).result).toMatchObject({ action: 'turned-off', canUndo: true })
    await rig.quick.undo(GAME.id)
    expect(rig.advanced.boostOn(GAME.id)).toBe(true)
    expect(rig.advanced.config(GAME.id).auto).toBe(true)
  })

  it('no steady play (a frame-rate cap) is "not enough steady play" with the reason, and the boost is put back', async () => {
    await ready(rig)
    const before = systemState(rig.sys)
    await rig.quick.start(GAME.id)
    await play(rig, 0, { fps: () => 60 })
    const res = rig.quick.snapshot(GAME.id).result
    expect(res?.outcome).toBe('not-enough')
    expect(res?.sentence).toMatch(/^Not enough steady play to judge: 0 of 4 off\/on pairs .* capped blocks\.$/)
    expect(res?.actionText).toBe('The boost was put back as it was before the test.')
    expect(rig.advanced.boostOn(GAME.id)).toBe(false)
    expect(systemState(rig.sys)).toBe(before)
  })
})

describe('ending early puts the boost back as it was before the test', () => {
  it('Stop while the boost is on (it was off before): put back off', async () => {
    await ready(rig)
    const before = systemState(rig.sys)
    await rig.quick.start(GAME.id)
    await play(rig, 0, { maxSeconds: 70 }) // into part 2, which is "on"
    expect(rig.quick.snapshot(GAME.id).progress?.arm).toBe('on')
    expect(minProc(rig.sys)).toBe(100)
    await rig.quick.stop(GAME.id)
    expect(rig.quick.snapshot(GAME.id).progress).toBeNull()
    expect(rig.quick.snapshot(GAME.id).result).toMatchObject({ outcome: 'ended', caveat: null, problems: [] })
    expect(rig.advanced.boostOn(GAME.id)).toBe(false)
    expect(systemState(rig.sys)).toBe(before)
  })

  it('Stop while the boost is off (it was on before): applied again', async () => {
    await rig.advanced.apply(GAME.id)
    await ready(rig)
    await rig.quick.start(GAME.id)
    expect(minProc(rig.sys)).toBe(5) // part 1 is "off"
    await play(rig, 0, { maxSeconds: 20 })
    await rig.quick.stop(GAME.id)
    expect(rig.advanced.boostOn(GAME.id)).toBe(true)
    expect(minProc(rig.sys)).toBe(100)
    await expect(rig.quick.stop(GAME.id)).rejects.toThrow('No quick test is running for this game.')
  })

  it('FPS readings gone (alt-tab, overlay closed) end it and put it back', async () => {
    await ready(rig)
    const before = systemState(rig.sys)
    await rig.quick.start(GAME.id)
    await play(rig, 0, { maxSeconds: 60 + NO_FPS_END_SECONDS + 5, fps: (s) => (s < 60 ? 100 + (s % 3) : null) })
    const res = rig.quick.snapshot(GAME.id).result
    expect(res?.outcome).toBe('ended')
    expect(res?.sentence).toMatch(/^No FPS readings for 20 s/)
    expect(systemState(rig.sys)).toBe(before)
  })

  it('the game closing ends it; the game exit puts the boost back, nothing is applied after it', async () => {
    await ready(rig)
    const before = systemState(rig.sys)
    const base: AdvancedHooks = {
      recoverOnStartup: async () => undefined,
      gameStarted: async () => undefined,
      gameExited: () => rig.advanced.gameExited(GAME),
      shutdown: () => rig.advanced.shutdown()
    }
    const hooks = rig.quick.wrapHooks(base)
    await rig.quick.start(GAME.id)
    await play(rig, 0, { maxSeconds: 70 })
    expect(minProc(rig.sys)).toBe(100)
    rig.running.on = false
    expect(await hooks.gameExited(GAME as unknown as GameProfile)).toEqual([])
    expect(rig.quick.snapshot(GAME.id).result?.sentence).toBe('Shooter closed, so the quick test ended without a verdict. The boost was put back as at every game exit.')
    await play(rig, 0, { maxSeconds: 30 })
    expect(systemState(rig.sys)).toBe(before)
  })

  it('a game that closes between readings is noticed by the timer too', async () => {
    await ready(rig)
    await rig.quick.start(GAME.id)
    await play(rig, 0, { maxSeconds: 70 })
    rig.running.on = false
    await rig.quick.tick()
    expect(rig.quick.snapshot(GAME.id).result?.outcome).toBe('ended')
    await rig.advanced.gameExited(GAME)
    expect(minProc(rig.sys)).toBe(5)
  })

  it('the owner switching the boost by hand ends it and that newer choice is left alone', async () => {
    await ready(rig)
    await rig.quick.start(GAME.id)
    await play(rig, 0, { maxSeconds: SETTLE_SECONDS + 50 }) // part 2: on
    await rig.advanced.restoreNow()
    await play(rig, 0, { maxSeconds: 3 })
    const res = rig.quick.snapshot(GAME.id).result
    expect(res?.outcome).toBe('ended')
    expect(res?.sentence).toMatch(/switched on or off by hand/)
    expect(rig.advanced.boostOn(GAME.id)).toBe(false)
    expect(rig.errors).toEqual([])
  })

  it('a boost that changes nothing switchable ends the test with the reason', async () => {
    rig.sys.power.set(`${SCHEME}|minProcessorState`, 100) // already where the tweak would put it
    await ready(rig)
    await rig.quick.start(GAME.id)
    await play(rig, 0, { maxSeconds: 60 })
    const res = rig.quick.snapshot(GAME.id).result
    expect(res?.outcome).toBe('ended')
    expect(res?.sentence).toMatch(/It could not be switched on: |changed nothing/)
    expect(rig.advanced.boostOn(GAME.id)).toBe(false)
  })
})
