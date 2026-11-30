/**
 * Which running game the FPS capture belongs to (foreground, last foreground, visible window, list
 * order, hysteresis, re-target from frames of another game), the overlay window keeper (re-assert
 * on a timer, on focus changes, display of the game, real state line) and the process list that no
 * longer starts tasklist.exe.
 */
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppController, type ControllerUi } from '../src/main/controller'
import { BypassManager } from '../src/main/bypass/manager'
import { GammaController } from '../src/main/gamma/controller'
import type { HelperConnection } from '../src/main/helper/connection'
import type { HelperCommand, HelperEvent } from '../src/main/helper/protocol'
import { PingMonitor } from '../src/main/network/monitor'
import { FpsTargetChooser, RETARGET_HOLD_MS, runningGameAmong, type TargetProbe } from '../src/main/overlay/fps-target'
import { KEEP_INTERVAL_MS, OverlayKeeper, type KeeperDeps, type KeeperDisplay, type KeeperWindow, type PixelRect } from '../src/main/overlay/overlay-keeper'
import type { ProcessInfo } from '../src/main/processes/list'
import type { Scheduler } from '../src/main/processes/watcher'
import { DataStore } from '../src/main/store'
import { identityRamp } from '../src/shared/gamma-curve'
import type { HelperStatus } from '../src/shared/types'
import { legacyDefaultData } from './legacy-data'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

describe('FpsTargetChooser', () => {
  const marvel = { exe: 'Marvel-Win64-Shipping.exe', pids: [7420] }
  const roblox = { exe: 'RobloxPlayerBeta.exe', pids: [18832] }
  const listed = [roblox, marvel] // the owner's real list order: the tray program comes first

  it('prefers the game that owns the window in front over the first listed (the real Marvel + Roblox tray case)', () => {
    const c = new FpsTargetChooser()
    const r = c.choose(listed, { foregroundPid: () => 7420 }, 0)
    expect(r?.game.exe).toBe(marvel.exe)
    expect(r?.why).toBe('foreground')
  })

  it('a child process of the game in front counts for the game', () => {
    const c = new FpsTargetChooser()
    const parents = new Map([[9999, 7420]])
    expect(c.choose(listed, { foregroundPid: () => 9999, parentMap: () => parents }, 0)?.game.exe).toBe(marvel.exe)
  })

  it('the parent walk is bounded and survives a cycle', () => {
    const c = new FpsTargetChooser()
    const cyc = new Map([
      [50, 51],
      [51, 50]
    ])
    expect(c.choose(listed, { foregroundPid: () => 50, parentMap: () => cyc }, 0)?.why).toBe('first-listed')
  })

  it('remembers the last game in front while the app or another program is in front', () => {
    const c = new FpsTargetChooser()
    let fg = 7420
    const probe: TargetProbe = { foregroundPid: () => fg }
    c.choose(listed, probe, 0)
    fg = 1234 // GCC itself or a browser
    const r = c.choose(listed, probe, 1000)
    expect(r?.game.exe).toBe(marvel.exe)
    expect(r?.why).toBe('recent-foreground')
  })

  it('without any foreground fact a game with a visible window beats a tray program', () => {
    const c = new FpsTargetChooser()
    const r = c.choose(listed, { foregroundPid: () => 1, visibleWindowPids: () => new Set([7420]) }, 0)
    expect(r?.game.exe).toBe(marvel.exe)
    expect(r?.why).toBe('visible-window')
  })

  it('falls back to the first listed with no facts at all', () => {
    const c = new FpsTargetChooser()
    expect(c.choose(listed, {}, 0)?.game.exe).toBe(roblox.exe)
    expect(c.choose([], {}, 0)).toBeNull()
  })

  it('does not swing between games: a new preference must hold for RETARGET_HOLD_MS', () => {
    const c = new FpsTargetChooser()
    let fg = 18832
    const probe: TargetProbe = { foregroundPid: () => fg }
    expect(c.choose(listed, probe, 0)?.game.exe).toBe(roblox.exe)
    fg = 7420
    expect(c.choose(listed, probe, 1000)?.game.exe).toBe(roblox.exe) // just preferred
    fg = 18832 // a click back: the pending switch is dropped
    expect(c.choose(listed, probe, 2000)?.game.exe).toBe(roblox.exe)
    fg = 7420
    expect(c.choose(listed, probe, 3000)?.game.exe).toBe(roblox.exe)
    expect(c.choose(listed, probe, 3000 + RETARGET_HOLD_MS - 1)?.game.exe).toBe(roblox.exe)
    expect(c.choose(listed, probe, 3000 + RETARGET_HOLD_MS)?.game.exe).toBe(marvel.exe)
  })

  it('leaves the held game at once when it stops running', () => {
    const c = new FpsTargetChooser()
    const probe: TargetProbe = { foregroundPid: () => 18832 }
    c.choose(listed, probe, 0)
    expect(c.choose([{ ...roblox, pids: [] }, marvel], probe, 1)?.game.exe).toBe(marvel.exe)
  })

  it('runningGameAmong finds another running listed game among the programs PresentMon saw', () => {
    expect(runningGameAmong(listed, ['marvel-win64-shipping', 'dwm.exe'], roblox.exe)?.exe).toBe(marvel.exe)
    expect(runningGameAmong(listed, ['RobloxPlayerBeta.exe'], roblox.exe)).toBeUndefined()
    expect(runningGameAmong([{ ...marvel, pids: [] }], ['Marvel-Win64-Shipping.exe'], roblox.exe)).toBeUndefined()
  })
})

