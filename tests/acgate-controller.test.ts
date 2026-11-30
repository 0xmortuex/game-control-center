/** Game start with the anti-cheat gate: what is skipped, what is recorded, and that the game is never held back. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AppController, type ControllerUi } from '../src/main/controller'
import { GammaController } from '../src/main/gamma/controller'
import { HelperConnection } from '../src/main/helper/connection'
import { PingMonitor } from '../src/main/network/monitor'
import { SessionsService } from '../src/main/sessions/service'
import { DataStore, upsertGame } from '../src/main/store'
import { identityRamp } from '../src/shared/gamma-curve'
import { loadPresets } from '../src/main/library/presets'
import { AcGateService, loadAcTable } from '../src/main/acgate/service'
import type { BoostOps, PriorityLevel } from '../src/main/boost/executor'
import type { BypassManager } from '../src/main/bypass/manager'
import type { ProcessInfo } from '../src/main/processes/list'
import type { Scheduler } from '../src/main/processes/watcher'
import type { GameProfile } from '../src/shared/schemas'
import type { DriverFacts } from '../src/shared/acgate'
import { legacyDefaultData } from './legacy-data'

const RES = path.join(__dirname, '..', 'resources')
const table = loadAcTable(RES)
const presets = loadPresets(path.join(RES, 'game-presets')).presets
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})
const noopScheduler: Scheduler = { setInterval: () => 1, clearInterval: () => undefined }
const cleanFacts: DriverFacts = { drivers: [], processes: [], testSigning: 'off', testSigningWhy: null, secureBoot: 'on', secureBootWhy: null, blocklist: 'on', blocklistWhy: null }

function setup(game: Partial<GameProfile>, opts: { bypassRunning?: boolean; facts?: DriverFacts } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-acgate-'))
  dirs.push(dir)
  const store = DataStore.open(path.join(dir, 'data.json'), () => legacyDefaultData())
  const base = store.get().games[0]
  if (!base) throw new Error('no default game')
  const profile: GameProfile = {
    ...base,
    id: 'pioneer',
    name: 'Arc Raiders',
    exe: 'PioneerGame.exe',
    presetId: 'arc-raiders',
    bypassProfileId: null,
    gammaPreset: 'light',
    overlay: false,
    boost: { enabled: true, auto: true, closeApps: [], suspendApps: [], raisePriority: true, powerPlan: 'none', relaunchClosed: true },
    ...game
  }
  store.update((d) => upsertGame(d, profile))
  let processes: ProcessInfo[] = []
  const priorityCalls: number[][] = []
  const notes: { title: string; body: string; onClick?: () => void }[] = []
  const boostOps: BoostOps = {
    getProcessPaths: async () => new Map(),
    getPriority: (): PriorityLevel => 'normal',
    setPriority: async (pid) => void priorityCalls.push([pid]),
    setPowerPlan: async () => undefined,
    closeProcess: async () => undefined,
    suspendProcess: () => undefined,
    resumeProcess: () => undefined,
    isAlive: () => true,
    launch: async () => undefined
  }
  const ui: ControllerUi = {
    notify: (title, body, onClick) => void notes.push({ title, body, ...(onClick ? { onClick } : {}) }),
    setOverlayVisible: () => undefined,
    statusChanged: () => undefined,
    navigate: () => undefined
  }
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
  const bypassCalls: string[] = []
  let bypassState: 'running' | 'stopped' = opts.bypassRunning ? 'running' : 'stopped'
  const bypass = {
    get status() {
      return { state: bypassState, profileId: null, pid: null, startedAt: null, externalPids: [], autoStartedFor: null, message: null }
    },
    on: () => undefined,
    onSnapshot: () => undefined,
    onHelperClosed: () => undefined,
    onHelperEvent: () => undefined,
    start: async () => void bypassCalls.push('start'),
    stop: async () => {
      bypassCalls.push('stop')
      bypassState = 'stopped'
    }
  } as unknown as BypassManager
  const sessions = new SessionsService({
    filePath: path.join(dir, 'sessions.json'),
    safeMode: true,
    now: () => Date.parse('2026-10-14T10:00:00Z'),
    newId: () => 's-1',
    emit: () => undefined,
    chooseExportPath: async () => null
  })
  const gate = new AcGateService({ table, presets: () => presets, readFacts: async () => opts.facts ?? cleanFacts })
  const advancedCalls: string[] = []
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
    sessions,
    acgate: gate,
    advanced: {
      recoverOnStartup: async () => undefined,
      gameStarted: async () => void advancedCalls.push('started'),
      gameExited: async () => [],
      shutdown: async () => [],
      hasProcessTweaks: () => true,
      setGateSkip: (id, on) => void advancedCalls.push(`skip:${id}:${on}`)
    },
    ui
  })
  const tick = async (procs: ProcessInfo[]): Promise<void> => {
    processes = procs
    await ctl.watcher.tick()
    await new Promise((r) => setTimeout(r, 0))
  }
  const game_: ProcessInfo = { name: 'PioneerGame.exe', pid: 4242 } as ProcessInfo
  return { ctl, gamma, notes, priorityCalls, bypassCalls, advancedCalls, sessions, gate, tick, game: game_ }
}

describe('game start with the anti-cheat gate', () => {
  it('block: documented-risky actions are skipped, the rest still runs, the game is counted, the record says so', async () => {
    const t = setup({ antiCheatGate: 'block' })
    await t.ctl.init()
    await t.tick([t.game])
    expect(t.gamma.getStatus().active).toBe('off')
    expect(t.priorityCalls).toEqual([])
    expect(t.advancedCalls).toContain('skip:pioneer:true')
    expect(t.notes.some((n) => /risky actions were skipped/.test(n.title) && /screen gamma/.test(n.body))).toBe(true)
    expect(t.sessions.snapshot().active).toHaveLength(1)
    await t.tick([])
    const rec = t.sessions.snapshot().sessions[0]
    expect(rec?.notes.join(' ')).toMatch(/Anti-cheat gate: .*skipped .*screen gamma/)
    expect(t.gate.skipped('pioneer').size).toBe(0)
  })

  it('warn: everything still runs, a notice offers the skip, and one click puts the risky actions back', async () => {
    const t = setup({ antiCheatGate: 'warn' })
    await t.ctl.init()
    await t.tick([t.game])
    expect(t.gamma.getStatus().active).toBe('light')
    const warn = t.notes.find((n) => /documents some of what is switched on/.test(n.title))
    expect(warn?.onClick).toBeTypeOf('function')
    const skipped = await t.ctl.skipRiskyThisSession('pioneer')
    expect(skipped).toEqual(expect.arrayContaining(['gamma', 'boost-priority']))
    expect(t.gamma.getStatus().active).toBe('off')
    expect(t.gate.skipped('pioneer').has('gamma')).toBe(true)
    // a manual boost preview now leaves the priority out
    const plan = await t.ctl.previewBoost('pioneer')
    expect(plan.priority).toBeNull()
    expect(plan.warnings.join(' ')).toMatch(/Left out for this session/)
  })

  it('off: nothing is looked at, nothing is said', async () => {
    const t = setup({ antiCheatGate: 'off' })
    await t.ctl.init()
    await t.tick([t.game])
    expect(t.gamma.getStatus().active).toBe('light')
    expect(t.notes.some((n) => /anti-cheat|risky/i.test(n.title))).toBe(false)
  })

  it('the default (no choice stored) behaves as warn', async () => {
    const t = setup({})
    await t.ctl.init()
    await t.tick([t.game])
    expect(t.gamma.getStatus().active).toBe('light')
    expect(t.notes.some((n) => /documents some of what is switched on/.test(n.title))).toBe(true)
  })

  it('a game with no kernel anti-cheat is not gated even in block mode', async () => {
    const t = setup({ antiCheatGate: 'block', presetId: 'among-us', exe: 'Among Us.exe', name: 'Among Us' })
    await t.ctl.init()
    await t.tick([{ name: 'Among Us.exe', pid: 7 } as ProcessInfo])
    expect(t.gamma.getStatus().active).toBe('light')
    expect(t.notes.some((n) => /risky/i.test(n.title))).toBe(false)
  })

  it('"stop the bypass before this game" uses the bypass stop path and does not start it again', async () => {
    const t = setup({ stopBypassBeforeGame: true, antiCheatGate: 'off' }, { bypassRunning: true })
    await t.ctl.init()
    await t.tick([t.game])
    expect(t.bypassCalls).toEqual(['stop'])
    expect(t.notes.some((n) => /bypass was stopped/i.test(n.title))).toBe(true)
  })

  it('the driver scan runs at start and says what it found', async () => {
    const facts: DriverFacts = { ...cleanFacts, drivers: [{ name: 'dbk64', path: null, state: 'Running' }] }
    const t = setup({ antiCheatGate: 'warn' }, { facts })
    await t.ctl.init()
    await t.tick([t.game])
    await new Promise((r) => setTimeout(r, 10))
    expect(t.notes.some((n) => /drivers and settings worth a look/.test(n.title) && /Cheat Engine/.test(n.body))).toBe(true)
  })
})

describe('protected games (the Marvel Rivals error 220 report)', () => {
  const marvel = { id: 'marvel', name: 'Marvel Rivals', exe: 'Marvel.exe', presetId: 'marvel-rivals', gammaPreset: 'off' as const }
  const marvelProc = { name: 'Marvel.exe', pid: 5151 } as ProcessInfo

  it('even with the gate off, no priority or process tweak is applied and no bypass is started', async () => {
    const t = setup({ ...marvel, antiCheatGate: 'off' })
    await t.ctl.init()
    await t.tick([marvelProc])
    expect(t.priorityCalls).toEqual([])
    expect(t.bypassCalls).toEqual([])
    expect(t.advancedCalls).toContain('skip:marvel:true')
    expect(t.gate.skipped('marvel').has('boost-priority')).toBe(true)
    // the session record says what was left alone
    await t.tick([])
    expect(t.sessions.snapshot().sessions[0]?.notes.join(' ')).toMatch(/Protected game: Marvel Rivals/)
    expect(t.gate.skipped('marvel').size).toBe(0)
  })

  it('the bypass is refused while it runs, with the reason, and allowed again after the game exits', async () => {
    const t = setup({ ...marvel, antiCheatGate: 'off' })
    await t.ctl.init()
    expect(t.ctl.protectedBypassBlock('start')).toBeNull()
    await t.tick([marvelProc])
    expect(t.ctl.protectedBypassBlock('start')).toMatch(/Marvel Rivals is running.*does not start the bypass/)
    expect(t.ctl.protectedBypassBlock('stop')).toMatch(/does not stop the bypass/)
    await t.tick([])
    expect(t.ctl.protectedBypassBlock('start')).toBeNull()
  })

  it('a protected game that asked for the bypass itself (Roblox) keeps it', async () => {
    const t = setup({ id: 'roblox', name: 'Roblox', exe: 'RobloxPlayerBeta.exe', presetId: 'roblox', bypassProfileId: 'roblox', gammaPreset: 'off', antiCheatGate: 'off' })
    await t.ctl.init()
    await t.tick([{ name: 'RobloxPlayerBeta.exe', pid: 6161 } as ProcessInfo])
    expect(t.ctl.protectedBypassBlock('start')).toBeNull()
    expect(t.bypassCalls).toEqual(['start'])
    expect(t.priorityCalls).toEqual([])
  })

  it('a game that is not protected keeps every feature', async () => {
    const t = setup({ antiCheatGate: 'off', presetId: 'among-us', exe: 'Among Us.exe', name: 'Among Us' })
    await t.ctl.init()
    await t.tick([{ name: 'Among Us.exe', pid: 7 } as ProcessInfo])
    expect(t.ctl.protectedBypassBlock('start')).toBeNull()
    expect(t.gate.skipped('pioneer').has('boost-priority')).toBe(false)
  })
})
