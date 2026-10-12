/**
 * The crosshair overlay's brain: which crosshair shows, where, and when. No Electron in here;
 * the window and the display list are behind two small interfaces so this is tested with fakes.
 *
 * Rules
 *  - The overlay is a separate window. Nothing is injected into any game.
 *  - A game profile's crosshair appears when that game starts (strong program-name matches only:
 *    the controller never calls `gameStarted` for a weak match) and goes away when it exits.
 *  - Every failure is raised with a sentence and also kept in `status().error`; nothing is
 *    swallowed and nothing quietly falls back to another display or another crosshair.
 */
import type { Rect } from '../../shared/crosshair-geometry'
import { buildLayout, chooseDisplay, crosshairWindowBounds } from '../../shared/crosshair-geometry'
import { findCrosshair } from '../../shared/crosshair-presets'
import type { AppData, CrosshairSpec, CrosshairStatus, DisplayInfo, GameProfile } from '../../shared/schemas'
import type { Scheduler } from '../processes/watcher'

export interface CrosshairDriver {
  /** Create the window if needed, put it at `bounds` (DIP), draw `spec` and show it WITHOUT taking focus. */
  show(spec: CrosshairSpec, bounds: Rect): void
  hide(): void
  destroy(): void
}

export interface DisplayProvider {
  list(): DisplayInfo[]
  /** The window rectangle (DIP) of the game that is in front, or null when it cannot be told. Read-only. */
  gameWindowDip(pids: number[]): Rect | null
}

export interface CrosshairDeps {
  data: () => AppData
  driver: CrosshairDriver
  displays: DisplayProvider
  scheduler: Scheduler
  /** A background problem (shown on the dashboard). */
  reportError: (message: string) => void
  changed: () => void
  /** PIDs of the games that are running now (to recognise the game window in front). */
  runningPids: () => number[]
  followIntervalMs?: number
}

export function resolveCrosshair(data: AppData, id: string): { id: string; name: string; spec: CrosshairSpec } | null {
  return findCrosshair(data.crosshairs, id)
}

type Source = NonNullable<CrosshairStatus['source']>

export class CrosshairService {
  private visible = false
  private source: Source | null = null
  private presetId: string | null = null
  private presetName: string | null = null
  private spec: CrosshairSpec | null = null
  private gameExe: string | null = null
  private gameName: string | null = null
  private displayId: number | null = null
  private displayLabel: string | null = null
  private how: CrosshairStatus['displayHow'] = null
  private error: string | null = null
  private timer: unknown = null

  constructor(private readonly d: CrosshairDeps) {}

  status(): CrosshairStatus {
    return {
      visible: this.visible,
      source: this.visible ? this.source : null,
      presetName: this.visible ? this.presetName : null,
      gameName: this.visible && this.source === 'game' ? this.gameName : null,
      displayLabel: this.visible ? this.displayLabel : null,
      displayHow: this.visible ? this.how : null,
      error: this.error
    }
  }

  // ---- what the owner and the controller call ------------------------------------------------

  /** The hotkey and the tray: hide when visible, otherwise show the default crosshair. */
  toggle(): void {
    if (this.visible) {
      this.hide()
      return
    }
    const id = this.d.data().settings.crosshair.defaultPresetId
    if (id === null) {
      this.fail('No default crosshair is chosen. Open the Crosshair page and pick one under "Default crosshair".')
    }
    this.showPreset(id, 'manual')
  }

  /** Show a stock or saved crosshair by id. */
  showPreset(id: string, source: 'manual' | 'game', game?: GameProfile): void {
    const c = resolveCrosshair(this.d.data(), id)
    if (!c) this.fail(`The crosshair "${id}" no longer exists (it was deleted). Choose another one on the Crosshair page.`)
    this.begin({ source, presetId: id, presetName: c.name, spec: c.spec, game })
  }

  /** The designer's "show on screen": an unsaved design. */
  preview(spec: CrosshairSpec): void {
    this.begin({ source: 'preview', presetId: null, presetName: 'Unsaved design', spec })
  }

  hide(): void {
    this.stopFollow()
    const was = this.visible
    this.visible = false
    this.source = null
    this.gameExe = null
    this.gameName = null
    if (was) this.d.driver.hide()
    this.d.changed()
  }

  /** A game with a strong program-name match started. */
  gameStarted(game: GameProfile): void {
    const c = game.crosshair
    if (!c?.show) return
    this.showPreset(c.presetId, 'game', game)
  }

  gameExited(game: GameProfile): void {
    if (this.visible && this.source === 'game' && this.gameExe?.toLowerCase() === game.exe.toLowerCase()) this.hide()
  }

