/**
 * What the taskbar bar needs to know from Windows, through koffi (user32.dll, advapi32.dll). All of it only reads,
 * except `raise`, which puts the app's OWN bar window back above the taskbar without activating it.
 *
 *  - where the taskbar and its notification area (the ^ arrow, the icons, the clock) are
 *  - whether the taskbar currently sits above the bar (clicking the taskbar raises it over every other
 *    always-on-top window)
 *  - whether the window in front covers its whole display (a game or a video: the bar hides then)
 *  - whether the taskbar is light or dark
 *
 * Loaded lazily so tests and non-Windows tooling never touch it.
 */
// battery: begin
import koffi from 'koffi'

export interface PhysicalRect {
  left: number
  top: number
  right: number
  bottom: number
}

export interface TaskbarNative {
  /** The primary taskbar and its notification area, in physical pixels; null when there is no taskbar (Explorer is restarting). */
  rects(): { taskbar: PhysicalRect; notifyArea: PhysicalRect | null } | null
  /** True when the taskbar window is above `hwnd` in the z-order. */
  taskbarAbove(hwnd: bigint): boolean
  /** Put `hwnd` at the top of the always-on-top windows, without activating, moving or resizing it. */
  raise(hwnd: bigint): void
  /** The window in front covers its whole display and is not the desktop or the taskbar itself. */
  fullscreenInFront(): boolean
  /** Windows' "light" taskbar (Settings > Personalisation > Colours). */
  taskbarIsLight(): boolean
}

interface Bindings {
  FindWindowW: (cls: string, title: null) => bigint
  FindWindowExW: (parent: bigint, after: bigint, cls: string, title: null) => bigint
  GetWindowRect: (hwnd: bigint, rect: Int32Array) => number
  GetWindow: (hwnd: bigint, cmd: number) => bigint
  SetWindowPos: (hwnd: bigint, after: bigint, x: number, y: number, cx: number, cy: number, flags: number) => number
  GetForegroundWindow: () => bigint
  GetClassNameW: (hwnd: bigint, buf: Buffer, max: number) => number
  MonitorFromWindow: (hwnd: bigint, flags: number) => bigint
  GetMonitorInfoW: (monitor: bigint, info: Buffer) => number
  RegGetValueW: (key: bigint, subKey: string, value: string, flags: number, type: null, data: Uint32Array, size: Uint32Array) => number
}

const GW_HWNDPREV = 3
const HWND_TOPMOST = -1n
const SWP_NOSIZE = 0x0001
const SWP_NOMOVE = 0x0002
const SWP_NOACTIVATE = 0x0010
const MONITOR_DEFAULTTONEAREST = 2
const HKEY_CURRENT_USER = 0x80000001n
const RRF_RT_REG_DWORD = 0x00000010
/** Windows in front that cover the display without being a game or a video: the desktop, the taskbar, shell surfaces. */
const SHELL_CLASSES = new Set(['Progman', 'WorkerW', 'Shell_TrayWnd', 'Shell_SecondaryTrayWnd', 'NotifyIconOverflowWindow', 'Windows.UI.Core.CoreWindow', 'XamlExplorerHostIslandWindow'])

let bindings: Bindings | null = null

