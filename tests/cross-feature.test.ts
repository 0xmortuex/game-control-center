/**
 * Features used TOGETHER. One game starts with the legacy boost, the advanced boost, a gamma preset,
 * a crosshair, the overlay, a microphone preset and a different display refresh rate. Everything is
 * faked at the system edge; the controller, the services and their record files are real.
 *
 *  - a normal exit and a quit during the game put everything back;
 *  - a crash during the game (no exit, no shutdown) is repaired at the next start from the records
 *    each feature keeps: boost-session.json, boost2-session.json, display.json, gamma-restore.json
 *    and mic.json's app.gameRestore;
 *  - two games at once do not lose each other's restore information.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { GamePresets, type GamePresetsMic } from '../src/main/audio/game-presets'
import { AdvancedBoostService } from '../src/main/boost2/service'
import { BypassManager } from '../src/main/bypass/manager'
import { AppController, type ControllerUi, type CrosshairHooks } from '../src/main/controller'
import { DisplayService, MemoryDisplayBackend } from '../src/main/extras/display'
import { GammaController, type GammaRestoreFile } from '../src/main/gamma/controller'
import { HelperConnection } from '../src/main/helper/connection'
import { PingMonitor } from '../src/main/network/monitor'
import { SessionsService } from '../src/main/sessions/service'
import { DataStore, upsertGame } from '../src/main/store'
import { BOOST_SESSION_FILE } from '../src/shared/app'
import { BOOST2_SESSION_FILE } from '../src/shared/boost2'
import { identityRamp } from '../src/shared/gamma-curve'
import { applyMicPreset, MIC_DEFAULT_SETTINGS, type MicPresetName, type MicSettings } from '../src/shared/mic'
import type { BoostOps, PriorityLevel } from '../src/main/boost/executor'
import type { ProcessInfo } from '../src/main/processes/list'
import type { Scheduler } from '../src/main/processes/watcher'
import { FakeSystem } from './boost2-fakes'
import { legacyDefaultData } from './legacy-data'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})
const noopScheduler: Scheduler = { setInterval: () => 1, clearInterval: () => undefined }

/** Everything that outlives one run of the app: the PC itself. */
class World {
  readonly dir = (() => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-cross-'))
    dirs.push(d)
    return d
  })()
  readonly display = new MemoryDisplayBackend()
  ramp: Uint16Array = identityRamp()
  gammaFile: GammaRestoreFile | null = null
  readonly sys = new FakeSystem()
  micNow: MicSettings = { ...MIC_DEFAULT_SETTINGS }
  micKept: MicSettings | null = null // mic.json app.gameRestore
  micPresets: Record<string, MicPresetName> = {}
  readonly boostLog: string[] = []
  processes: ProcessInfo[] = []
  constructor() {
    this.sys.addProc({ pid: 300, name: 'cs2.exe' })
    this.sys.addProc({ pid: 301, name: 'cs2b.exe' })
  }
}

const boostOps = (w: World): BoostOps => ({
  getProcessPaths: async (pids) => new Map(pids.map((p) => [p, 'C:\\Discord\\Discord.exe'])),
  getPriority: (): PriorityLevel => 'normal',
  setPriority: async (pid, l) => void w.boostLog.push(`priority ${pid} ${l}`),
  setPowerPlan: async (g) => void w.boostLog.push(`plan ${g}`),
  closeProcess: async (pid) => void w.boostLog.push(`close ${pid}`),
  suspendProcess: (pid) => void w.boostLog.push(`suspend ${pid}`),
  resumeProcess: (pid) => void w.boostLog.push(`resume ${pid}`),
  isAlive: () => true,
  launch: async (p) => void w.boostLog.push(`launch ${p}`)
})

