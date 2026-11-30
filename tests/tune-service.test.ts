/**
 * Auto-tune end to end against the fake system: the game's frame rate is read from the FAKE PC's
 * state (is "minimum processor state" at 100 right now?), so a trial is measured the way it would
 * be: the tweak is applied through the real advanced boost service, the readings come while it is
 * on, and the system is put back when the game exits. Nothing here touches the real system.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { AUTOTUNE_FILE, AUTOTUNE_VERSION, autotuneFileSchema, effectLabel, type TuneSnapshot } from '../src/shared/autotune'
import { BOOST2_SESSION_FILE } from '../src/shared/boost2'
import { i18nFor } from '../src/shared/i18n'
import { DATA_FILES, DATA_FILE_NAMES, dataFileSpec, inspectDataFile } from '../src/main/doctor/data-files'
import { AdvancedBoostService, type MetricsLike } from '../src/main/boost2/service'
import { AUTOTUNE_SPEC, AutoTuneService } from '../src/main/boost2/tune-service'
import { VersionedStore } from '../src/main/versioned-store'
import { FakeSystem, SCHEME } from './boost2-fakes'
import { normal, rng } from './tune-sim'

const GAME = { id: 'shooter', name: 'Shooter', exe: 'Shooter.exe' }
const FAKE_SESSION_SECONDS = 90 + 150

interface Rig {
  dir: string
  sys: FakeSystem
  advanced: AdvancedBoostService
  tune: AutoTuneService
  clock: { ms: number }
  running: { on: boolean }
  flags: { overlay: boolean; helper: boolean }
  errors: string[]
}

let rig: Rig
const dirs: string[] = []

function build(dir: string, sys: FakeSystem, ops = sys.ops(), clock = { ms: Date.parse('2026-02-01T10:00:00Z') }, running = { on: true }, flags = { overlay: true, helper: true }): Rig {
  const errors: string[] = []
  const advanced = new AdvancedBoostService({
    dataDir: dir,
    ops,
    reader: sys.reader(),
    games: () => [GAME],
    ownPids: new Set([999]),
    runningPids: () => (running.on ? [200] : []),
    helperConnected: () => flags.helper,
    changed: () => undefined,
    now: () => new Date(clock.ms)
  })
  const tune = new AutoTuneService({
    dataDir: dir,
    advanced,
    games: () => [GAME],
    runningPids: () => (running.on ? [200] : []),
    helperConnected: () => flags.helper,
    overlayOn: () => flags.overlay,
    changed: () => undefined,
    reportError: (m) => errors.push(m),
    now: () => new Date(clock.ms)
  })
  return { dir, sys, advanced, tune, clock, running, flags, errors }
}

function freshSystem(): FakeSystem {
  const sys = new FakeSystem()
  sys.addProc({ pid: 200, name: 'Shooter.exe', path: 'D:\\Games\\Shooter\\Shooter.exe', priority: 'high' })
  sys.registry.set('gameDvrEnabled|', 1)
  sys.registry.set('autoGameMode|', 0)
  return sys
}

beforeEach(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-tune-test-'))
  dirs.push(dir)
  rig = build(dir, freshSystem())
})
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

const systemState = (sys: FakeSystem): string =>
  JSON.stringify({ procs: [...sys.procs.values()].map((p) => [p.pid, p.controlMask, p.stateMask, p.priority, p.cpuSets]), power: [...sys.power.entries()].sort(), registry: [...sys.registry.entries()].sort() })

/** What the game does on this fake PC: +`gain` when the minimum processor state is at 100 right now. */
function fpsNow(sys: FakeSystem, gain: number, level: number, r: () => number): number {
  const on = sys.power.get(`${SCHEME}|minProcessorState`) === 100
  return 100 * level * (on ? 1 + gain : 1) * (1 + normal(r) * 0.03)
}

