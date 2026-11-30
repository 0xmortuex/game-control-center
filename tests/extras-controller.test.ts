/**
 * The controller feeding the extras: the per-game refresh rate (applied at start, put back at exit,
 * quit and the next start after a crash), the frame summary on the session record, and the events
 * that reach the notification centre.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AppController, type ControllerUi } from '../src/main/controller'
import { BypassManager } from '../src/main/bypass/manager'
import { DisplayService, MemoryDisplayBackend } from '../src/main/extras/display'
import { FrameCollector } from '../src/main/extras/frames'
import { GammaController } from '../src/main/gamma/controller'
import { HelperConnection } from '../src/main/helper/connection'
import { PingMonitor } from '../src/main/network/monitor'
import { SessionsService } from '../src/main/sessions/service'
import { DataStore, upsertGame } from '../src/main/store'
import { identityRamp } from '../src/shared/gamma-curve'
import type { NoticeKind } from '../src/shared/extras'
import type { BoostOps, PriorityLevel } from '../src/main/boost/executor'
import type { ProcessInfo } from '../src/main/processes/list'
import type { Scheduler } from '../src/main/processes/watcher'
import { legacyDefaultData } from './legacy-data'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})
const noopScheduler: Scheduler = { setInterval: () => 1, clearInterval: () => undefined }

function setup(opts: { dir?: string; backend?: MemoryDisplayBackend; frames?: FrameCollector } = {}) {
  const dir = opts.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-extractl-'))
  if (!opts.dir) dirs.push(dir)
  const store = DataStore.open(path.join(dir, 'data.json'), () => legacyDefaultData())
  const base = store.get().games[0]
  if (!base) throw new Error('no default game')
  store.update((d) => upsertGame(d, { ...base, id: 'cs2', name: 'Counter-Strike 2', exe: 'cs2.exe', bypassProfileId: null, gammaPreset: 'off', overlay: false, boost: { ...base.boost, enabled: false } }))
  let now = Date.parse('2026-10-13T18:00:00.000Z')
  let seq = 0
  let processes: ProcessInfo[] = []
  const notices: { kind: NoticeKind; title: string; body: string }[] = []
  const errors: string[] = []
  const backend = opts.backend ?? new MemoryDisplayBackend()
  const display = new DisplayService({ filePath: path.join(dir, 'display.json'), safeMode: true, backend, log: () => undefined })
  const frames = opts.frames ?? new FrameCollector()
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
  const sessions = new SessionsService({
    filePath: path.join(dir, 'sessions.json'),
    safeMode: true,
    now: () => now,
    newId: () => `s-${seq++}`,
    emit: () => undefined,
    chooseExportPath: async () => null
  })
  const ctl = new AppController({
    store,
    dataDir: dir,
    safeMode: true,
    helper,
    bypass: new BypassManager({ request: (async () => ({})) as never, profiles: () => ({ profiles: [], zapretDir: '' }) }),
    gamma,
    boostOps,
    ping: new PingMonitor({ ping: async () => 5, scheduler: noopScheduler }),
    listProcesses: async () => processes,
    listPowerPlans: async () => [],
    readDns: async () => [],
    scheduler: noopScheduler,
    ownPids: new Set(),
    sessions,
    frames,
    display,
    notices: (kind, title, body) => notices.push({ kind, title, body }),
    ui,
    now: () => new Date(now)
  })
  const tick = async (procs: ProcessInfo[]): Promise<void> => {
    processes = procs
    await ctl.watcher.tick()
    await new Promise((r) => setTimeout(r, 0))
  }
  void errors
  return { ctl, display, backend, frames, sessions, notices, dir, tick, advance: (ms: number) => void (now += ms), cs2: { name: 'cs2.exe', pid: 300 } as ProcessInfo }
}

describe('refresh rate with a game', () => {
  it('switches when the game starts and puts the earlier rate back when it exits', async () => {
    const t = setup()
    t.display.setGameHz('cs2', 144)
    await t.ctl.init()
    await t.tick([t.cs2])
    expect(t.backend.mode.refreshHz).toBe(144)
    await t.tick([])
    expect(t.backend.mode.refreshHz).toBe(60)
    expect(t.display.state().active).toBeNull()
  })

  it('a refused change is reported and the game still counts as played', async () => {
    const backend = new MemoryDisplayBackend()
    backend.failSet = new Error('display change code -2')
    const t = setup({ backend })
    t.display.setGameHz('cs2', 144)
    await t.ctl.init()
    await t.tick([t.cs2])
    expect(t.ctl.getStatus().lastError).toMatch(/Display refresh rate for Counter-Strike 2: display change code -2/)
    expect(t.sessions.snapshot().active).toHaveLength(1)
    expect(t.notices.some((n) => n.kind === 'problem' && /display change code -2/.test(n.body))).toBe(true)
  })

  it('quitting while the game runs puts the rate back', async () => {
    const t = setup()
    t.display.setGameHz('cs2', 165)
    await t.ctl.init()
    await t.tick([t.cs2])
    expect(t.backend.mode.refreshHz).toBe(165)
    const problems = await t.ctl.shutdown()
    expect(problems).toEqual([])
    expect(t.backend.mode.refreshHz).toBe(60)
  })

  it('the next start after a crash puts the rate back and notes it in the history', async () => {
    const backend = new MemoryDisplayBackend()
    const first = setup({ backend })
    first.display.setGameHz('cs2', 144)
    await first.ctl.init()
    await first.tick([first.cs2])
    expect(backend.mode.refreshHz).toBe(144)
    // crash: no exit, no shutdown. The next run opens the same folder.
    const second = setup({ dir: first.dir, backend })
    await second.ctl.init()
    expect(backend.mode.refreshHz).toBe(60)
    const rec = second.sessions.snapshot().sessions[0]
    expect(rec?.restore).toBe('recovered')
    expect(rec?.notes.join(' ')).toMatch(/refresh rate was put back to 60 Hz/)
  })
})

describe('the session summary', () => {
  it('the finished record carries the frame summary of that run', async () => {
    const t = setup()
    await t.ctl.init()
    await t.tick([t.cs2])
    t.frames.onFrames('cs2.exe', [{ pid: 300, swapChain: 'sc', frametimesMs: Array.from({ length: 400 }, () => 8) }])
    t.advance(30 * 60_000)
    await t.tick([])
    const rec = t.sessions.snapshot().sessions[0]
    expect(rec?.summary).toMatchObject({ frames: 400, spikes: 0 })
    expect(rec?.summary?.avgFps).toBeCloseTo(125, 0)
    expect(rec?.summary?.low1Fps).not.toBeNull()
  })

  it('has no summary when no frames were captured', async () => {
    const t = setup()
    await t.ctl.init()
    await t.tick([t.cs2])
    await t.tick([])
    expect(t.sessions.snapshot().sessions[0]?.summary).toBeNull()
  })

  it('a game left running at quit still gets its summary', async () => {
    const t = setup()
    await t.ctl.init()
    await t.tick([t.cs2])
    t.frames.onFrames('cs2.exe', [{ pid: 300, swapChain: 'sc', frametimesMs: Array.from({ length: 200 }, () => 16.7) }])
    await t.ctl.shutdown()
    expect(t.sessions.snapshot().sessions[0]?.summary?.frames).toBe(200)
  })
})

describe('the notification centre hears the controller', () => {
  it('records background problems through reportError', () => {
    const t = setup()
    t.ctl.reportError('Overlay sensors: typeperf died')
    expect(t.notices).toEqual([{ kind: 'problem', title: 'Something went wrong in the background', body: 'Overlay sensors: typeperf died' }])
  })

  it('records a restore that was not clean', async () => {
    const backend = new MemoryDisplayBackend()
    const t = setup({ backend })
    t.display.setGameHz('cs2', 144)
    await t.ctl.init()
    await t.tick([t.cs2])
    backend.stickyReset = true
    backend.failSet = new Error('driver busy')
    await t.tick([])
    const restore = t.notices.find((n) => n.kind === 'restore')
    expect(restore?.title).toMatch(/Not everything was put back after Counter-Strike 2/)
    expect(restore?.body).toMatch(/driver busy/)
  })
})
