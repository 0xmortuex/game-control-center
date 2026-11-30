import { describe, expect, it } from 'vitest'
import { TASKBAR_GAP, TASKBAR_ITEM_WIDTH, type ScreenRect, type TaskbarItem, type TaskbarPayload } from '../src/shared/battery'
import { BAR_TICK_MS, TaskbarBar, type BarWindow } from '../src/main/battery/taskbar-bar'
import type { PhysicalRect, TaskbarNative } from '../src/main/battery/taskbar-win'

const headset: TaskbarItem = { id: 'arctis-nova-5', kind: 'headset', percent: 95, charging: false, low: false, dim: false }
const mouse: TaskbarItem = { id: 'wraith-w1', kind: 'mouse', percent: 86, charging: true, low: false, dim: false }

interface Rig {
  bar: TaskbarBar
  /** Windows, as the test sets it. */
  world: { taskbar: PhysicalRect | null; notifyArea: PhysicalRect | null; fullscreen: boolean; taskbarAbove: boolean; light: boolean; failRects: string | null }
  /** The window, once the bar made one. */
  win: { made: number; visible: boolean; destroyed: boolean; bounds: ScreenRect; sent: TaskbarPayload[]; raised: number; ready: (() => void) | null }
  /** Run the bar's timer once. */
  tick: () => void
  timers: { running: boolean; ms: number | null }
  reported: string[]
}

/** A display at 150% scaling: Windows reports physical pixels, the window is placed in pixels divided by 1.5. */
const SCALE = 1.5

function rig(): Rig {
  const world: Rig['world'] = {
    taskbar: { left: 0, top: 1548, right: 2880, bottom: 1620 },
    notifyArea: { left: 2322, top: 1548, right: 2880, bottom: 1620 },
    fullscreen: false,
    taskbarAbove: false,
    light: false,
    failRects: null
  }
  const win: Rig['win'] = { made: 0, visible: false, destroyed: false, bounds: { x: 0, y: 0, width: 72, height: 48 }, sent: [], raised: 0, ready: null }
  const timers: Rig['timers'] = { running: false, ms: null }
  const reported: string[] = []
  let timerFn: (() => void) | null = null
  const native: TaskbarNative = {
    rects: () => {
      if (world.failRects) throw new Error(world.failRects)
      return world.taskbar ? { taskbar: world.taskbar, notifyArea: world.notifyArea } : null
    },
    taskbarAbove: (hwnd) => {
      expect(hwnd).toBe(4242n)
      return world.taskbarAbove
    },
    raise: () => {
      win.raised++
      world.taskbarAbove = false
    },
    fullscreenInFront: () => world.fullscreen,
    taskbarIsLight: () => world.light
  }
  const window: BarWindow = {
    isDestroyed: () => win.destroyed,
    isVisible: () => win.visible,
    getBounds: () => win.bounds,
    setBounds: (b) => {
      win.bounds = b
    },
    showInactive: () => {
      win.visible = true
    },
    hide: () => {
      win.visible = false
    },
    handle: () => 4242n,
    send: (p) => win.sent.push(p),
    destroy: () => {
      win.destroyed = true
      win.visible = false
    }
  }
  const bar = new TaskbarBar({
    native,
    createWindow: (onReady) => {
      win.made++
      win.destroyed = false
      win.ready = onReady
      return window
    },
    toDip: (r) => ({ x: r.left / SCALE, y: r.top / SCALE, width: (r.right - r.left) / SCALE, height: (r.bottom - r.top) / SCALE }),
    scheduler: {
      setInterval: (fn, ms) => {
        timerFn = fn
        timers.running = true
        timers.ms = ms
        return 1
      },
      clearInterval: () => {
        timerFn = null
        timers.running = false
      }
    },
    report: (m) => reported.push(m)
  })
  return { bar, world, win, tick: () => timerFn?.(), timers, reported }
}

