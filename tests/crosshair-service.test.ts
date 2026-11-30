import { describe, expect, it } from 'vitest'
import { CrosshairService, resolveCrosshair, type CrosshairDriver, type DisplayProvider } from '../src/main/crosshair/service'
import { removeCrosshair, upsertCrosshair, upsertGame } from '../src/main/store'
import { DEFAULT_CROSSHAIR_SPEC, STOCK_CROSSHAIRS } from '../src/shared/crosshair-presets'
import type { Rect } from '../src/shared/crosshair-geometry'
import type { AppData, DisplayInfo } from '../src/shared/schemas'
import type { Scheduler } from '../src/main/processes/watcher'
import { legacyDefaultData } from './legacy-data'

const D1: DisplayInfo = { id: 1, label: 'Display 1', primary: true, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 }
const D2: DisplayInfo = { id: 2, label: 'Display 2', primary: false, bounds: { x: 1920, y: 0, width: 2560, height: 1440 }, scaleFactor: 1.5 }

function setup(opts: { displays?: DisplayInfo[]; data?: (d: AppData) => AppData } = {}) {
  let data = opts.data ? opts.data(legacyDefaultData()) : legacyDefaultData()
  const shows: { spec: unknown; bounds: Rect }[] = []
  let hides = 0
  let destroyed = 0
  let failShow: Error | null = null
  const driver: CrosshairDriver = {
    show(spec, bounds) {
      if (failShow) throw failShow
      shows.push({ spec, bounds })
    },
    hide: () => void (hides += 1),
    destroy: () => void (destroyed += 1)
  }
  let gameRect: Rect | null = null
  let displays = opts.displays ?? [D1, D2]
  const provider: DisplayProvider = {
    list: () => displays,
    gameWindowDip: () => gameRect
  }
  const timers: (() => void)[] = []
  const scheduler: Scheduler = {
    setInterval: (fn) => {
      timers.push(fn)
      return timers.length
    },
    clearInterval: (h) => void (timers[(h as number) - 1] = () => undefined)
  }
  const errors: string[] = []
  let changed = 0
  const svc = new CrosshairService({
    data: () => data,
    driver,
    displays: provider,
    scheduler,
    reportError: (m) => void errors.push(m),
    changed: () => void (changed += 1),
    runningPids: () => []
  })
  return {
    svc,
    shows,
    errors,
    timers,
    hides: () => hides,
    destroyed: () => destroyed,
    changed: () => changed,
    setData: (f: (d: AppData) => AppData) => {
      data = f(data)
    },
    getData: () => data,
    setGameRect: (r: Rect | null) => {
      gameRect = r
    },
    setDisplays: (d: DisplayInfo[]) => {
      displays = d
    },
    failShow: (e: Error | null) => {
      failShow = e
    }
  }
}

const withDefault = (id: string) => (d: AppData): AppData => ({ ...d, settings: { ...d.settings, crosshair: { ...d.settings.crosshair, defaultPresetId: id } } })
const game = (d: AppData, crosshair: { presetId: string; show: boolean } | null): AppData => {
  const g = d.games[0]
  if (!g) throw new Error('no game')
  return upsertGame(d, { ...g, crosshair })
}

describe('resolving a crosshair id', () => {
  it('finds stock and saved crosshairs and says nothing for unknown ones', () => {
    const d = upsertCrosshair(legacyDefaultData(), { id: 'user-mine', name: 'Mine', spec: DEFAULT_CROSSHAIR_SPEC })
    expect(resolveCrosshair(d, 'stock-small-dot-green')?.name).toBe('Small dot, green')
    expect(resolveCrosshair(d, 'user-mine')?.name).toBe('Mine')
    expect(resolveCrosshair(d, 'user-gone')).toBeNull()
  })
})

