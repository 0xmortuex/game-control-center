/**
 * The FPS capture state as the controller reports it, with a fake admin helper that sends the
 * same events the real one does (fps.frames, fps.stats, fps.log, fps.exit): each reason there is
 * for "no number", the capture log, and the Test FPS capture command with its blocked reasons.
 */
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AppController, type ControllerUi } from '../src/main/controller'
import { BypassManager } from '../src/main/bypass/manager'
import { GammaController } from '../src/main/gamma/controller'
import type { HelperConnection } from '../src/main/helper/connection'
import type { HelperCommand, HelperEvent } from '../src/main/helper/protocol'
import { PingMonitor } from '../src/main/network/monitor'
import { SensorReader, type SensorDeps } from '../src/main/overlay/sensors'
import type { ProcessInfo } from '../src/main/processes/list'
import type { Scheduler } from '../src/main/processes/watcher'
import { DataStore } from '../src/main/store'
import { identityRamp } from '../src/shared/gamma-curve'
import { EMPTY_CAPTURE_STATS, type FpsCaptureStats, type FpsTestRaw } from '../src/shared/fps-diag'
import type { HelperState, HelperStatus } from '../src/shared/types'
import { legacyDefaultData } from './legacy-data'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

const noopScheduler: Scheduler = { setInterval: () => 1, clearInterval: () => undefined }

class FakeHelper extends EventEmitter {
  status: HelperStatus = { state: 'connected', message: null, elevated: true, presentMon: null }
  calls: HelperCommand[] = []
  failWith: Error | null = null
  /** Moves the clock while fps.start is being answered (the helper verifying and copying PresentMon). */
  onStart: (() => void) | null = null
  testRaw: FpsTestRaw | null = null
  onTest: (() => Promise<void>) | null = null
  setState(state: HelperState, message: string | null = null): void {
    this.status = { ...this.status, state, message }
    this.emit('status')
  }
  isConnected(): boolean {
    return this.status.state === 'connected'
  }
  async request(cmd: HelperCommand): Promise<unknown> {
    this.calls.push(cmd)
    if (cmd.type === 'fps.start') {
      if (this.failWith) throw this.failWith
      this.onStart?.()
      return { pid: 31337, exe: 'Game.exe' }
    }
    if (cmd.type === 'fps.test') {
      await this.onTest?.()
      if (!this.testRaw) throw new Error('helper: no test result prepared')
      return this.testRaw
    }
    return { stopped: true }
  }
  connectedClient(): { request: (c: HelperCommand, timeoutMs?: number) => Promise<unknown> } | null {
    return this.isConnected() ? { request: (c) => this.request(c) } : null
  }
  async refresh(): Promise<void> {}
  event(e: HelperEvent): void {
    this.emit('event', e)
  }
}

function setup(safeMode = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-fpsdiag-'))
  dirs.push(dir)
  const store = DataStore.open(path.join(dir, 'data.json'), () => legacyDefaultData())
  // the default first game is Marvel Rivals, a protected game that delays the capture; these tests are about the capture itself
  store.update((d) => ({ ...d, games: d.games.map((g, i) => (i === 0 ? { ...g, exe: 'game.exe', presetId: 'custom' } : g)) }))
  const game = store.get().games[0]
  if (!game) throw new Error('no default game')
  let ramp = identityRamp()
  const gamma = new GammaController(
    { read: () => ramp, write: (r) => void (ramp = Uint16Array.from(r)) },
    { load: () => null, save: () => undefined, clear: () => undefined }
  )
  const helper = new FakeHelper()
  let processes: ProcessInfo[] = []
  const clock = { now: Date.UTC(2026, 9, 13, 12, 0, 0) }
  const ui: ControllerUi = { notify: () => undefined, setOverlayVisible: () => undefined, statusChanged: () => undefined, navigate: () => undefined }
  const ctl = new AppController({
    store,
    dataDir: dir,
    safeMode,
    helper: helper as unknown as HelperConnection,
    bypass: new BypassManager({ request: async () => ({}) as never, profiles: () => ({ profiles: store.get().bypassProfiles, zapretDir: store.get().settings.zapretDir }) }),
    gamma,
    boostOps: {} as never,
    ping: new PingMonitor({ ping: async () => 5, scheduler: noopScheduler }),
    listProcesses: async () => processes,
    listPowerPlans: async () => [],
    readDns: async () => [],
    scheduler: noopScheduler,
    ownPids: new Set(),
    ui,
    now: () => new Date(clock.now)
  })
  ctl.dataChanged()
  return { ctl, helper, exe: game.exe, setProcesses: (p: ProcessInfo[]) => void (processes = p), clock }
}

