/**
 * The battery levels on the Windows taskbar, just left of the clock's icons ("headphones 95%"), the way ZETX BATTERY
 * shows them.
 *
 * It is a small window of the app's own, placed over the taskbar: transparent, never focused, and clicks go through
 * it to the taskbar. Nothing is put inside Explorer. Because it is an ordinary always-on-top window, a click on the
 * taskbar puts the taskbar above it; a short timer notices that and puts the bar back on top. The same timer follows
 * the taskbar when its icons move, and hides the bar while a game or a video covers the whole display.
 *
 * Pure logic here; the window and Windows are passed in (the real ones are in windows.ts and taskbar-win.ts).
 */
// battery: begin
import { placeTaskbarBar, type ScreenRect, type TaskbarItem, type TaskbarPayload } from '../../shared/battery'
import type { Scheduler } from '../processes/watcher'
import { t } from '../i18n'
import type { PhysicalRect, TaskbarNative } from './taskbar-win'

export interface BarWindow {
  isDestroyed(): boolean
  isVisible(): boolean
  getBounds(): ScreenRect
  setBounds(bounds: ScreenRect): void
  showInactive(): void
  hide(): void
  /** The window's HWND. */
  handle(): bigint
  send(payload: TaskbarPayload): void
  destroy(): void
}

export interface TaskbarBarDeps {
  native: TaskbarNative
  /** Make the (hidden) bar window; `onReady` is called when its page can take what to draw. */
  createWindow: (onReady: () => void) => BarWindow
  /** Physical pixels (what Windows reports) to the device-independent pixels the window is placed in. */
  toDip: (rect: PhysicalRect) => ScreenRect
  scheduler: Scheduler
  /** Something about the bar failed in the background. Said once per distinct failure. */
  report: (message: string) => void
}

/** How often the place, the z-order and "is something fullscreen" are looked at while the bar is wanted. */
export const BAR_TICK_MS = 300

const sameRect = (a: ScreenRect, b: ScreenRect): boolean => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height

export class TaskbarBar {
  private items: TaskbarItem[] = []
  private enabled = false
  private win: BarWindow | null = null
  private ready = false
  private light = false
  private timer: unknown = null
  private lastFailure: string | null = null

  constructor(private readonly d: TaskbarBarDeps) {}

  /** What to show now. An empty list or `enabled: false` hides the bar and stops its timer. */
  update(items: TaskbarItem[], enabled: boolean): void {
    this.items = items
    this.enabled = enabled
    if (!this.wanted()) {
      if (this.timer !== null) this.d.scheduler.clearInterval(this.timer)
      this.timer = null
      this.hide()
      return
    }
    this.push()
    this.tick()
    this.timer ??= this.d.scheduler.setInterval(() => this.tick(), BAR_TICK_MS)
  }

  stop(): void {
    if (this.timer !== null) this.d.scheduler.clearInterval(this.timer)
    this.timer = null
    if (this.win && !this.win.isDestroyed()) this.win.destroy()
    this.win = null
    this.ready = false
  }

  private wanted(): boolean {
    return this.enabled && this.items.length > 0
  }

  private hide(): void {
    if (this.win && !this.win.isDestroyed() && this.win.isVisible()) this.win.hide()
  }

  private push(): void {
    if (this.win && this.ready && !this.win.isDestroyed()) this.win.send({ items: this.items, light: this.light })
  }

  private tick(): void {
    try {
      this.place()
      this.lastFailure = null
    } catch (err) {
      const text = t('battery.report.taskbar', { error: err instanceof Error ? err.message : String(err) })
      if (text !== this.lastFailure) this.d.report(text)
      this.lastFailure = text
    }
  }

  private place(): void {
    const rects = this.d.native.rects()
    if (!rects || this.d.native.fullscreenInFront()) return this.hide()
    const target = placeTaskbarBar(this.d.toDip(rects.taskbar), rects.notifyArea ? this.d.toDip(rects.notifyArea) : null, this.items.length)
    if (!target) return this.hide()
    if (!this.win || this.win.isDestroyed()) {
      this.ready = false
      this.win = this.d.createWindow(() => {
        this.ready = true
        this.push()
      })
    }
    const light = this.d.native.taskbarIsLight()
    if (light !== this.light) {
      this.light = light
      this.push()
    }
    if (!sameRect(this.win.getBounds(), target)) this.win.setBounds(target)
    if (!this.win.isVisible()) this.win.showInactive()
    const hwnd = this.win.handle()
    if (this.d.native.taskbarAbove(hwnd)) this.d.native.raise(hwnd)
  }
}
// battery: end