describe('CrosshairService: the hotkey and tray toggle', () => {
  it('shows the default preset centred on the main display, then hides it', () => {
    const t = setup({ data: withDefault('stock-small-dot-green') })
    t.svc.toggle()
    expect(t.shows).toHaveLength(1)
    const b = t.shows[0]?.bounds
    expect(b).toBeDefined()
    if (!b) return
    expect(b.x + b.width / 2).toBe(960)
    expect(b.y + b.height / 2).toBe(540)
    expect(t.svc.status()).toMatchObject({ visible: true, source: 'manual', presetName: 'Small dot, green', displayLabel: 'Display 1', displayHow: 'primary', error: null })
    t.svc.toggle()
    expect(t.hides()).toBe(1)
    expect(t.svc.status().visible).toBe(false)
  })

  it('without a default crosshair it says what to do and shows nothing', () => {
    const t = setup()
    expect(() => t.svc.toggle()).toThrow(/default crosshair/i)
    expect(t.shows).toHaveLength(0)
    expect(t.svc.status().error).toMatch(/default crosshair/i)
  })

  it('a chosen display that is not connected raises, and nothing is drawn on another one', () => {
    const t = setup({
      displays: [D1],
      data: (d) => ({ ...withDefault('stock-small-dot-green')(d), settings: { ...withDefault('stock-small-dot-green')(d).settings, crosshair: { ...d.settings.crosshair, defaultPresetId: 'stock-small-dot-green', displayId: 2 } } })
    })
    expect(() => t.svc.toggle()).toThrow(/not connected/)
    expect(t.shows).toHaveLength(0)
    expect(t.svc.status().visible).toBe(false)
    expect(t.svc.status().error).toMatch(/not connected/)
  })

  it('raises when there is no display at all', () => {
    const t = setup({ displays: [], data: withDefault('stock-small-dot-green') })
    expect(() => t.svc.toggle()).toThrow(/No display was found/)
  })

  it('an overlay window that cannot be created is raised with the reason and leaves it hidden', () => {
    const t = setup({ data: withDefault('stock-small-dot-green') })
    t.failShow(new Error('GPU process crashed'))
    expect(() => t.svc.toggle()).toThrow(/Could not show the crosshair.*GPU process crashed/)
    expect(t.svc.status()).toMatchObject({ visible: false })
    expect(t.svc.status().error).toMatch(/GPU process crashed/)
    t.failShow(null)
    t.svc.toggle()
    expect(t.svc.status()).toMatchObject({ visible: true, error: null })
  })

  it('uses the display of the game window in front, and the offset', () => {
    const t = setup({
      data: (d) => {
        const w = withDefault('stock-small-dot-green')(d)
        return { ...w, settings: { ...w.settings, crosshair: { ...w.settings.crosshair, offsetX: 30, offsetY: -12 } } }
      }
    })
    t.setGameRect({ x: 2000, y: 0, width: 2560, height: 1440 })
    t.svc.toggle()
    const b = t.shows[0]?.bounds
    if (!b) throw new Error('not shown')
    expect(t.svc.status()).toMatchObject({ displayLabel: 'Display 2', displayHow: 'game-window' })
    // centre of display 2 is (1920 + 1280, 720); offsets are physical pixels, 1.5 per DIP
    expect(b.x + b.width / 2).toBe(3200 + 20)
    expect(b.y + b.height / 2).toBe(720 - 8)
  })
})

describe('CrosshairService: with a game', () => {
  it('shows a game profile crosshair when the game starts and hides it when the game exits', () => {
    const t = setup({ data: (d) => game(d, { presetId: 'stock-ring-white', show: true }) })
    const g = t.getData().games[0]
    if (!g) throw new Error('no game')
    t.svc.gameStarted(g)
    expect(t.svc.status()).toMatchObject({ visible: true, source: 'game', gameName: 'Roblox', presetName: 'Ring, white' })
    t.svc.gameExited(g)
    expect(t.svc.status().visible).toBe(false)
    expect(t.hides()).toBe(1)
  })

  it('does nothing when the game has no crosshair, or when "show" is off (the default)', () => {
    const none = setup()
    const g1 = none.getData().games[0]
    if (!g1) throw new Error('no game')
    none.svc.gameStarted(g1)
    expect(none.shows).toHaveLength(0)
    const off = setup({ data: (d) => game(d, { presetId: 'stock-ring-white', show: false }) })
    const g2 = off.getData().games[0]
    if (!g2) throw new Error('no game')
    off.svc.gameStarted(g2)
    expect(off.shows).toHaveLength(0)
  })

  it('a crosshair the owner switched on by hand stays when some other game exits', () => {
    const t = setup({ data: (d) => game(withDefault('stock-small-dot-green')(d), { presetId: 'stock-ring-white', show: true }) })
    const g = t.getData().games[0]
    if (!g) throw new Error('no game')
    t.svc.toggle()
    t.svc.gameExited(g)
    expect(t.svc.status()).toMatchObject({ visible: true, source: 'manual' })
  })

  it('a missing preset is reported in words and nothing is shown', () => {
    const t = setup({ data: (d) => game(upsertCrosshair(d, { id: 'user-mine', name: 'Mine', spec: DEFAULT_CROSSHAIR_SPEC }), { presetId: 'user-mine', show: true }) })
    t.setData((d) => removeCrosshair(d, 'user-mine'))
    const g = t.getData().games[0]
    if (!g) throw new Error('no game')
    expect(() => t.svc.gameStarted(g)).toThrow(/no longer exists/)
    expect(t.svc.status().visible).toBe(false)
  })

  it('moves to the other display when the game window is found there, and keeps the display when it is not found', () => {
    const t = setup({ data: (d) => game(d, { presetId: 'stock-ring-white', show: true }) })
    const g = t.getData().games[0]
    if (!g) throw new Error('no game')
    t.svc.gameStarted(g)
    expect(t.svc.status().displayLabel).toBe('Display 1')
    expect(t.timers).toHaveLength(1)
    t.setGameRect({ x: 2000, y: 0, width: 2560, height: 1440 })
    t.timers[0]?.()
    expect(t.svc.status()).toMatchObject({ displayLabel: 'Display 2', displayHow: 'game-window' })
    // the owner clicks into another program: no game window found, the crosshair stays where it is
    t.setGameRect(null)
    t.timers[0]?.()
    expect(t.svc.status().displayLabel).toBe('Display 2')
    t.svc.gameExited(g)
    expect(t.svc.status().visible).toBe(false)
  })
})

