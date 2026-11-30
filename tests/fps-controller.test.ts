/**
 * The FPS capture lifecycle in the controller, with the admin helper faked: it starts when a game
 * from the list runs and the overlay is shown, follows a restart of the game, stops with the
 * overlay or the game, and every state without a number carries its reason.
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
import type { ProcessInfo } from '../src/main/processes/list'
import type { Scheduler } from '../src/main/processes/watcher'
import { DataStore } from '../src/main/store'
import { identityRamp } from '../src/shared/gamma-curve'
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
  setState(state: HelperState, message: string | null = null): void {
    this.status = { ...this.status, state, message }
    this.emit('status')
  }
  isConnected(): boolean {
    return this.status.state === 'connected'
  }
  async request(cmd: HelperCommand): Promise<unknown> {
    this.calls.push(cmd)
    if (cmd.type === 'fps.start' && this.failWith) throw this.failWith
    return cmd.type === 'fps.start' ? { pid: 1, exe: 'game.exe' } : { stopped: true }
  }
  connectedClient(): { request: (c: HelperCommand) => Promise<unknown> } | null {
    return this.isConnected() ? { request: (c) => this.request(c) } : null
  }
  async refresh(): Promise<void> {}
  event(e: HelperEvent): void {
    this.emit('event', e)
  }
}

function setup(): {
  ctl: AppController
  helper: FakeHelper
  exe: string
  setProcesses: (p: ProcessInfo[]) => void
  clock: { now: number }
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-fps-'))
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
    safeMode: false,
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
  return { ctl, helper, exe: game.exe, setProcesses: (p) => void (processes = p), clock }
}

async function tick(t: ReturnType<typeof setup>, pids: number[]): Promise<void> {
  t.setProcesses(pids.map((pid) => ({ name: t.exe, pid })))
  await t.ctl.watcher.tick()
  await new Promise((r) => setTimeout(r, 0))
}

const frames = (pid: number, n: number, ms = 10) => ({ type: 'fps.frames' as const, streams: [{ pid, swapChain: '0x1', frametimesMs: Array<number>(n).fill(ms) }] })

describe('FPS capture lifecycle', () => {
  it('says the game is missing while the overlay is shown and nothing runs', () => {
    const t = setup()
    t.ctl.setOverlay(true)
    const f = t.ctl.currentFps()
    expect(f.fps.value).toBeNull()
    expect(f.fps.unavailable).toMatch(/waiting for a game/)
    expect(t.helper.calls).toEqual([])
  })

  it('starts for the running game when the overlay is shown, and shows FPS and lows from the frames', async () => {
    const t = setup()
    await tick(t, [4321])
    expect(t.helper.calls).toEqual([]) // overlay is hidden: no capture
    t.ctl.setOverlay(true)
    await new Promise((r) => setTimeout(r, 0))
    expect(t.helper.calls).toEqual([{ type: 'fps.start', pid: 4321 }])
    expect(t.ctl.currentFps().fps.short).toBe('starting capture')
    t.helper.event(frames(4321, 150, 10))
    const f = t.ctl.currentFps()
    expect(f.fps.value).toBe(100)
    expect(f.low1.value).toBe(100)
    expect(f.low01.value).toBeNull()
    expect(f.low01.unavailable).toMatch(/needs 1000 frames/)
    expect(f.source).toBe(`${t.exe.toLowerCase()}, PID 4321`)
    expect(t.ctl.getStatus().overlay.fps).toBe('presentmon')
  })

  it('a restart of the game under a new PID keeps the same capture', async () => {
    const t = setup()
    t.ctl.setOverlay(true)
    await tick(t, [100])
    await tick(t, [200])
    expect(t.helper.calls.filter((c) => c.type === 'fps.start')).toHaveLength(1)
    t.helper.event(frames(100, 50))
    t.helper.event(frames(200, 120))
    expect(t.ctl.currentFps().source).toMatch(/PID 200$/) // the process that presents the most frames
  })

  it('stops when the game exits and when the overlay is hidden', async () => {
    const t = setup()
    t.ctl.setOverlay(true)
    await tick(t, [100])
    await tick(t, [])
    expect(t.helper.calls.map((c) => c.type)).toEqual(['fps.start', 'fps.stop'])
    expect(t.ctl.currentFps().fps.unavailable).toMatch(/waiting for a game/)
    await tick(t, [300])
    expect(t.helper.calls.filter((c) => c.type === 'fps.start')).toHaveLength(2)
    t.ctl.setOverlay(false)
    expect(t.helper.calls.at(-1)).toEqual({ type: 'fps.stop' })
    expect(t.ctl.currentFps().fps.unavailable).toMatch(/only runs while the overlay is shown/)
  })

  it('without the admin helper it says to set it up and asks nothing', async () => {
    const t = setup()
    t.helper.status = { ...t.helper.status, state: 'not-installed' }
    t.ctl.setOverlay(true)
    await tick(t, [100])
    expect(t.helper.calls).toEqual([])
    expect(t.ctl.currentFps().fps.unavailable).toMatch(/set up the admin helper first \(Settings\)/)
    expect(t.ctl.getStatus().overlay.fpsNote).toMatch(/set up the admin helper/)
  })

  it('a refused capture shows the helper reason and is not retried by itself', async () => {
    const t = setup()
    t.helper.failWith = new Error('The copy of PresentMon in the helper folder is not the PresentMon 2.6.0 this app was built with')
    t.ctl.setOverlay(true)
    await tick(t, [100])
    expect(t.ctl.currentFps().fps.unavailable).toMatch(/not the PresentMon 2\.6\.0/)
    t.helper.setState('connected')
    await new Promise((r) => setTimeout(r, 0))
    expect(t.helper.calls.filter((c) => c.type === 'fps.start')).toHaveLength(1)
    // A new game event is a new chance.
    t.helper.failWith = null
    await tick(t, [])
    await tick(t, [101])
    expect(t.helper.calls.filter((c) => c.type === 'fps.start')).toHaveLength(2)
    expect(t.ctl.currentFps().fps.unavailable).toMatch(/has not reported a frame yet|starting the frame capture/)
  })

  it('no frame after a few seconds says how long PresentMon has run without one (details: fps-diag-controller.test.ts)', async () => {
    const t = setup()
    t.ctl.setOverlay(true)
    await tick(t, [100])
    t.clock.now += 20_000
    const f = t.ctl.currentFps()
    expect(f.fps.short).toBe('no frames (20 s)')
    expect(f.fps.unavailable).toMatch(/running.*no present events yet.*in 20 s/)
  })

  it('PresentMon ending on its own is reported with its reason', async () => {
    const t = setup()
    t.ctl.setOverlay(true)
    await tick(t, [100])
    t.helper.event({ type: 'fps.exit', code: 1, reason: 'Access denied' })
    expect(t.ctl.currentFps().fps.unavailable).toMatch(/capture stopped \(exit code 1\): Access denied/)
  })

  it('frames that stop arriving read as stalled, not as the old number', async () => {
    const t = setup()
    t.ctl.setOverlay(true)
    await tick(t, [100])
    t.helper.event(frames(100, 100))
    expect(t.ctl.currentFps().fps.value).toBe(100)
    t.clock.now += 10_000
    const f = t.ctl.currentFps()
    expect(f.fps.value).toBeNull()
    expect(f.fps.unavailable).toMatch(/no new frames/)
  })

  it('the helper stopping drops the capture with a reason', async () => {
    const t = setup()
    t.ctl.setOverlay(true)
    await tick(t, [100])
    t.helper.status = { ...t.helper.status, state: 'installed', message: 'Helper stopped.' }
    t.helper.emit('status')
    expect(t.ctl.currentFps().fps.unavailable).toMatch(/helper stopped/)
  })
})