function boot(w: World, opts: { second?: boolean } = {}) {
  const store = DataStore.open(path.join(w.dir, 'data.json'), () => legacyDefaultData())
  const base = store.get().games[0]
  if (!base) throw new Error('no default game')
  store.update((d) => {
    let next = d
    for (const [id, exe] of [['cs2', 'cs2.exe'], ['cs2b', 'cs2b.exe']] as const) {
      next = upsertGame(next, {
        ...base,
        id,
        name: id.toUpperCase(),
        exe,
        bypassProfileId: null,
        gammaPreset: id === 'cs2' ? 'light' : 'off',
        overlay: id === 'cs2',
        boost: { ...base.boost, enabled: id === 'cs2', auto: true, closeApps: ['Discord.exe'], powerPlan: 'none', raisePriority: false }
      })
    }
    return next
  })
  const gamma = new GammaController(
    { read: () => w.ramp, write: (r) => void (w.ramp = Uint16Array.from(r)) },
    { load: () => w.gammaFile, save: (d) => void (w.gammaFile = d), clear: () => void (w.gammaFile = null) }
  )
  const display = new DisplayService({ filePath: path.join(w.dir, 'display.json'), safeMode: true, backend: w.display, log: () => undefined })
  const advanced = new AdvancedBoostService({
    dataDir: w.dir,
    ops: w.sys.ops(),
    reader: w.sys.reader(),
    games: () => [
      { id: 'cs2', name: 'CS2', exe: 'cs2.exe' },
      { id: 'cs2b', name: 'CS2B', exe: 'cs2b.exe' }
    ],
    ownPids: new Set(),
    runningPids: (id) => (id === 'cs2' ? [300] : [301]),
    helperConnected: () => true,
    changed: () => undefined
  })
  const mic: GamePresetsMic = {
    settings: () => w.micNow,
    gamePresets: () => w.micPresets,
    gameRestore: () => w.micKept,
    setPreset: async (name) => void (w.micNow = applyMicPreset(w.micNow, name)),
    restoreSettings: async (s) => void (w.micNow = s),
    keepRestore: (s) => void (w.micKept = s)
  }
  const audio = new GamePresets(mic)
  const crosshairLog: string[] = []
  const crosshair: CrosshairHooks = {
    gameStarted: (g) => void crosshairLog.push(`show ${g.id}`),
    gameExited: (g) => void crosshairLog.push(`hide ${g.id}`),
    status: () => ({ visible: false, source: null, presetName: null, gameName: null, displayLabel: null, displayHow: null, error: null }),
    shutdown: () => void crosshairLog.push('shutdown')
  }
  const overlay: boolean[] = []
  const ui: ControllerUi = { notify: () => undefined, setOverlayVisible: (v) => void overlay.push(v), statusChanged: () => undefined, navigate: () => undefined }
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
  const sessions = new SessionsService({
    filePath: path.join(w.dir, 'sessions.json'),
    safeMode: true,
    now: () => Date.parse('2026-10-14T10:00:00.000Z'),
    newId: (() => {
      let n = opts.second ? 100 : 0
      return () => `s-${n++}`
    })(),
    emit: () => undefined,
    chooseExportPath: async () => null
  })
  const ctl = new AppController({
    store,
    dataDir: w.dir,
    safeMode: true,
    helper,
    bypass: new BypassManager({ request: (async () => ({})) as never, profiles: () => ({ profiles: [], zapretDir: '' }) }),
    gamma,
    boostOps: boostOps(w),
    ping: new PingMonitor({ ping: async () => 5, scheduler: noopScheduler }),
    listProcesses: async () => w.processes,
    listPowerPlans: async () => [{ guid: '381b4222-f694-41f0-9685-ff5bb260df2e', name: 'Balanced', active: true }],
    readDns: async () => [],
    scheduler: noopScheduler,
    ownPids: new Set(),
    crosshair,
    sessions,
    advanced,
    display,
    audio: {
      gameStarted: async (g) => audio.gameStarted(g.id),
      gameExited: async (g) => audio.gameExited(g.id),
      recoverOnStartup: () => audio.recoverOnStartup()
    },
    ui
  })
  const tick = async (procs: ProcessInfo[]): Promise<void> => {
    w.processes = [{ name: 'Discord.exe', pid: 200 }, ...procs]
    await ctl.watcher.tick()
    await new Promise((r) => setTimeout(r, 0))
  }
  return { ctl, store, advanced, display, audio, sessions, gamma, crosshairLog, overlay, tick }
}