interface PlayOpts {
  gain?: number
  seed: number
  seconds?: number
  /** A callback at each second, e.g. to simulate something happening mid-session. */
  tick?: (second: number) => void | Promise<void>
  /** Do not call gameExited (the app "crashes"). */
  crash?: boolean
}

async function play(g: Rig, o: PlayOpts): Promise<void> {
  const r = rng(o.seed)
  const level = 1 + normal(r) * 0.03
  await g.tune.gameStarted(GAME, () => g.advanced.gameStarted(GAME))
  const seconds = o.seconds ?? FAKE_SESSION_SECONDS
  for (let s = 0; s < seconds; s++) {
    g.clock.ms += 1000
    await o.tick?.(s)
    const fps = fpsNow(g.sys, o.gain ?? 0, level, r)
    const m: MetricsLike = {
      fps: { value: fps },
      fpsLow1: { value: fps * 0.7 },
      fpsLow01: { value: fps * 0.5 },
      sensors: { cpuLoad: { value: 40 }, gpuLoad: { value: 85 } },
      frametimesMs: [1000 / fps]
    }
    g.tune.onMetrics(m)
  }
  if (o.crash) return
  g.tune.gameExited(GAME)
  await g.advanced.gameExited(GAME)
}

const unit = (snap: TuneSnapshot, id: string): TuneSnapshot['rows'][number] => {
  const row = snap.rows.find((r) => r.unit === id)
  if (!row) throw new Error(`no row ${id}`)
  return row
}

describe('opt-in and safety', () => {
  it('a game without Auto-tune takes the ordinary path and nothing is measured', async () => {
    let fallback = 0
    await rig.tune.gameStarted(GAME, async () => {
      fallback++
    })
    expect(fallback).toBe(1)
    expect(fs.existsSync(path.join(rig.dir, AUTOTUNE_FILE))).toBe(false)
    expect(rig.tune.snapshot('shooter').stateLabel).toBe('Off')
    expect(rig.tune.snapshot('shooter').enabled).toBe(false)
  })

  it('is off by default and turning it on only logs; nothing is applied until a game starts', () => {
    const before = systemState(rig.sys)
    const snap = rig.tune.setGame('shooter', { enabled: true })
    expect(snap.enabled).toBe(true)
    expect(systemState(rig.sys)).toBe(before)
    expect(rig.sys.log).toEqual([])
    expect(snap.log.at(-1)?.text).toMatch(/Auto-tune is on for Shooter/)
  })

  it('never applies anything while the game is not running', async () => {
    rig.tune.setGame('shooter', { enabled: true })
    rig.running.on = false
    const before = systemState(rig.sys)
    await expect(rig.tune.gameStarted(GAME, async () => undefined)).rejects.toThrow(/not running/)
    expect(systemState(rig.sys)).toBe(before)
    expect(rig.sys.log.filter((l) => l.startsWith('set') || l.startsWith('write'))).toEqual([])
    // "Apply what it learned now" with the game closed writes nothing to the system either
    rig.tune.override('shooter', 'power.minProcessor', 'keep')
    await rig.tune.applyLearned('shooter')
    expect(systemState(rig.sys)).toBe(before)
    expect(rig.advanced.config('shooter').tweaks).toEqual(['power.minProcessor'])
  })

  it('no FPS source (overlay off) means no trial, and a clear reason', async () => {
    rig.tune.setGame('shooter', { enabled: true })
    rig.flags.overlay = false
    await play(rig, { seed: 1 })
    const snap = rig.tune.snapshot('shooter')
    expect(snap.rows.every((r) => r.sessionsOn + r.sessionsOff === 0)).toBe(true)
    expect(snap.fpsReady).toBe(false)
  })

  it('"Pause auto-tuning" stops every trial', async () => {
    rig.tune.setGame('shooter', { enabled: true })
    rig.tune.setPaused(true)
    await play(rig, { seed: 2 })
    const snap = rig.tune.snapshot('shooter')
    expect(snap.paused).toBe(true)
    expect(snap.stateLabel).toMatch(/^Paused/)
    expect(snap.rows.every((r) => r.sessionsOn + r.sessionsOff === 0)).toBe(true)
  })
})