function load(): Bindings {
  if (bindings) return bindings
  const user32 = koffi.load('user32.dll')
  const advapi32 = koffi.load('advapi32.dll')
  bindings = {
    FindWindowW: user32.func('intptr_t __stdcall FindWindowW(const char16_t *cls, const char16_t *title)'),
    FindWindowExW: user32.func('intptr_t __stdcall FindWindowExW(intptr_t parent, intptr_t after, const char16_t *cls, const char16_t *title)'),
    GetWindowRect: user32.func('int __stdcall GetWindowRect(intptr_t hwnd, _Out_ int32_t *rect)'),
    GetWindow: user32.func('intptr_t __stdcall GetWindow(intptr_t hwnd, uint32_t cmd)'),
    SetWindowPos: user32.func('int __stdcall SetWindowPos(intptr_t hwnd, intptr_t after, int x, int y, int cx, int cy, uint32_t flags)'),
    GetForegroundWindow: user32.func('intptr_t __stdcall GetForegroundWindow()'),
    GetClassNameW: user32.func('int __stdcall GetClassNameW(intptr_t hwnd, _Out_ uint8_t *buf, int max)'),
    MonitorFromWindow: user32.func('intptr_t __stdcall MonitorFromWindow(intptr_t hwnd, uint32_t flags)'),
    GetMonitorInfoW: user32.func('int __stdcall GetMonitorInfoW(intptr_t monitor, _Inout_ uint8_t *info)'),
    RegGetValueW: advapi32.func('int32_t __stdcall RegGetValueW(uintptr_t key, const char16_t *subKey, const char16_t *value, uint32_t flags, void *type, _Out_ uint32_t *data, _Inout_ uint32_t *size)')
  } as unknown as Bindings
  return bindings
}

/** koffi hands back a window handle as a number or a bigint; one type from here on. */
const h = (v: number | bigint): bigint => BigInt(v)

function rectOf(b: Bindings, hwnd: bigint): PhysicalRect | null {
  const r = new Int32Array(4)
  if (!b.GetWindowRect(hwnd, r)) return null
  return { left: r[0] as number, top: r[1] as number, right: r[2] as number, bottom: r[3] as number }
}

export function createTaskbarNative(): TaskbarNative {
  return {
    rects() {
      const b = load()
      const taskbarWnd = h(b.FindWindowW('Shell_TrayWnd', null))
      if (taskbarWnd === 0n) return null
      const taskbar = rectOf(b, taskbarWnd)
      if (!taskbar) return null
      const notifyWnd = h(b.FindWindowExW(taskbarWnd, 0n, 'TrayNotifyWnd', null))
      return { taskbar, notifyArea: notifyWnd === 0n ? null : rectOf(b, notifyWnd) }
    },
    taskbarAbove(hwnd) {
      const b = load()
      const taskbarWnd = h(b.FindWindowW('Shell_TrayWnd', null))
      if (taskbarWnd === 0n) return false
      // Walk up from the bar: is the taskbar among the windows above it? (64 steps is far more than the topmost band holds.)
      let at = hwnd
      for (let i = 0; i < 64; i++) {
        at = h(b.GetWindow(at, GW_HWNDPREV))
        if (at === 0n) return false
        if (at === taskbarWnd) return true
      }
      return true
    },
    raise(hwnd) {
      load().SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE)
    },
    fullscreenInFront() {
      const b = load()
      const front = h(b.GetForegroundWindow())
      if (front === 0n) return false
      const name = Buffer.alloc(256 * 2)
      const len = b.GetClassNameW(front, name, 256)
      if (SHELL_CLASSES.has(name.toString('utf16le', 0, len * 2))) return false
      const r = rectOf(b, front)
      if (!r) return false
      // MONITORINFO: cbSize (40), rcMonitor, rcWork, dwFlags.
      const info = Buffer.alloc(40)
      info.writeUInt32LE(40, 0)
      if (!b.GetMonitorInfoW(h(b.MonitorFromWindow(front, MONITOR_DEFAULTTONEAREST)), info)) return false
      return r.left <= info.readInt32LE(4) && r.top <= info.readInt32LE(8) && r.right >= info.readInt32LE(12) && r.bottom >= info.readInt32LE(16)
    },
    taskbarIsLight() {
      const data = new Uint32Array(1)
      const size = new Uint32Array([4])
      const status = load().RegGetValueW(HKEY_CURRENT_USER, 'Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize', 'SystemUsesLightTheme', RRF_RT_REG_DWORD, null, data, size)
      // No such value (an older Windows): the taskbar is dark there.
      return status === 0 && data[0] === 1
    }
  }
}
// battery: end