async function tick(t: ReturnType<typeof setup>, pids: number[]): Promise<void> {
  t.setProcesses(pids.map((pid) => ({ name: t.exe, pid })))
  await t.ctl.watcher.tick()
  await new Promise((r) => setTimeout(r, 0))
}

const stats = (over: Partial<FpsCaptureStats> = {}): FpsCaptureStats => ({ ...EMPTY_CAPTURE_STATS, ...over })

describe('FPS capture diagnosis', () => {
  it('counts the "no frames" time from the moment PresentMon started, not from the request', async () => {
    const t = setup()
    t.helper.onStart = () => void (t.clock.now += 10_000) // the helper spent 10 s verifying and copying PresentMon
    t.ctl.setOverlay(true)
    await tick(t, [100])
    expect(t.ctl.currentFps().fps.short).toBe('starting capture')
    expect(t.ctl.fpsDiagnosis().stage).toBe('starting')
    t.clock.now += 9000
    expect(t.ctl.currentFps().fps.short).toBe('no frames (9 s)')
    expect(t.ctl.fpsDiagnosis().stage).toBe('no-rows')
  })

  it('zero rows: says PresentMon is running and has reported nothing, with the bytes and header facts', async () => {
    const t = setup()
    t.ctl.setOverlay(true)
    await tick(t, [100])
    t.helper.event({ type: 'fps.stats', stats: stats({ headerSeen: true }) })
    t.clock.now += 15_000
    const d = t.ctl.fpsDiagnosis()
    expect(d.stage).toBe('no-rows')
    expect(d.headline).toMatch(/running.*no present events yet.*in 15 s/)
    expect(d.details).toContain('CSV header: received')
    expect(d.details).toContain('Frames received from any program: 0')
    expect(d.todo).toMatch(/Test FPS capture/)
    const f = t.ctl.currentFps()
    expect(f.fps.value).toBeNull()
    expect(f.fps.unavailable).toBe(d.headline)
  })

  it('frames from other programs only: lists the programs it saw', async () => {
    const t = setup()
    t.ctl.setOverlay(true)
    await tick(t, [100])
    t.helper.event({ type: 'fps.stats', stats: stats({ rows: 600, headerSeen: true, apps: [{ name: 'Launcher.exe', rows: 500 }, { name: 'Game-Win64-Shipping.exe', rows: 100 }] }) })
    t.clock.now += 12_000
    const d = t.ctl.fpsDiagnosis()
    expect(d.stage).toBe('no-match')
    expect(d.headline).toContain('Launcher.exe (500 rows), Game-Win64-Shipping.exe (100 rows)')
    expect(d.headline).toContain('none from Game.exe')
    expect(t.ctl.currentFps().fps.short).toBe('other programs only')
  })

  it('rows for the game with no usable frame time', async () => {
    const t = setup()
    t.ctl.setOverlay(true)
    await tick(t, [100])
    t.helper.event({ type: 'fps.stats', stats: stats({ rows: 30, matchedRows: 30, usableFrames: 0, headerSeen: true }) })
    t.clock.now += 12_000
    expect(t.ctl.fpsDiagnosis().stage).toBe('no-usable')
    expect(t.ctl.currentFps().fps.short).toBe('frame times unreadable')
  })

  it('working: numbers, and the diagnosis says so with the counts', async () => {
    const t = setup()
    t.ctl.setOverlay(true)
    await tick(t, [100])
    t.helper.event({ type: 'fps.stats', stats: stats({ rows: 120, matchedRows: 100, usableFrames: 100, headerSeen: true }) })
    t.helper.event({ type: 'fps.frames', streams: [{ pid: 100, swapChain: '0x1', frametimesMs: Array<number>(120).fill(10) }] })
    const d = t.ctl.fpsDiagnosis()
    expect(d.stage).toBe('ok')
    expect(d.headline).toBe('FPS: 100 from Game.exe.')
    expect(d.details).toContain('Rows received from all programs: 120, for the game: 100')
  })

  it('frames that stop arriving: stalled, not "no frames"', async () => {
    const t = setup()
    t.ctl.setOverlay(true)
    await tick(t, [100])
    t.helper.event({ type: 'fps.stats', stats: stats({ rows: 120, matchedRows: 100, usableFrames: 100, headerSeen: true }) })
    t.helper.event({ type: 'fps.frames', streams: [{ pid: 100, swapChain: '0x1', frametimesMs: Array<number>(100).fill(10) }] })
    t.clock.now += 10_000
    expect(t.ctl.fpsDiagnosis().stage).toBe('stalled')
  })

  it('PresentMon exiting: the exit code and its last words are on the overlay text and the diagnosis', async () => {
    const t = setup()
    t.ctl.setOverlay(true)
    await tick(t, [100])
    t.helper.event({ type: 'fps.exit', code: 5, reason: 'error: failed to start trace session: 5' })
    const f = t.ctl.currentFps()
    expect(f.fps.short).toBe('PresentMon exited (5)')
    expect(f.fps.unavailable).toBe('FPS: the capture stopped (exit code 5): error: failed to start trace session: 5')
    const d = t.ctl.fpsDiagnosis()
    expect(d.stage).toBe('exited')
    expect(d.todo).toMatch(/capture log/)
  })

  it('a start the helper refused: launch-failed with the helper reason', async () => {
    const t = setup()
    t.helper.failWith = new Error('helper: PresentMon is signed by "nobody", not by Intel Corporation, so the helper will not run it.')
    t.ctl.setOverlay(true)
    await tick(t, [100])
    const d = t.ctl.fpsDiagnosis()
    expect(d.stage).toBe('launch-failed')
    expect(d.headline).toMatch(/not by Intel Corporation/)
    expect(d.todo).toMatch(/Doctor/)
  })

  it('names the stage when nothing runs: overlay hidden, no game', async () => {
    const t = setup()
    expect(t.ctl.fpsDiagnosis().stage).toBe('hidden')
    t.ctl.setOverlay(true)
    expect(t.ctl.fpsDiagnosis().stage).toBe('no-game')
    expect(t.ctl.fpsDiagnosis().todo).toMatch(/Start a game/)
  })
})