describe('trials', () => {
  it('alternate the tweak on and off between sessions, and put the PC back after every one', async () => {
    rig.tune.setGame('shooter', { enabled: true })
    const baseline = systemState(rig.sys)
    const armsSeen: boolean[] = []
    for (let i = 0; i < 6; i++) {
      await play(rig, {
        seed: 10 + i,
        gain: 0.05,
        tick: (s) => {
          if (s === 0) armsSeen.push(rig.sys.power.get(`${SCHEME}|minProcessorState`) === 100)
        }
      })
      expect(systemState(rig.sys)).toBe(baseline)
      expect(fs.existsSync(path.join(rig.dir, BOOST2_SESSION_FILE))).toBe(false)
    }
    // one tweak at a time: the first one in the catalog order, on 3 times and off 3 times, in pairs
    expect(armsSeen.filter(Boolean)).toHaveLength(3)
    expect(armsSeen.slice(0, 2).filter(Boolean)).toHaveLength(1)
    expect(armsSeen.slice(2, 4).filter(Boolean)).toHaveLength(1)
    const row = unit(rig.tune.snapshot('shooter'), 'power.minProcessor')
    expect(row.sessionsOn).toBe(3)
    expect(row.sessionsOff).toBe(3)
    expect(row.state).toBe('testing')
    expect(row.text).toMatch(/3 sessions on \(\d+ blocks\), 3 off \(\d+ blocks\)/)
  })

  it('keeps a tweak that truly helps, then applies it as the baseline while it tests the next one', async () => {
    rig.tune.setGame('shooter', { enabled: true })
    let kept = false
    for (let i = 0; i < 20 && !kept; i++) {
      await play(rig, { seed: 100 + i, gain: 0.08 })
      kept = unit(rig.tune.snapshot('shooter'), 'power.minProcessor').state === 'keeping'
    }
    expect(kept).toBe(true)
    const snap = rig.tune.snapshot('shooter')
    const row = unit(snap, 'power.minProcessor')
    expect(row.effect?.sessionsOn).toBeGreaterThanOrEqual(3)
    expect(row.effect?.blocksOn).toBeGreaterThanOrEqual(12)
    expect(row.text).toMatch(/Keeping: .*% .* \d+ sessions \/ \d+ blocks on, \d+ sessions \/ \d+ blocks off/)
    expect(snap.kept).toEqual(['power.minProcessor'])
    expect(snap.log.map((l) => l.text).join('\n')).toMatch(/Processor minimum state 100%: kept\./)
    // the next session has the kept tweak on in BOTH arms and tests the next tweak
    let during: boolean | null = null
    await play(rig, {
      seed: 999,
      gain: 0.08,
      seconds: 5,
      tick: (s) => {
        if (s === 0) during = rig.sys.power.get(`${SCHEME}|minProcessorState`) === 100
      }
    })
    expect(during).toBe(true)
  })

  it('drops (or leaves off) a tweak that does nothing; it is never applied as a baseline', async () => {
    rig.tune.setGame('shooter', { enabled: true })
    let state = 'testing'
    for (let i = 0; i < 20 && state === 'testing'; i++) {
      await play(rig, { seed: 300 + i, gain: 0 })
      state = unit(rig.tune.snapshot('shooter'), 'power.minProcessor').state
    }
    expect(['dropped', 'inconclusive']).toContain(state)
    expect(rig.tune.snapshot('shooter').kept).toEqual([])
    const reason = unit(rig.tune.snapshot('shooter'), 'power.minProcessor').text
    expect(reason).toMatch(/sessions on, \d+ off/)
  })

  it('a session too short to be measured is not counted and says why', async () => {
    rig.tune.setGame('shooter', { enabled: true })
    await play(rig, { seed: 5, seconds: 60 })
    const snap = rig.tune.snapshot('shooter')
    expect(snap.wasted).toBe(1)
    expect(snap.log.at(-1)?.text).toMatch(/not counted/)
    expect(unit(snap, 'power.minProcessor').sessionsOn + unit(snap, 'power.minProcessor').sessionsOff).toBe(0)
  })

  it('a hand change to the boost during a session makes it unfair, so it is thrown away', async () => {
    rig.tune.setGame('shooter', { enabled: true })
    let hit = false
    for (let i = 0; i < 4 && !hit; i++) {
      let isOn = false
      await play(rig, {
        seed: 6 + i,
        tick: async (s) => {
          if (s === 0) isOn = rig.sys.power.get(`${SCHEME}|minProcessorState`) === 100
          if (s === 120 && isOn) {
            hit = true
            await rig.advanced.restoreNow()
          }
        }
      })
    }
    expect(hit).toBe(true)
    const snap = rig.tune.snapshot('shooter')
    expect(snap.wasted).toBe(1)
    expect(snap.log.map((l) => l.text).join(' | ')).toMatch(/not counted\. What was applied changed/)
  })

  it('fast mode tests the whole Safe preset as one trial and keeps it as a bundle', async () => {
    rig.tune.setGame('shooter', { enabled: true, mode: 'fast' })
    const snap0 = rig.tune.snapshot('shooter')
    expect(snap0.rows).toHaveLength(1)
    expect(snap0.rows[0]?.title).toMatch(/Safe preset/)
    expect(snap0.rows[0]?.tweaks).toHaveLength(4)
    let maxApplied = 0
    let state = 'testing'
    for (let i = 0; i < 24 && state === 'testing'; i++) {
      await play(rig, {
        seed: 800 + i,
        gain: 0.07,
        tick: (s) => {
          if (s === 0) maxApplied = Math.max(maxApplied, new Set((rig.advanced.currentSession()?.items ?? []).map((x) => x.tweak)).size)
        }
      })
      state = rig.tune.snapshot('shooter').rows[0]?.state ?? 'testing'
    }
    expect(maxApplied).toBeGreaterThanOrEqual(3)
    expect(state).toBe('keeping')
    expect(rig.tune.snapshot('shooter').kept).toEqual(['power.minProcessor', 'game.ecoQosOff', 'capture.gameDvrOff', 'capture.gameModeOn'])
  })

  it('tweaks the helper is needed for are not tried while the helper is not connected', async () => {
    rig.tune.setGame('shooter', { enabled: true })
    rig.flags.helper = false
    let current: string | null = null
    await play(rig, {
      seed: 9,
      tick: (s) => {
        if (s === 1) current = rig.tune.snapshot('shooter').current?.unit ?? null
      }
    })
    expect(current).toBe('capture.gameDvrOff')
  })
})