  /** Data changed (a design was edited, the display or offset changed): redraw. */
  refresh(): void {
    if (!this.visible) return
    if (this.source === 'preview') {
      this.placeAndShow(this.spec, true)
      this.startFollow()
      return
    }
    const id = this.presetId
    const c = id === null ? null : resolveCrosshair(this.d.data(), id)
    if (!c) {
      const msg = `The crosshair "${this.presetName ?? id ?? ''}" no longer exists (it was deleted), so it was hidden.`
      this.hide()
      this.error = msg
      this.d.reportError(msg)
      this.d.changed()
      return
    }
    this.presetName = c.name
    this.spec = c.spec
    try {
      this.placeAndShow(c.spec, true)
      this.startFollow() // the display setting may have changed between automatic and chosen
    } catch (err) {
      this.hide()
      this.error = (err as Error).message
      this.d.reportError(this.error)
      this.d.changed()
    }
  }

  /** The window was closed from outside (a crash of its process, for example). */
  windowLost(): void {
    if (!this.visible) return
    this.stopFollow()
    this.visible = false
    this.source = null
    this.error = 'The crosshair window was closed unexpectedly, so the crosshair is hidden. Show it again with the hotkey or the button.'
    this.d.reportError(this.error)
    this.d.changed()
  }

  shutdown(): void {
    this.stopFollow()
    this.visible = false
    this.source = null
    this.d.driver.destroy()
  }

  // ---- internals ------------------------------------------------------------------------------

  private fail(message: string): never {
    this.error = message
    this.d.changed()
    throw new Error(message)
  }

  private begin(o: { source: Source; presetId: string | null; presetName: string; spec: CrosshairSpec; game?: GameProfile | undefined }): void {
    this.source = o.source
    this.presetId = o.presetId
    this.presetName = o.presetName
    this.spec = o.spec
    this.gameExe = o.game?.exe ?? null
    this.gameName = o.game?.name ?? null
    try {
      this.placeAndShow(o.spec, false)
    } catch (err) {
      this.visible = false
      this.source = null
      this.stopFollow()
      const message = (err as Error).message
      this.error = message
      this.d.changed()
      throw err
    }
    this.visible = true
    this.error = null
    this.startFollow()
    this.d.changed()
  }

  private placeAndShow(spec: CrosshairSpec | null, keepDisplay: boolean): void {
    if (!spec) throw new Error('There is no crosshair to draw.')
    const displays = this.d.displays.list()
    const settings = this.d.data().settings.crosshair
    const rect = this.d.displays.gameWindowDip(this.d.runningPids())
    let pick: { display: DisplayInfo; how: 'chosen' | 'game-window' | 'primary' }
    const current = keepDisplay && this.displayId !== null ? displays.find((x) => x.id === this.displayId) : undefined
    if (settings.displayId === null && rect === null && current) pick = { display: current, how: this.how === 'chosen' ? 'primary' : (this.how ?? 'primary') }
    else pick = chooseDisplay(displays, displays.find((x) => x.primary)?.id ?? null, settings.displayId, rect)
    const layout = buildLayout(spec)
    const bounds = crosshairWindowBounds(pick.display, layout.halfExtent, settings.offsetX, settings.offsetY)
    try {
      this.d.driver.show(spec, bounds)
    } catch (err) {
      throw new Error(`Could not show the crosshair: ${(err as Error).message}`, { cause: err })
    }
    this.displayId = pick.display.id
    this.displayLabel = pick.display.label
    this.how = pick.how
  }

  private startFollow(): void {
    this.stopFollow()
    if (this.d.data().settings.crosshair.displayId !== null) return
    this.timer = this.d.scheduler.setInterval(() => this.follow(), this.d.followIntervalMs ?? 2000)
  }

  private stopFollow(): void {
    if (this.timer !== null) this.d.scheduler.clearInterval(this.timer)
    this.timer = null
  }

  /** Read-only look at the window in front: move the crosshair when the game is on another display. */
  private follow(): void {
    if (!this.visible || !this.spec) return
    const rect = this.d.displays.gameWindowDip(this.d.runningPids())
    if (!rect) return // a window that is not a game is in front: stay where we are
    const displays = this.d.displays.list()
    let target: DisplayInfo
    try {
      target = chooseDisplay(displays, displays.find((x) => x.primary)?.id ?? null, null, rect).display
    } catch (err) {
      this.d.reportError(`Crosshair: ${(err as Error).message}`)
      return
    }
    if (target.id === this.displayId) return
    try {
      this.placeAndShow(this.spec, true)
      this.d.changed()
    } catch (err) {
      this.d.reportError(`Crosshair: ${(err as Error).message}`)
    }
  }
}