describe('capture log', () => {
  it('collects the app steps and the helper lines, oldest first', async () => {
    const t = setup()
    t.ctl.setOverlay(true)
    await tick(t, [100])
    t.helper.event({ type: 'fps.log', line: 'helper: starting PresentMon-2.6.0-b2a706bc6ad4.exe --output_stdout' })
    t.helper.event({ type: 'fps.log', line: 'CSV header received: 20 columns, frame time column "FrameTime"' })
    const log = t.ctl.fpsDiagState().log
    expect(log[0]).toMatch(/^12:00:00 app: capture requested for /)
    expect(log[1]).toBe('12:00:00 app: helper started PresentMon (PID 31337) for Game.exe')
    expect(log.at(-1)).toBe('12:00:00 CSV header received: 20 columns, frame time column "FrameTime"')
  })

  it('keeps at most 200 lines', () => {
    const t = setup()
    for (let i = 0; i < 300; i++) t.helper.event({ type: 'fps.log', line: `line ${i}` })
    const log = t.ctl.fpsDiagState().log
    expect(log).toHaveLength(200)
    expect(log.at(-1)).toMatch(/line 299$/)
  })
})

describe('Test FPS capture', () => {
  const raw = (over: Partial<FpsTestRaw> = {}): FpsTestRaw => ({
    exe: 'Game.exe',
    targetPid: 100,
    seconds: 5,
    spawned: true,
    startError: null,
    endedEarly: false,
    exitCode: null,
    stderr: [],
    preamble: [],
    stats: stats({ rows: 310, matchedRows: 300, usableFrames: 300, headerSeen: true, apps: [{ name: 'Game.exe', rows: 300 }] }),
    avgFps: 60,
    ...over
  })

  it('is disabled with a reason when no game is running', () => {
    const t = setup()
    const s = t.ctl.fpsDiagState().test
    expect(s.allowed).toBe(false)
    expect(s.reason).toMatch(/No game from your list is running/)
  })

  it('is disabled with a reason when the helper is not connected, not set up, or in safe mode', async () => {
    const t = setup()
    await tick(t, [100])
    t.helper.setState('installed')
    expect(t.ctl.fpsDiagState().test).toEqual({ allowed: false, reason: 'The admin helper is not connected (installed).' })
    t.helper.setState('not-installed')
    expect(t.ctl.fpsDiagState().test.reason).toMatch(/not set up/)
    const s = setup(true)
    expect(s.ctl.fpsDiagState().test.reason).toMatch(/Safe mode/)
  })

  it('asks the helper for a test of the running game and shapes the result', async () => {
    const t = setup()
    await tick(t, [100])
    expect(t.ctl.fpsDiagState().test).toEqual({ allowed: true, reason: null })
    t.helper.testRaw = raw()
    const r = await t.ctl.testFpsCapture()
    expect(t.helper.calls.at(-1)).toEqual({ type: 'fps.test', pid: 100 })
    expect(r.verdict).toBe('ok')
    expect(r).toMatchObject({ started: true, rows: 310, frames: 300, avgFps: 60, exitCode: null, exe: 'Game.exe' })
    expect(t.ctl.fpsDiagState().log.at(-1)).toMatch(/app: test result: ok: FPS capture works/)
  })

  it('reports "frames, but not from the game" with the programs it saw', async () => {
    const t = setup()
    await tick(t, [100])
    t.helper.testRaw = raw({ stats: stats({ rows: 200, headerSeen: true, apps: [{ name: 'Shipping.exe', rows: 200 }] }), avgFps: null })
    const r = await t.ctl.testFpsCapture()
    expect(r.verdict).toBe('no-match')
    expect(r.apps).toEqual([{ name: 'Shipping.exe', rows: 200 }])
  })

  it('a game that closed while the test ran is not blamed on capture', async () => {
    const t = setup()
    await tick(t, [100])
    t.helper.testRaw = raw({ stats: stats(), avgFps: null })
    t.helper.onTest = async () => {
      t.setProcesses([])
      await t.ctl.watcher.tick()
    }
    const r = await t.ctl.testFpsCapture()
    expect(r.verdict).toBe('game-exited')
  })

  it('refuses to run (and says why) when it is blocked', async () => {
    const t = setup()
    await expect(t.ctl.testFpsCapture()).rejects.toThrow(/No game from your list is running/)
    expect(t.helper.calls).toEqual([])
  })

  it('a helper failure is raised and logged', async () => {
    const t = setup()
    await tick(t, [100])
    await expect(t.ctl.testFpsCapture()).rejects.toThrow(/no test result prepared/)
    expect(t.ctl.fpsDiagState().log.at(-1)).toMatch(/app: test could not run: helper: no test result prepared/)
  })
})

describe('CPU load above 100', () => {
  function deps(raw: number | null, capped: number | null): SensorDeps {
    return {
      cpu: { start: () => undefined, stop: () => undefined, read: () => capped, readRaw: () => raw, failure: null },
      gpu: { tick: () => undefined, stop: () => undefined, read: () => 10, failure: null, hasNoEngines: false },
      hasNvidia: false,
      legacyCpuLoad: () => Promise.resolve(0),
      nvidiaSmi: () => Promise.reject(new Error('no nvidia')),
      lhmPresent: () => Promise.resolve(false),
      lhmSensors: () => Promise.resolve([]),
      now: () => 0,
      onProblem: () => undefined
    }
  }

  it('shows the capped value and keeps the uncapped reading as a note', async () => {
    const r = await new SensorReader(deps(118, 100)).read()
    expect(r.cpuLoad.value).toBe(100)
    expect(r.cpuLoad.note).toMatch(/reads 118%.*shown capped at 100/)
  })

  it('adds no note at or below 100', async () => {
    const r = await new SensorReader(deps(87, 87)).read()
    expect(r.cpuLoad).toEqual({ value: 87, unavailable: null })
  })
})