const CS2: ProcessInfo = { name: 'cs2.exe', pid: 300 }
const CS2B: ProcessInfo = { name: 'cs2b.exe', pid: 301 }

function arrange(w: World, t: ReturnType<typeof boot>): void {
  t.display.setGameHz('cs2', 144)
  t.advanced.setConfig('cs2', { tweaks: ['power.minProcessor'], auto: true })
  w.micPresets = { cs2: 'Loud' }
}

describe('one game with everything switched on', () => {
  it('applies every feature at start and puts every one back at exit', async () => {
    const w = new World()
    const t = boot(w)
    arrange(w, t)
    await t.ctl.init()
    await t.tick([CS2])

    expect(w.display.mode.refreshHz).toBe(144)
    expect(t.gamma.getStatus().active).toBe('light')
    expect(w.boostLog.some((l) => l.startsWith('close'))).toBe(true)
    expect(fs.existsSync(path.join(w.dir, BOOST_SESSION_FILE))).toBe(true)
    expect(fs.existsSync(path.join(w.dir, BOOST2_SESSION_FILE))).toBe(true)
    expect(w.micNow.preset).toBe('Loud')
    expect(w.micKept).not.toBeNull()
    expect(t.overlay).toEqual([true])
    expect(t.crosshairLog).toEqual(['show cs2'])
    expect(t.ctl.getStatus().lastError).toBeNull()

    await t.tick([])

    expect(w.display.mode.refreshHz).toBe(60)
    expect(t.gamma.getStatus().active).toBe('off')
    expect(w.boostLog.some((l) => l.startsWith('launch'))).toBe(true)
    expect(fs.existsSync(path.join(w.dir, BOOST_SESSION_FILE))).toBe(false)
    expect(fs.existsSync(path.join(w.dir, BOOST2_SESSION_FILE))).toBe(false)
    expect(w.micNow).toEqual(MIC_DEFAULT_SETTINGS)
    expect(w.micKept).toBeNull()
    expect(t.overlay).toEqual([true, false])
    expect(t.crosshairLog).toEqual(['show cs2', 'hide cs2'])
    expect(t.ctl.getStatus().lastError).toBeNull()
    expect(t.sessions.snapshot().sessions[0]?.restore).toBe('clean')
  })

  it('quitting the app during the game puts every feature back', async () => {
    const w = new World()
    const t = boot(w)
    arrange(w, t)
    await t.ctl.init()
    await t.tick([CS2])
    const problems = await t.ctl.shutdown()
    await t.audio.endAll() // app.ts: the audio hub ends with the app
    expect(problems).toEqual([])
    expect(w.display.mode.refreshHz).toBe(60)
    expect(t.gamma.getStatus().active).toBe('off')
    expect(fs.existsSync(path.join(w.dir, BOOST_SESSION_FILE))).toBe(false)
    expect(fs.existsSync(path.join(w.dir, BOOST2_SESSION_FILE))).toBe(false)
    expect(w.micNow).toEqual(MIC_DEFAULT_SETTINGS)
    expect(w.micKept).toBeNull()
  })

  it('a crash in the middle of the game is repaired at the next start, from every record', async () => {
    const w = new World()
    const first = boot(w)
    arrange(w, first)
    await first.ctl.init()
    await first.tick([CS2])
    // Everything is on, and the app dies here: no exit event, no shutdown.
    expect(w.display.mode.refreshHz).toBe(144)
    expect(w.gammaFile).not.toBeNull()
    expect(w.micKept).not.toBeNull()
    expect(fs.existsSync(path.join(w.dir, BOOST_SESSION_FILE))).toBe(true)
    expect(fs.existsSync(path.join(w.dir, BOOST2_SESSION_FILE))).toBe(true)

    w.processes = []
    const second = boot(w, { second: true })
    await second.ctl.init() // the audio recovery is part of init

    expect(w.display.mode.refreshHz).toBe(60)
    expect(second.gamma.getStatus().active).toBe('off')
    expect(w.gammaFile).toBeNull()
    expect(fs.existsSync(path.join(w.dir, BOOST_SESSION_FILE))).toBe(false)
    expect(fs.existsSync(path.join(w.dir, BOOST2_SESSION_FILE))).toBe(false)
    expect(w.micNow).toEqual(MIC_DEFAULT_SETTINGS)
    expect(w.micKept).toBeNull()
    expect(w.boostLog.some((l) => l.startsWith('launch'))).toBe(true)
    const rec = second.sessions.snapshot().sessions[0]
    expect(rec?.restore).toBe('recovered')
    // The recovery is complete: a THIRD start finds nothing left to do.
    const third = boot(w, { second: true })
    const beforeLog = w.boostLog.length
    await third.ctl.init()
    expect(w.boostLog.length).toBe(beforeLog)
    expect(w.display.mode.refreshHz).toBe(60)
  })

  it('a refresh rate that cannot be put back at the next start is REPORTED, and the rest is still repaired', async () => {
    const w = new World()
    const first = boot(w)
    arrange(w, first)
    await first.ctl.init()
    await first.tick([CS2])
    // The driver keeps the temporary mode and refuses an explicit change.
    w.display.stickyReset = true
    w.display.failSet = new Error('display driver is busy')
    w.processes = [] // the game is gone with the crash
    const second = boot(w, { second: true })
    await second.ctl.init()
    // Not only in the session history: the Dashboard's "last problem" says it.
    expect(second.ctl.getStatus().lastError).toMatch(/display driver is busy/)
    expect(second.gamma.getStatus().active).toBe('off')
    expect(fs.existsSync(path.join(w.dir, BOOST_SESSION_FILE))).toBe(false)
    expect(fs.existsSync(path.join(w.dir, BOOST2_SESSION_FILE))).toBe(false)
  })

  it('the app restarts while the game is STILL running: the microphone is not left on the game preset after the game exits', async () => {
    const w = new World()
    const first = boot(w)
    arrange(w, first)
    await first.ctl.init()
    await first.tick([CS2])
    expect(w.micNow.preset).toBe('Loud')
    // crash, and the app is started again while cs2.exe is still running
    const second = boot(w, { second: true })
    await second.ctl.init()
    await second.tick([CS2])
    await second.tick([]) // the game ends
    expect(w.micNow, 'the settings from before the game are back').toEqual(MIC_DEFAULT_SETTINGS)
    expect(w.micKept).toBeNull()
  })

  it('the watcher starts only after the audio recovery: the real earlier settings win even when the game keeps running', async () => {
    const w = new World()
    const first = boot(w)
    arrange(w, first)
    await first.ctl.init()
    await first.tick([CS2])
    const second = boot(w, { second: true })
    w.processes = [{ name: 'cs2.exe', pid: 300 }] // still running when the app comes back
    await second.ctl.init()
    expect(w.micKept, 'recovered inside init, before any game event').toBeNull()
    await second.tick([CS2])
    expect(w.micNow.preset).toBe('Loud') // the preset applies again for the running game
    await second.tick([])
    expect(w.micNow).toEqual(MIC_DEFAULT_SETTINGS)
    expect(w.micKept).toBeNull()
  })

  it('two games at once: the earlier microphone settings come back only when the last one exits', async () => {
    const w = new World()
    const t = boot(w)
    w.micPresets = { cs2: 'Loud', cs2b: 'Broadcast' }
    await t.ctl.init()
    await t.tick([CS2])
    expect(w.micNow.preset).toBe('Loud')
    await t.tick([CS2, CS2B])
    expect(w.micNow.preset).toBe('Broadcast')
    await t.tick([CS2B])
    expect(w.micNow.preset).toBe('Broadcast')
    expect(w.micKept).not.toBeNull()
    await t.tick([])
    expect(w.micNow).toEqual(MIC_DEFAULT_SETTINGS)
    expect(w.micKept).toBeNull()
  })
})