// ---- controller with two listed games ----------------------------------------------------

class FakeHelper extends EventEmitter {
  status: HelperStatus = { state: 'connected', message: null, elevated: true, presentMon: null }
  calls: HelperCommand[] = []
  isConnected(): boolean {
    return true
  }
  async request(cmd: HelperCommand): Promise<unknown> {
    this.calls.push(cmd)
    return cmd.type === 'fps.start' ? { pid: 1, exe: 'x.exe' } : { stopped: true }
  }
  connectedClient(): { request: (c: HelperCommand) => Promise<unknown> } {
    return { request: (c) => this.request(c) }
  }
  async refresh(): Promise<void> {}
  event(e: HelperEvent): void {
    this.emit('event', e)
  }
}

function twoGames() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-fpst-'))
  dirs.push(dir)
  const store = DataStore.open(path.join(dir, 'data.json'), () => legacyDefaultData())
  const base = store.get().games[0]
  if (!base) throw new Error('no default game')
  // the default first game is Marvel Rivals, a protected game that delays the capture; these tests are about the target choice
  const first = { ...base, exe: 'first.exe', presetId: 'custom' }
  store.update((d) => ({ ...d, games: [first, { ...first, id: 'second-game', name: 'Second', exe: 'second.exe' }] }))
  let ramp = identityRamp()
  const helper = new FakeHelper()
  let processes: ProcessInfo[] = []
  const clock = { now: Date.UTC(2026, 9, 15, 12, 0, 0) }
  let timer: (() => void) | null = null
  const scheduler: Scheduler = {
    setInterval: (fn) => {
      timer = fn
      return 1
    },
    clearInterval: () => {
      timer = null
    }
  }
  const probe = { fg: null as number | null, visible: new Set<number>() }
  const ui: ControllerUi = { notify: () => undefined, setOverlayVisible: () => undefined, statusChanged: () => undefined, navigate: () => undefined }
  const ctl = new AppController({
    store,
    dataDir: dir,
    safeMode: false,
    helper: helper as unknown as HelperConnection,
    bypass: new BypassManager({ request: async () => ({}) as never, profiles: () => ({ profiles: store.get().bypassProfiles, zapretDir: store.get().settings.zapretDir }) }),
    gamma: new GammaController({ read: () => ramp, write: (r) => void (ramp = Uint16Array.from(r)) }, { load: () => null, save: () => undefined, clear: () => undefined }),
    boostOps: {} as never,
    ping: new PingMonitor({ ping: async () => 5, scheduler: { setInterval: () => 1, clearInterval: () => undefined } }),
    listProcesses: async () => processes,
    listPowerPlans: async () => [],
    readDns: async () => [],
    scheduler,
    ownPids: new Set(),
    ui,
    now: () => new Date(clock.now),
    fpsTarget: { foregroundPid: () => probe.fg, visibleWindowPids: () => probe.visible }
  })
  ctl.dataChanged()
  return {
    ctl,
    helper,
    clock,
    probe,
    firstExe: first.exe,
    setProcesses: (p: ProcessInfo[]) => void (processes = p),
    fire: () => timer?.(),
    hasTimer: () => timer !== null
  }
}