describe('CrosshairService: data changes and shutdown', () => {
  it('follows edits of the saved crosshair while it is visible, and hides with a reason when it is deleted', () => {
    const t = setup({ data: (d) => withDefault('user-mine')(upsertCrosshair(d, { id: 'user-mine', name: 'Mine', spec: DEFAULT_CROSSHAIR_SPEC })) })
    t.svc.toggle()
    expect(t.shows).toHaveLength(1)
    t.setData((d) => upsertCrosshair(d, { id: 'user-mine', name: 'Mine', spec: { ...DEFAULT_CROSSHAIR_SPEC, color: '#ff0000' } }))
    t.svc.refresh()
    expect(t.shows).toHaveLength(2)
    expect((t.shows[1]?.spec as { color: string }).color).toBe('#ff0000')
    t.setData((d) => removeCrosshair(d, 'user-mine'))
    t.svc.refresh()
    expect(t.svc.status()).toMatchObject({ visible: false })
    expect(t.svc.status().error).toMatch(/no longer exists/)
  })

  it('starts and stops following the game window when the display setting changes between automatic and chosen', () => {
    const t = setup({ data: withDefault('stock-small-dot-green') })
    t.svc.toggle()
    expect(t.timers).toHaveLength(1)
    t.setData((d) => ({ ...d, settings: { ...d.settings, crosshair: { ...d.settings.crosshair, displayId: 1 } } }))
    t.svc.refresh()
    // the old timer was cleared (replaced by a no-op) and no new one was started
    expect(t.timers).toHaveLength(1)
    t.setGameRect({ x: 2000, y: 0, width: 2560, height: 1440 })
    t.timers[0]?.()
    expect(t.svc.status().displayLabel).toBe('Display 1')
    t.setData((d) => ({ ...d, settings: { ...d.settings, crosshair: { ...d.settings.crosshair, displayId: null } } }))
    t.svc.refresh()
    expect(t.timers).toHaveLength(2)
  })

  it('the designer preview shows an unsaved design and ignores data edits', () => {
    const t = setup()
    const spec = STOCK_CROSSHAIRS[3]?.spec
    if (!spec) throw new Error('no preset')
    t.svc.preview(spec)
    expect(t.svc.status()).toMatchObject({ visible: true, source: 'preview' })
    t.svc.refresh()
    expect(t.svc.status().visible).toBe(true)
  })

  it('a window that was closed from outside is reported and the state is cleared', () => {
    const t = setup({ data: withDefault('stock-small-dot-green') })
    t.svc.toggle()
    t.svc.windowLost()
    expect(t.svc.status().visible).toBe(false)
    expect(t.svc.status().error).toMatch(/closed unexpectedly/)
    expect(t.errors.join(' ')).toMatch(/closed unexpectedly/)
  })

  it('shutdown hides and destroys the window', () => {
    const t = setup({ data: withDefault('stock-small-dot-green') })
    t.svc.toggle()
    t.svc.shutdown()
    expect(t.destroyed()).toBe(1)
    expect(t.svc.status().visible).toBe(false)
  })
})
