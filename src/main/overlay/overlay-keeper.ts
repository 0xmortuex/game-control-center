/**
 * Keeps the stats overlay window where it can be seen: above the game, on the display the game is
 * on. Pure logic with the window, the clock and Windows faked in tests.
 *
 * Why it is needed: the overlay is an ordinary always-on-top (TOPMOST) window. On Windows every
 * topmost window is in the same band and the one raised last is in front, so a borderless game
 * that raises itself (when it takes focus, when a menu opens, after the app's own window was in
 * front) ends up above the overlay, and nothing raised the overlay again. This re-asserts the
 * level on a slow timer, on focus changes of the app's own windows and when the window in front
 * changes, with moveTop() (SetWindowPos without activation), so the game never loses focus.
 */
import type { OverlayWindowState } from '../../shared/fps-diag'
import type { Scheduler } from '../processes/watcher'

export interface PixelRect {
  x: number
  y: number
  width: number
  height: number
}

export interface KeeperWindow {
  isDestroyed(): boolean
  isVisible(): boolean
  getBounds(): PixelRect
  setPosition(x: number, y: number): void
  setAlwaysOnTop(flag: boolean, level: 'screen-saver'): void
  moveTop(): void
  showInactive(): void
}

export interface KeeperDisplay {
  label: string
  workArea: PixelRect
}

export interface KeeperDeps {
  window: () => KeeperWindow | null
  /** The overlay should be shown right now (the app's own state, not the window's). */
  wanted: () => boolean
  scheduler: Scheduler
  /** The window in front: its PID and screen rectangle in physical pixels. May raise. */
  foreground: () => { pid: number; rect: { left: number; top: number; right: number; bottom: number } } | null
  /** Whether that PID belongs to a running game of the library (its own processes or children). */
  isGameProcess: (pid: number) => boolean
  /** The display that contains a physical-pixel rectangle. */
  displayFor: (rect: { left: number; top: number; right: number; bottom: number }) => KeeperDisplay
  /** Every display, for the "is the window on any screen" check. */
  displays: () => KeeperDisplay[]
  /** Top-left corner of the overlay in a work area, for the chosen corner. */
  place: (workArea: PixelRect) => { x: number; y: number }
  /** SHQueryUserNotificationState now (3 = a full-screen Direct3D program). May raise. Absent: no check. */
  notificationState?: () => number
  /** Image name of a PID, for the notice. */
  programName?: (pid: number) => string | null
  ownPid: number
  now: () => number
  log: (line: string) => void
  problem: (message: string) => void
}

export const KEEP_INTERVAL_MS = 2000
/** QUNS_RUNNING_D3D_FULL_SCREEN of SHQueryUserNotificationState. */
const QUNS_D3D_FULL_SCREEN = 3

/** What the Overlay page and the Doctor say; a hint, because Windows reports 3 for some borderless games too. */
export function exclusiveFullscreenNotice(exe: string): string {
  const base = `Windows reports ${exe} as a full-screen Direct3D program. The overlay cannot be drawn over a game in exclusive fullscreen. In ${exe}, set Display Mode to Fullscreen Windowed (borderless).`
  return /^cs2(\.exe)?$/i.test(exe.trim()) ? `${base} In Counter-Strike 2: Settings > Video > Display Mode > Fullscreen Windowed.` : base
}

export class OverlayKeeper {
  private handle: unknown = null
  private lastFgProblem: string | null = null
  private display: KeeperDisplay | null = null
  private reasserts = 0
  private repaired = 0
  private moved = 0
  private lastReassertAt: number | null = null
  private lastStateProblem: string | null = null
  private exclusive: { pid: number; exe: string } | null = null
  private skippedExclusive = 0

  constructor(private readonly d: KeeperDeps) {}

  start(): void {
    if (this.handle !== null) return
    this.handle = this.d.scheduler.setInterval(() => this.tick('timer'), KEEP_INTERVAL_MS)
  }

  stop(): void {
    if (this.handle === null) return
    this.d.scheduler.clearInterval(this.handle)
    this.handle = null
  }

  /** The app's own window gained or lost focus, or the displays changed: raise now, not in 2 s. */
  nudge(reason: string): void {
    this.tick(reason)
  }

  /** The display the overlay was last placed on (null before it was placed by the keeper). */
  workArea(): PixelRect | null {
    return this.display?.workArea ?? null
  }