async function settle(t: ReturnType<typeof twoGames>): Promise<void> {
  await t.ctl.watcher.tick()
  await new Promise((r) => setTimeout(r, 0))
}

describe('the controller with two running games', () => {
  it('captures the game with the visible window, not the first listed one (tray program), for the live capture and the test', async () => {
    const t = twoGames()
    t.setProcesses([
      { name: t.firstExe, pid: 111 },
      { name: 'second.exe', pid: 222 }
    ])
    t.probe.fg = 5 // the app's own window
    t.probe.visible = new Set([222])
    await settle(t)
    t.ctl.setOverlay(true)
    await new Promise((r) => setTimeout(r, 0))
    expect(t.helper.calls).toEqual([{ type: 'fps.start', pid: 222 }])
    await t.ctl.testFpsCapture().catch(() => undefined)
    expect(t.helper.calls.at(-1)).toMatchObject({ type: 'fps.test', pid: 222 })
    expect(t.ctl.fpsDiagState().log.join('\n')).toMatch(/second\.exe is captured because it has a visible window/)
  })

  it('moves the capture to the game that comes to the front, only after the hold time, and logs why', async () => {
    const t = twoGames()
    t.setProcesses([
      { name: t.firstExe, pid: 111 },
      { name: 'second.exe', pid: 222 }
    ])
    t.probe.fg = 111
    await settle(t)
    t.ctl.setOverlay(true)
    await new Promise((r) => setTimeout(r, 0))
    expect(t.helper.calls).toEqual([{ type: 'fps.start', pid: 111 }])
    expect(t.hasTimer()).toBe(true)
    t.probe.fg = 222
    t.fire()
    await new Promise((r) => setTimeout(r, 0))
    expect(t.helper.calls.filter((c) => c.type === 'fps.start')).toHaveLength(1)
    t.clock.now += RETARGET_HOLD_MS + 1
    t.fire()
    await new Promise((r) => setTimeout(r, 0))
    expect(t.helper.calls.map((c) => c.type)).toEqual(['fps.start', 'fps.stop', 'fps.start'])
    expect(t.helper.calls.at(-1)).toEqual({ type: 'fps.start', pid: 222 })
    expect(t.ctl.fpsDiagState().log.join('\n')).toMatch(/the capture moves from .* to second\.exe: it owns the window in front/)
    t.ctl.setOverlay(false)
    expect(t.hasTimer()).toBe(false)
  })

  it('frames from another running listed game move the capture to it once, never in a loop', async () => {
    const t = twoGames()
    t.setProcesses([
      { name: t.firstExe, pid: 111 },
      { name: 'second.exe', pid: 222 }
    ])
    await settle(t)
    t.ctl.setOverlay(true)
    await new Promise((r) => setTimeout(r, 0))
    expect(t.helper.calls).toEqual([{ type: 'fps.start', pid: 111 }])
    const stats = (name: string) => ({
      type: 'fps.stats' as const,
      stats: { rows: 40, bytes: 9000, headerSeen: true, matchedRows: 0, usableFrames: 0, apps: [{ name, rows: 40 }], appsOther: 0 }
    })
    t.helper.event(stats('second.exe'))
    await new Promise((r) => setTimeout(r, 0))
    expect(t.helper.calls.at(-1)).toEqual({ type: 'fps.start', pid: 222 })
    const starts = t.helper.calls.filter((c) => c.type === 'fps.start').length
    t.helper.event(stats(t.firstExe)) // the other way round: no second move
    await new Promise((r) => setTimeout(r, 0))
    expect(t.helper.calls.filter((c) => c.type === 'fps.start')).toHaveLength(starts)
    expect(t.ctl.fpsDiagState().log.join('\n')).toMatch(/PresentMon sees frames from second\.exe, another running game of yours/)
  })
})