describe('protection and failures', () => {
  it('a game that refuses a change is dropped for that tweak at once and not retried', async () => {
    const sys = freshSystem()
    const ops = sys.ops()
    ops.setThrottle = () => Promise.reject(new Error('SetProcessInformation(200) failed (Win32 error 5)'))
    const g = build(fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-tune-prot-')), sys, ops)
    dirs.push(g.dir)
    g.tune.setGame('shooter', { enabled: true })
    // test the tweak that needs the game process first
    g.tune.override('shooter', 'power.minProcessor', 'drop')
    // run sessions until game.ecoQosOff has an arm "on"
    for (let i = 0; i < 4; i++) await play(g, { seed: 40 + i, seconds: 5 })
    const row = unit(g.tune.snapshot('shooter'), 'game.ecoQosOff')
    expect(row.state).toBe('dropped')
    expect(row.text).toMatch(/protection refuses/)
    const log = g.tune.snapshot('shooter').log.map((l) => l.text).join('\n')
    expect(log).toMatch(/Energy|efficiency mode|EcoQoS/i)
    // and the next session does not try it again
    const sets = g.sys.log.filter((l) => l.startsWith('setThrottle')).length
    await play(g, { seed: 50, seconds: 5 })
    expect(g.sys.log.filter((l) => l.startsWith('setThrottle')).length).toBe(sets)
  })

  it('a tweak that fails for another reason gets a second chance and is then dropped', async () => {
    const sys = freshSystem()
    sys.failOn = (op) => op.startsWith('setPower minProcessorState')
    const g = build(fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-tune-fail-')), sys)
    dirs.push(g.dir)
    g.tune.setGame('shooter', { enabled: true })
    // sessions are scheduled on/off; keep playing until two "on" sessions have failed
    for (let i = 0; i < 8; i++) {
      try {
        await play(g, { seed: 60 + i, seconds: 5 })
      } catch {
        // an apply that fails is raised, then the game exits
        g.tune.gameExited(GAME)
        await g.advanced.gameExited(GAME)
      }
    }
    const row = unit(g.tune.snapshot('shooter'), 'power.minProcessor')
    expect(row.state).toBe('dropped')
    expect(row.text).toMatch(/could not be applied in 2 sessions/)
    // the PC was left as it was
    expect(g.sys.power.get(`${SCHEME}|minProcessorState`)).toBe(5)
  })
})

describe('a crash in the middle of a trial', () => {
  it('the boost is put back at the next start and the half session is not counted', async () => {
    rig.tune.setGame('shooter', { enabled: true })
    // find a session where the tweak is on, then "crash" (no exit, no restore)
    let crashed = false
    for (let i = 0; i < 6 && !crashed; i++) {
      await play(rig, { seed: 200 + i, seconds: 120, crash: true, tick: (s) => {
          if (s === 0 && rig.sys.power.get(`${SCHEME}|minProcessorState`) === 100) crashed = true
        }
      })
      if (!crashed) {
        rig.tune.gameExited(GAME)
        await rig.advanced.gameExited(GAME)
      }
    }
    expect(crashed).toBe(true)
    expect(rig.sys.power.get(`${SCHEME}|minProcessorState`)).toBe(100)
    expect(fs.existsSync(path.join(rig.dir, BOOST2_SESSION_FILE))).toBe(true)
    const counted = unit(rig.tune.snapshot('shooter'), 'power.minProcessor')
    const countedBefore = counted.sessionsOn + counted.sessionsOff

    // a new process: the services are built again on the same data folder
    const next = build(rig.dir, rig.sys)
    const notes: string[] = []
    const problems: string[] = []
    await next.advanced.recoverOnStartup(notes, problems)
    expect(problems).toEqual([])
    expect(rig.sys.power.get(`${SCHEME}|minProcessorState`)).toBe(5)
    expect(fs.existsSync(path.join(rig.dir, BOOST2_SESSION_FILE))).toBe(false)
    const after = unit(next.tune.snapshot('shooter'), 'power.minProcessor')
    expect(after.sessionsOn + after.sessionsOff).toBe(countedBefore)
    expect(next.tune.loadError).toBeNull()
  })

  it('shutdown throws the half measurement away and restores', async () => {
    rig.tune.setGame('shooter', { enabled: true })
    const hooks = rig.tune.wrapHooks(
      {
        recoverOnStartup: (n, p) => rig.advanced.recoverOnStartup(n, p),
        gameStarted: (g) => rig.advanced.gameStarted(g as never),
        gameExited: (g) => rig.advanced.gameExited(g as never),
        shutdown: () => rig.advanced.shutdown()
      },
      () => [GAME]
    )
    await hooks.gameStarted(GAME as never)
    await hooks.shutdown()
    expect(rig.sys.power.get(`${SCHEME}|minProcessorState`)).toBe(5)
    expect(rig.tune.snapshot('shooter').current).toBeNull()
  })
})

describe('the owner stays in charge', () => {
  it('can keep or switch off a tweak by hand, and hand the decision back', () => {
    rig.tune.setGame('shooter', { enabled: true })
    let snap = rig.tune.override('shooter', 'game.ecoQosOff', 'keep')
    expect(unit(snap, 'game.ecoQosOff')).toMatchObject({ state: 'keeping', overridden: 'keep' })
    expect(snap.kept).toEqual(['game.ecoQosOff'])
    snap = rig.tune.override('shooter', 'game.ecoQosOff', 'drop')
    expect(unit(snap, 'game.ecoQosOff')).toMatchObject({ state: 'dropped', overridden: 'drop' })
    expect(snap.kept).toEqual([])
    snap = rig.tune.override('shooter', 'game.ecoQosOff', 'auto')
    expect(unit(snap, 'game.ecoQosOff').state).toBe('testing')
    expect(() => rig.tune.override('shooter', 'timer.resolution', 'keep')).not.toThrow() // a known tweak id, just not a tested one
    expect(() => rig.tune.override('shooter', 'made.up', 'keep')).toThrow(/not something Auto-tune can test/)
  })

  it('"Reset learned settings" forgets everything and changes the order', async () => {
    rig.tune.setGame('shooter', { enabled: true })
    await play(rig, { seed: 77, gain: 0.05 })
    const seedBefore = rig.tune.file().games['shooter']?.seed
    rig.tune.override('shooter', 'game.ecoQosOff', 'keep')
    const snap = rig.tune.reset('shooter')
    expect(snap.rows.every((r) => r.sessionsOn + r.sessionsOff === 0 && r.state === 'testing')).toBe(true)
    expect(snap.kept).toEqual([])
    expect(rig.tune.file().games['shooter']?.seed).not.toBe(seedBefore)
    expect(snap.enabled).toBe(true)
  })

  it('"Apply what it learned now" saves the kept tweaks as the game\'s choices and applies them to a running game', async () => {
    rig.tune.setGame('shooter', { enabled: true })
    rig.tune.override('shooter', 'power.minProcessor', 'keep')
    await expect(rig.tune.applyLearned('shooter')).resolves.toBeTruthy()
    expect(rig.advanced.config('shooter').tweaks).toEqual(['power.minProcessor'])
    expect(rig.sys.power.get(`${SCHEME}|minProcessorState`)).toBe(100)
    await rig.advanced.restoreNow()
    expect(rig.sys.power.get(`${SCHEME}|minProcessorState`)).toBe(5)
  })

  it('"Apply what it learned now" when the PC already has the values is not an error', async () => {
    rig.sys.power.set(`${SCHEME}|minProcessorState`, 100)
    rig.tune.setGame('shooter', { enabled: true })
    rig.tune.override('shooter', 'power.minProcessor', 'keep')
    const snap = await rig.tune.applyLearned('shooter')
    expect(snap.log.at(-1)?.text).toMatch(/already in place/)
    expect(rig.advanced.currentSession()).toBeNull()
  })

  it('refuses to apply when nothing was kept', async () => {
    rig.tune.setGame('shooter', { enabled: true })
    await expect(rig.tune.applyLearned('shooter')).rejects.toThrow(/Nothing has been kept yet/)
  })
})

describe('the file', () => {
  it('has its own version, validates, and stays bounded however long it runs', async () => {
    rig.tune.setGame('shooter', { enabled: true, maxSessionsPerArm: 4 })
    for (let i = 0; i < 12; i++) await play(rig, { seed: 500 + i, gain: 0, seconds: 90 + 40 })
    const raw = JSON.parse(fs.readFileSync(path.join(rig.dir, AUTOTUNE_FILE), 'utf8')) as { version: number }
    expect(raw.version).toBe(AUTOTUNE_VERSION)
    const parsed = autotuneFileSchema.parse(raw)
    for (const u of Object.values(parsed.games['shooter']?.units ?? {})) {
      expect(u.on.sessions.length).toBeLessThanOrEqual(4)
      expect(u.off.sessions.length).toBeLessThanOrEqual(4)
    }
    expect(parsed.games['shooter']?.log.length).toBeLessThanOrEqual(60)
    expect(fs.statSync(path.join(rig.dir, AUTOTUNE_FILE)).size).toBeLessThan(100 * 1024)
  })

  it('a file from a newer app is refused, never overwritten', () => {
    const file = path.join(rig.dir, AUTOTUNE_FILE)
    fs.writeFileSync(file, JSON.stringify({ version: 9, paused: false, games: {} }))
    const t = new AutoTuneService({ dataDir: rig.dir, advanced: rig.advanced, games: () => [GAME], runningPids: () => [], helperConnected: () => true, overlayOn: () => true, changed: () => undefined })
    expect(t.loadError).toMatch(/newer version/)
    expect(() => t.setGame('shooter', { enabled: true })).toThrow(/newer version/)
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).version).toBe(9)
  })

  it('an older file is upgraded by the migration table and a copy is kept', () => {
    const file = path.join(rig.dir, 'migrate', AUTOTUNE_FILE)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ version: 1, paused: true, games: {} }))
    // A stand-in for a future version 2: the table turns a version 1 file into version 2, step by step.
    const v2 = {
      label: AUTOTUNE_FILE,
      version: 2,
      schema: z.object({ version: z.literal(2), paused: z.boolean(), games: z.record(z.string(), z.unknown()), note: z.string() }).strict(),
      migrations: { 1: (raw: unknown) => ({ ...(raw as object), version: 2, note: 'migrated' }) },
      createDefault: () => ({ version: 2 as const, paused: false, games: {}, note: '' })
    }
    const store = VersionedStore.open(file, v2)
    expect(store.loadError).toBeNull()
    expect(store.get()).toMatchObject({ version: 2, paused: true, note: 'migrated' })
    expect(fs.existsSync(`${file}.v1.bak`)).toBe(true)
    // and version 1 is what this app reads today
    expect(AUTOTUNE_SPEC.version).toBe(1)
    expect(AUTOTUNE_SPEC.migrations).toEqual({})
  })

  it('is in the Doctor\'s list of data files (and so in a backup)', () => {
    expect(DATA_FILE_NAMES).toContain(AUTOTUNE_FILE)
    expect(DATA_FILES.find((f) => f.name === AUTOTUNE_FILE)?.currentVersion).toBe(AUTOTUNE_VERSION)
    rig.tune.setGame('shooter', { enabled: true })
    const spec = dataFileSpec(AUTOTUNE_FILE)
    if (!spec) throw new Error('autotune.json is not in the Doctor list')
    const r = inspectDataFile(spec, fs.readFileSync(path.join(rig.dir, AUTOTUNE_FILE), 'utf8'))
    expect(r).toMatchObject({ state: 'ok', version: 1 })
    expect(r.state === 'ok' ? r.summary.join(' ') : '').toMatch(/1 game being tuned/)
  })
})

describe('numbers never come without their sample sizes', () => {
  it('a percentage is refused when the sizes are missing or zero', () => {
    const e = { metric: 'fps1Low' as const, diff: 4, diffPercent: 5, ci95: [1, 7] as [number, number], sessionsOn: 4, sessionsOff: 4, blocksOn: 120, blocksOff: 118 }
    const { t, fmt } = i18nFor('en')
    expect(effectLabel(e, t, fmt)).toMatch(/\+5% 1% low .* 4 sessions \/ 120 blocks on, 4 sessions \/ 118 blocks off/)
    expect(effectLabel({ ...e, sessionsOn: 0 }, t, fmt)).toMatch(/no number shown/)
    expect(effectLabel({ ...e, blocksOff: Number.NaN }, t, fmt)).not.toMatch(/%/)
    expect(effectLabel(null, t, fmt)).toBe('no measurement yet')
  })
})