  private tick(reason: string): void {
    const win = this.d.window()
    if (!this.d.wanted() || !win || win.isDestroyed()) return
    try {
      const fg = this.d.foreground()
      this.lastFgProblem = null
      if (fg && fg.pid !== this.d.ownPid && this.d.isGameProcess(fg.pid) && fg.rect.right > fg.rect.left && fg.rect.bottom > fg.rect.top) {
        this.followDisplay(win, this.d.displayFor(fg.rect))
        this.checkExclusive(fg.pid)
      } else {
        this.setExclusive(null)
      }
    } catch (err) {
      const text = `Could not read which window is in front, so the overlay stays on its display: ${(err as Error).message}`
      if (this.lastFgProblem !== text) {
        this.lastFgProblem = text
        this.d.problem(text)
      }
    }
    // A game Windows reports as full-screen Direct3D may hide any window: raising and showing the
    // overlay every 2 s would change nothing and only fill the log. The notice says what to do.
    if (this.exclusive !== null) {
      this.skippedExclusive++
      return
    }
    if (!win.isVisible()) {
      // The app says it is shown and Windows says it is not: hidden by something else. Say so, then show it again.
      this.repaired++
      this.d.log(`overlay: the window was hidden while it should be shown (${reason}); showing it again`)
      win.showInactive()
    }
    win.setAlwaysOnTop(true, 'screen-saver')
    win.moveTop()
    this.reasserts++
    this.lastReassertAt = this.d.now()
  }

  /** Asks Windows whether the game in front is a full-screen Direct3D program (needs the optional dependency). */
  private checkExclusive(pid: number): void {
    if (!this.d.notificationState) return
    let state: number | null
    try {
      state = this.d.notificationState()
    } catch (err) {
      const text = `Could not read whether the game is in exclusive fullscreen: ${(err as Error).message}`
      if (this.lastStateProblem !== text) {
        this.lastStateProblem = text
        this.d.problem(text)
      }
      return
    }
    this.lastStateProblem = null
    this.setExclusive(state === QUNS_D3D_FULL_SCREEN ? pid : null)
  }

  private setExclusive(pid: number | null): void {
    if (pid === null) {
      if (this.exclusive !== null) this.d.log(`overlay: ${this.exclusive.exe} is no longer reported as full-screen Direct3D; keeping the overlay on top again`)
      this.exclusive = null
      return
    }
    if (this.exclusive?.pid === pid) return
    let exe = 'the game'
    try {
      exe = this.d.programName?.(pid) ?? exe
    } catch {
      // The name is only for the message; the generic wording is used.
    }
    this.exclusive = { pid, exe }
    this.d.log(`overlay: Windows reports ${exe} (PID ${pid}) as a full-screen Direct3D program, so it may be in exclusive fullscreen and hide the overlay; not re-asserting the window until that changes`)
  }

  private followDisplay(win: KeeperWindow, display: KeeperDisplay): void {
    const target = this.d.place(display.workArea)
    const b = win.getBounds()
    const sameDisplay = this.display !== null && this.display.label === display.label && sameRect(this.display.workArea, display.workArea)
    if (!sameDisplay) this.d.log(`overlay: moved to ${display.label} (the display the game window is on)`)
    if (b.x !== target.x || b.y !== target.y) {
      win.setPosition(target.x, target.y)
      this.moved++
    }
    this.display = display
  }

  /** What the Doctor and the Overlay page say about the real window. */
  state(): OverlayWindowState {
    const win = this.d.window()
    const wanted = this.d.wanted()
    if (!win || win.isDestroyed()) {
      return {
        exists: false,
        wanted,
        isVisible: null,
        bounds: null,
        display: null,
        onScreen: null,
        reasserts: this.reasserts,
        repaired: this.repaired,
        summary: wanted ? 'The overlay window does not exist yet although the overlay is on.' : 'The overlay window does not exist (it is created the first time the overlay is shown).'
      }
    }
    const bounds = win.getBounds()
    const visible = win.isVisible()
    const displays = this.d.displays()
    const containing = displays.find((x) => intersects(bounds, x.workArea)) ?? null
    const where = containing ? containing.label : 'no display (off-screen)'
    const last = this.lastReassertAt === null ? 'never' : `${Math.max(0, Math.round((this.d.now() - this.lastReassertAt) / 1000))} s ago`
    const summary = `Overlay window: exists, Windows reports it ${visible ? 'visible' : 'hidden'}, ${wanted ? 'the app wants it shown' : 'the app wants it hidden'}; at ${bounds.x},${bounds.y} size ${bounds.width}x${bounds.height} on ${where}; kept on top ${this.reasserts} times (last ${last}), shown again ${this.repaired} times, moved ${this.moved} times.`
    return {
      exists: true,
      wanted,
      isVisible: visible,
      bounds,
      display: containing ? containing.label : null,
      onScreen: containing !== null,
      reasserts: this.reasserts,
      repaired: this.repaired,
      ...(this.exclusive !== null ? { exclusiveNotice: exclusiveFullscreenNotice(this.exclusive.exe) } : {}),
      summary: this.skippedExclusive > 0 ? `${summary} Not re-asserted ${this.skippedExclusive} times while the game was reported as full-screen Direct3D.` : summary
    }
  }
}

function sameRect(a: PixelRect, b: PixelRect): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

function intersects(a: PixelRect, b: PixelRect): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y
}