// ---- overlay keeper -------------------------------------------------------------------------

class FakeWindow implements KeeperWindow {
  destroyed = false
  visible = true
  bounds: PixelRect = { x: 1654, y: 16, width: 250, height: 280 }
  ops: string[] = []
  isDestroyed(): boolean {
    return this.destroyed
  }
  isVisible(): boolean {
    return this.visible
  }
  getBounds(): PixelRect {
    return { ...this.bounds }
  }
  setPosition(x: number, y: number): void {
    this.ops.push(`pos ${x},${y}`)
    this.bounds = { ...this.bounds, x, y }
  }
  setAlwaysOnTop(flag: boolean, level: string): void {
    this.ops.push(`top ${flag} ${level}`)
  }
  moveTop(): void {
    this.ops.push('moveTop')
  }
  showInactive(): void {
    this.ops.push('showInactive')
    this.visible = true
  }
}

function keeper(over: Partial<KeeperDeps> = {}) {
  const win = new FakeWindow()
  let tick: (() => void) | null = null
  let interval = 0
  const logs: string[] = []
  const problems: string[] = []
  const d1: KeeperDisplay = { label: 'Display 1 (main)', workArea: { x: 0, y: 0, width: 1920, height: 1040 } }
  const d2: KeeperDisplay = { label: 'Display 2', workArea: { x: 1920, y: 0, width: 2560, height: 1400 } }
  const k = new OverlayKeeper({
    window: () => win,
    wanted: () => true,
    scheduler: {
      setInterval: (fn, ms) => {
        tick = fn
        interval = ms
        return 7
      },
      clearInterval: () => {
        tick = null
      }
    },
    foreground: () => ({ pid: 7420, rect: { left: 0, top: 0, right: 1920, bottom: 1080 } }),
    isGameProcess: (pid) => pid === 7420,
    displayFor: (r) => (r.left >= 1920 ? d2 : d1),
    displays: () => [d1, d2],
    place: (wa) => ({ x: wa.x + wa.width - 250 - 16, y: wa.y + 16 }),
    ownPid: 100,
    now: () => 10_000,
    log: (l) => logs.push(l),
    problem: (m) => problems.push(m),
    ...over
  })
  return { k, win, logs, problems, fire: () => tick?.(), interval: () => interval, d2 }
}

