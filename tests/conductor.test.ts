/** Game Conductor: the run sheet from a fake configuration, why a step is skipped, and the restore summary of a real run. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AppController, type ControllerUi } from '../src/main/controller'
import { ConductorService } from '../src/main/conductor/service'
import { GammaController } from '../src/main/gamma/controller'
import { HelperConnection } from '../src/main/helper/connection'
import { PingMonitor } from '../src/main/network/monitor'
import { DataStore, upsertGame } from '../src/main/store'
import { identityRamp } from '../src/shared/gamma-curve'
import type { BoostOps, PriorityLevel } from '../src/main/boost/executor'
import type { BypassManager } from '../src/main/bypass/manager'
import type { ProcessInfo } from '../src/main/processes/list'
import type { Scheduler } from '../src/main/processes/watcher'
import { buildRunSheet, movableOrder, summarizeRun, type ConductorFacts, type RunRecord } from '../src/shared/conductor'
import type { GameProfile } from '../src/shared/schemas'
import { legacyDefaultData } from './legacy-data'
import { i18nFor } from '../src/shared/i18n'

const en = i18nFor('en').t

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function facts(over: Partial<ConductorFacts> = {}): ConductorFacts {
  return {
    game: { id: 'g', name: 'Game', exe: 'game.exe' },
    weakReason: null,
    bypass: { profileName: 'Discord', stopFirst: false, state: 'stopped' },
    gamma: { preset: 'light', activeNow: 'off' },
    refreshHz: 144,
    overlay: { wanted: true, visibleNow: false },
    crosshair: false,
    boost: { enabled: true, auto: true, closeApps: 1, suspendApps: 0, raisePriority: true, powerPlan: 'none', activeNow: false },
    advanced: { auto: true, tweaks: 2, tuned: false },
    mic: true,
    gate: { active: false, mode: 'warn', product: null, risky: [], skip: [] },
    choice: { off: [], order: [] },
    ...over
  }
}
const step = (s: ReturnType<typeof buildRunSheet>, id: string, phase: 'before' | 'after' = 'before') => {
  const r = s[phase].find((x) => x.id === id)
  if (!r) throw new Error(`no step ${id}`)
  return r
}

describe('run sheet from a configuration', () => {
  it('lists the start steps in the controller order, with the end steps in the restore order', () => {
    const s = buildRunSheet(facts(), en)
    expect(s.before.map((x) => x.id)).toEqual(['gate', 'stop-bypass', 'bypass', 'gamma', 'refresh-rate', 'overlay', 'crosshair', 'boost', 'advanced', 'mic'])
    expect(s.before.map((x) => x.position)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    expect(s.after.filter((x) => x.id).map((x) => x.id)).toEqual(['advanced', 'mic', 'boost', 'bypass', 'gamma', 'overlay', 'crosshair', 'refresh-rate'])
    expect(step(s, 'gamma').outcome).toBe('runs')
    expect(step(s, 'gamma', 'after').outcome).toBe('runs')
    expect(step(s, 'crosshair').outcome).toBe('not-set')
    expect(step(s, 'crosshair', 'after').outcome).toBe('skipped')
  })

  it('a saved order moves only the movable steps; unknown names are dropped', () => {
    expect(movableOrder(['mic', 'bogus', 'gamma'])).toEqual(['mic', 'gamma', 'refresh-rate', 'overlay', 'crosshair', 'boost', 'advanced'])
    const s = buildRunSheet(facts({ choice: { off: [], order: ['mic', 'advanced'] } }), en)
    expect(s.before.map((x) => x.id).slice(0, 5)).toEqual(['gate', 'stop-bypass', 'bypass', 'mic', 'advanced'])
  })

  it('says why a step is skipped: switched off, gate, weak name, already running, boost waits', () => {
    const g = buildRunSheet(
      facts({
        gate: { active: true, mode: 'block', product: 'Easy Anti-Cheat', risky: ['gamma', 'overlay'], skip: ['gamma', 'overlay'] },
        choice: { off: ['mic'], order: [] },
        boost: { enabled: true, auto: false, closeApps: 1, suspendApps: 0, raisePriority: false, powerPlan: 'none', activeNow: false },
        bypass: { profileName: 'Discord', stopFirst: false, state: 'running' }
      }),
      en
    )
    expect(step(g, 'gamma').outcome).toBe('skipped')
    expect(step(g, 'gamma').reason).toMatch(/Easy Anti-Cheat documents screen gamma as risky/)
    expect(step(g, 'overlay').outcome).toBe('skipped')
    expect(step(g, 'mic').outcome).toBe('switched-off')
    expect(step(g, 'mic').reason).toMatch(/switched this step off/)
    expect(step(g, 'boost').outcome).toBe('asks')
    expect(step(g, 'bypass').reason).toMatch(/already running/)
    expect(step(g, 'gate').outcome).toBe('runs')
    expect(g.note).toMatch(/blocks 2/)

    const w = buildRunSheet(facts({ weakReason: 'It is a generic launcher name.' }), en)
    expect(w.before.every((x) => x.outcome !== 'runs')).toBe(true)
    expect(step(w, 'gamma').reason).toMatch(/shared or generic program name/)
    expect(w.note).toMatch(/nothing below is applied/)
  })

  it('the gate leaves risky boost parts out but still runs the rest; with nothing left the step is skipped', () => {
    const partly = buildRunSheet(facts({ gate: { active: true, mode: 'block', product: 'BattlEye', risky: ['boost-priority'], skip: ['boost-priority'] } }), en)
    expect(step(partly, 'boost').outcome).toBe('runs')
    expect(step(partly, 'boost').reason).toMatch(/left out/)
    const none = buildRunSheet(
      facts({
        boost: { enabled: true, auto: true, closeApps: 0, suspendApps: 0, raisePriority: true, powerPlan: 'none', activeNow: false },
        gate: { active: true, mode: 'block', product: 'BattlEye', risky: ['boost-priority'], skip: ['boost-priority'] }
      }),
      en
    )
    expect(step(none, 'boost').outcome).toBe('skipped')
  })
})

describe('restore summary', () => {
  const rec = (steps: RunRecord['steps'], endedAt: string | null = '2026-10-15T10:00:00Z'): RunRecord => ({ gameId: 'g', gameName: 'Game', startedAt: '2026-10-15T09:00:00Z', endedAt, steps, problems: [] })
  it('counts restored and failed changes', () => {
    const ok = { applied: true, note: '', startFailed: false, undo: 'restored' as const }
    expect(summarizeRun(rec([{ id: 'gamma', ...ok }, { id: 'bypass', ...ok }, { id: 'mic', ...ok }, { id: 'overlay', ...ok }, { id: 'boost', ...ok }]), en).line).toBe('Restored 5 of 5 changes, 0 failed.')
    const s = summarizeRun(rec([{ id: 'gamma', ...ok }, { id: 'mic', ...ok, undo: 'failed' }, { id: 'boost', applied: false, note: 'x', startFailed: true, undo: 'none' }]), en)
    expect(s).toMatchObject({ changes: 2, restored: 1, failed: 2 })
    expect(summarizeRun(rec([]), en).line).toMatch(/Nothing was changed/)
    expect(summarizeRun(rec([{ id: 'gamma', ...ok, undo: 'pending' }], null), en).line).toMatch(/^Running: 1 change applied/)
  })
})

// ---- the real controller path ------------------------------------------------------------------------------

const noopScheduler: Scheduler = { setInterval: () => 1, clearInterval: () => undefined }

function setup(game: Partial<GameProfile>, o: { micExit?: string[]; order?: string[] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-conductor-'))
  dirs.push(dir)
  const store = DataStore.open(path.join(dir, 'data.json'), () => legacyDefaultData())
  const base = store.get().games[0]
  if (!base) throw new Error('no default game')
  const profile: GameProfile = {
    ...base,
    id: 'g1',
    name: 'Stand In',
    exe: 'StandIn.exe',
    presetId: null,
    bypassProfileId: null,
    gammaPreset: 'light',
    overlay: false,
    boost: { enabled: false, auto: false, closeApps: [], suspendApps: [], raisePriority: false, powerPlan: 'none', relaunchClosed: true },
    ...game
  }
  store.update((d) => upsertGame(d, profile))
  const calls: string[] = []
  const boostOps: BoostOps = {
    getProcessPaths: async () => new Map(),
    getPriority: (): PriorityLevel => 'normal',
    setPriority: async () => undefined,
    setPowerPlan: async () => undefined,
    closeProcess: async () => undefined,
    suspendProcess: () => undefined,
    resumeProcess: () => undefined,
    isAlive: () => true,
    launch: async () => undefined
  }
  const ui: ControllerUi = { notify: () => undefined, setOverlayVisible: () => undefined, statusChanged: () => undefined, navigate: () => undefined }
  const helper = new HelperConnection({
    safeMode: true,
    isInstalled: async () => false,
    listen: async () => {
      throw new Error('no')
    },
    writeSession: () => undefined,
    removeSession: () => undefined,
    runTask: async () => undefined,
    logPath: 'C:/test/helper.log'
  })
  let ramp = identityRamp()
  const gamma = new GammaController({ read: () => ramp, write: (r) => void (ramp = Uint16Array.from(r)) }, { load: () => null, save: () => undefined, clear: () => undefined })
  const bypass = {
    get status() {
      return { state: 'stopped', profileId: null, pid: null, startedAt: null, externalPids: [], autoStartedFor: null, message: null }
    },
    on: () => undefined,
    onSnapshot: () => undefined,
    onHelperClosed: () => undefined,
    onHelperEvent: () => undefined,
    start: async () => undefined,
    stop: async () => undefined
  } as unknown as BypassManager
  const conductor = new ConductorService(path.join(dir, 'conductor.json'))
  if (o.order) conductor.setChoice('g1', { order: o.order })
  let processes: ProcessInfo[] = []
  const ctl = new AppController({
    store,
    dataDir: dir,
    safeMode: true,
    helper,
    bypass,
    gamma,
    boostOps,
    ping: new PingMonitor({ ping: async () => 5, scheduler: noopScheduler }),
    listProcesses: async () => processes,
    listPowerPlans: async () => [],
    readDns: async () => [],
    scheduler: noopScheduler,
    ownPids: new Set(),
    conductor,
    audio: {
      hasPreset: () => true,
      gameStarted: async () => void calls.push('mic:start'),
      gameExited: async () => o.micExit ?? []
    },
    advanced: {
      recoverOnStartup: async () => undefined,
      gameStarted: async () => void calls.push('advanced:start'),
      gameExited: async () => [],
      shutdown: async () => [],
      autoInfo: () => ({ auto: true, tweaks: 1, tuned: false }),
      appliedFor: () => true
    },
    ui
  })
  const tick = async (procs: ProcessInfo[]): Promise<void> => {
    processes = procs
    await ctl.watcher.tick()
    await new Promise((r) => setTimeout(r, 0))
  }
  const proc = { name: 'StandIn.exe', pid: 77 } as ProcessInfo
  return { ctl, gamma, calls, conductor, tick, proc }
}

describe('the real start and exit', () => {
  it('the dry run matches what really ran, and the summary says everything was put back', async () => {
    const t = setup({})
    await t.ctl.init()
    const dry = t.ctl.runSheet('g1')
    expect(dry.before.filter((s) => s.outcome === 'runs').map((s) => s.id)).toEqual(['gamma', 'advanced', 'mic'])
    await t.tick([t.proc])
    expect(t.gamma.getStatus().active).toBe('light')
    expect(t.calls).toEqual(['advanced:start', 'mic:start'])
    expect(t.ctl.runSheet('g1').lastSummary).toMatch(/^Running: 3 changes applied/)
    await t.tick([])
    expect(t.gamma.getStatus().active).toBe('off')
    const last = t.conductor.last('g1')
    expect(last && summarizeRun(last, en).line).toBe('Restored 3 of 3 changes, 0 failed.')
  })

  it('a switched-off step does not run and the reason says so; the setting is kept', async () => {
    const t = setup({})
    t.conductor.setChoice('g1', { off: ['gamma', 'mic'] })
    await t.ctl.init()
    await t.tick([t.proc])
    expect(t.gamma.getStatus().active).toBe('off')
    expect(t.calls).toEqual(['advanced:start'])
    expect(t.ctl.runSheet('g1').before.find((s) => s.id === 'gamma')?.outcome).toBe('switched-off')
    await t.tick([])
    expect(summarizeRun(t.conductor.last('g1') as RunRecord, en).line).toBe('Restored 1 of 1 change, 0 failed.')
  })

  it('the movable steps run in the saved order', async () => {
    const t = setup({}, { order: ['mic', 'advanced'] })
    await t.ctl.init()
    await t.tick([t.proc])
    expect(t.calls).toEqual(['mic:start', 'advanced:start'])
  })

  it('a step that could not be put back is counted as failed', async () => {
    const t = setup({}, { micExit: ['microphone: device gone'] })
    await t.ctl.init()
    await t.tick([t.proc])
    await t.tick([])
    const last = t.conductor.last('g1') as RunRecord
    expect(summarizeRun(last, en).line).toBe('Restored 2 of 3 changes, 1 failed.')
    expect(last.problems).toEqual(['microphone: device gone'])
  })
})