describe('The battery bar on the taskbar', () => {
  it('makes no window and runs no timer until there is something to show', () => {
    const r = rig()
    r.bar.update([], true)
    r.bar.update([headset], false)
    expect(r.win.made).toBe(0)
    expect(r.timers.running).toBe(false)
  })

  it('shows itself left of the notification area, sized for its devices, in the pixels the window is placed in', () => {
    const r = rig()
    r.bar.update([headset, mouse], true)
    expect(r.win.made).toBe(1)
    expect(r.win.visible).toBe(true)
    // 2322 physical pixels is x = 1548 at 150%; the taskbar is 48 high from y = 1032.
    expect(r.win.bounds).toEqual({ x: 1548 - TASKBAR_GAP - 2 * TASKBAR_ITEM_WIDTH, y: 1032, width: 2 * TASKBAR_ITEM_WIDTH, height: 48 })
    expect(r.timers).toEqual({ running: true, ms: BAR_TICK_MS })
  })

  it('tells its page what to draw once the page is ready, and again when the levels change', () => {
    const r = rig()
    r.bar.update([headset], true)
    expect(r.win.sent).toEqual([])
    r.win.ready?.()
    expect(r.win.sent).toEqual([{ items: [headset], light: false }])
    r.bar.update([headset, mouse], true)
    expect(r.win.sent.at(-1)).toEqual({ items: [headset, mouse], light: false })
    expect(r.win.bounds.width).toBe(2 * TASKBAR_ITEM_WIDTH)
  })

  it('follows the taskbar when its icons move', () => {
    const r = rig()
    r.bar.update([headset], true)
    const before = r.win.bounds.x
    // One more icon next to the clock: the notification area starts 36 physical pixels further left.
    r.world.notifyArea = { left: 2286, top: 1548, right: 2880, bottom: 1620 }
    r.tick()
    expect(r.win.bounds.x).toBe(before - 24)
  })

  it('puts itself back on top after a click raised the taskbar above it, and only then', () => {
    const r = rig()
    r.bar.update([headset], true)
    r.tick()
    expect(r.win.raised).toBe(0)
    r.world.taskbarAbove = true
    r.tick()
    expect(r.win.raised).toBe(1)
    r.tick()
    expect(r.win.raised).toBe(1)
  })

  it('hides while a game or a video fills the screen and comes back afterwards', () => {
    const r = rig()
    r.bar.update([headset], true)
    r.world.fullscreen = true
    r.tick()
    expect(r.win.visible).toBe(false)
    r.world.fullscreen = false
    r.tick()
    expect(r.win.visible).toBe(true)
  })

  it('hides while there is no taskbar (Explorer is restarting) and on a taskbar that stands upright', () => {
    const r = rig()
    r.bar.update([headset], true)
    r.world.taskbar = null
    r.tick()
    expect(r.win.visible).toBe(false)
    r.world.taskbar = { left: 0, top: 0, right: 93, bottom: 1620 }
    r.tick()
    expect(r.win.visible).toBe(false)
    r.world.taskbar = { left: 0, top: 1548, right: 2880, bottom: 1620 }
    r.tick()
    expect(r.win.visible).toBe(true)
  })

  it('switches to dark text on a light taskbar', () => {
    const r = rig()
    r.bar.update([headset], true)
    r.win.ready?.()
    r.world.light = true
    r.tick()
    expect(r.win.sent.at(-1)).toEqual({ items: [headset], light: true })
    const sent = r.win.sent.length
    r.tick()
    expect(r.win.sent.length).toBe(sent)
  })

  it('hides and stops its timer when it is switched off or nothing is left to show', () => {
    const r = rig()
    r.bar.update([headset], true)
    r.bar.update([headset], false)
    expect(r.win.visible).toBe(false)
    expect(r.timers.running).toBe(false)
    r.bar.update([headset], true)
    expect(r.win.visible).toBe(true)
    expect(r.win.made).toBe(1)
    r.bar.update([], true)
    expect(r.win.visible).toBe(false)
  })

  it('makes a new window when the old one was destroyed', () => {
    const r = rig()
    r.bar.update([headset], true)
    r.win.destroyed = true
    r.tick()
    expect(r.win.made).toBe(2)
  })

  it('reports a failure once, not at every tick, and again when it changes', () => {
    const r = rig()
    r.world.failRects = 'user32 said no'
    r.bar.update([headset], true)
    r.tick()
    r.tick()
    expect(r.reported).toEqual(['Battery on the taskbar: user32 said no'])
    r.world.failRects = null
    r.tick()
    r.world.failRects = 'user32 said no'
    r.tick()
    expect(r.reported.length).toBe(2)
  })

  it('destroys its window when it is stopped', () => {
    const r = rig()
    r.bar.update([headset], true)
    r.bar.stop()
    expect(r.win.destroyed).toBe(true)
    expect(r.timers.running).toBe(false)
  })
})