describe('OverlayKeeper', () => {
  it('raises the window at the screen-saver level on a 2 s timer without showing or moving it', () => {
    const t = keeper()
    t.k.start()
    expect(t.interval()).toBe(KEEP_INTERVAL_MS)
    t.fire()
    expect(t.win.ops).toEqual(['top true screen-saver', 'moveTop'])
    t.fire()
    expect(t.win.ops.filter((o) => o === 'moveTop')).toHaveLength(2)
    expect(t.win.ops).not.toContain('showInactive')
  })

  it('raises at once when the app window changes focus (nudge) and stops with the timer', () => {
    const t = keeper()
    t.k.start()
    t.k.nudge('app window focus')
    expect(t.win.ops).toContain('moveTop')
    t.k.stop()
    t.win.ops.length = 0
    t.fire()
    expect(t.win.ops).toEqual([])
  })

  it('does nothing when the overlay should be hidden or the window is gone', () => {
    const hidden = keeper({ wanted: () => false })
    hidden.k.nudge('x')
    expect(hidden.win.ops).toEqual([])
    const gone = keeper()
    gone.win.destroyed = true
    gone.k.nudge('x')
    expect(gone.win.ops).toEqual([])
  })

  it('shows a window Windows reports hidden although the app wants it shown, and says so', () => {
    const t = keeper()
    t.win.visible = false
    t.k.nudge('timer')
    expect(t.win.ops).toContain('showInactive')
    expect(t.logs.join(' | ')).toMatch(/hidden while it should be shown/)
    expect(t.k.state().repaired).toBe(1)
  })

  it('goes to the display the game window is on, once, and not when another program is in front', () => {
    let fg = { pid: 7420, rect: { left: 1920, top: 0, right: 4480, bottom: 1400 } }
    const t = keeper({ foreground: () => fg })
    t.k.nudge('a')
    expect(t.win.ops).toContain(`pos ${1920 + 2560 - 250 - 16},16`)
    expect(t.logs.join('\n')).toMatch(/moved to Display 2/)
    t.win.ops.length = 0
    t.k.nudge('b')
    expect(t.win.ops.some((o) => o.startsWith('pos'))).toBe(false)
    fg = { pid: 999, rect: { left: 0, top: 0, right: 1920, bottom: 1080 } } // a browser on display 1
    t.k.nudge('c')
    expect(t.win.ops.some((o) => o.startsWith('pos'))).toBe(false)
    expect(t.k.workArea()).toEqual(t.d2.workArea)
  })

  it('a failing foreground read is reported once and the overlay is still raised', () => {
    const t = keeper({
      foreground: () => {
        throw new Error('GetWindowRect failed (Win32 error 5)')
      }
    })
    t.k.nudge('a')
    t.k.nudge('b')
    expect(t.problems).toHaveLength(1)
    expect(t.win.ops).toContain('moveTop')
  })

  it('state() reports the real window: exists, visibility, bounds, display, off-screen', () => {
    const t = keeper()
    const ok = t.k.state()
    expect(ok).toMatchObject({ exists: true, wanted: true, isVisible: true, display: 'Display 1 (main)', onScreen: true })
    expect(ok.summary).toMatch(/Windows reports it visible.*1654,16 size 250x280 on Display 1/)
    t.win.bounds = { x: -5000, y: 0, width: 250, height: 280 }
    t.win.visible = false
    const bad = t.k.state()
    expect(bad).toMatchObject({ isVisible: false, onScreen: false, display: null })
    expect(bad.summary).toMatch(/hidden.*no display \(off-screen\)/)
    const none = keeper({ window: () => null }).k.state()
    expect(none.exists).toBe(false)
  })
})

// ---- process list without tasklist.exe ------------------------------------------------------

describe('listProcesses', () => {
  it('does not start any child program, so a hung tasklist.exe can not hold it up', async () => {
    vi.resetModules()
    let started = 0
    vi.doMock('../src/main/exec', () => ({
      // A child that never ends: whatever the list starts would hang the test.
      runFile: () => {
        started++
        return new Promise(() => undefined)
      },
      runPowerShell: () => {
        started++
        return new Promise(() => undefined)
      }
    }))
    const { listProcesses } = await import('../src/main/processes/list')
    const t0 = Date.now()
    const list = await listProcesses()
    vi.doUnmock('../src/main/exec')
    expect(Date.now() - t0).toBeLessThan(3000)
    expect(started).toBe(0)
    expect(list.some((p) => p.pid === process.pid && /node/i.test(p.name))).toBe(true)
  })
})
