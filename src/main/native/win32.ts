/**
 * The few Win32 calls the app makes directly, through koffi (a prebuilt FFI
 * module, nothing is compiled and nothing is injected into other processes).
 *  - Get/SetDeviceGammaRamp on the primary display (gamma light)
 *  - NtSuspendProcess / NtResumeProcess on a PID (game boost "suspend")
 *  - GetForegroundWindow / GetWindowRect / GetWindowThreadProcessId (read only: which window is in
 *    front and where it is, so the crosshair can go on that window's display)
 * Loaded lazily so tests and non-Windows tooling never touch it.
 */
import koffi from 'koffi'

const PROCESS_SUSPEND_RESUME = 0x0800

interface Bindings {
  GetDC: (hwnd: null) => unknown
  ReleaseDC: (hwnd: null, hdc: unknown) => number
  GetDeviceGammaRamp: (hdc: unknown, ramp: Uint16Array) => number
  SetDeviceGammaRamp: (hdc: unknown, ramp: Uint16Array) => number
  OpenProcess: (access: number, inherit: number, pid: number) => unknown
  CloseHandle: (h: unknown) => number
  NtSuspendProcess: (h: unknown) => number
  NtResumeProcess: (h: unknown) => number
  GetLastError: () => number
  GetForegroundWindow: () => unknown
  GetWindowRect: (hwnd: unknown, rect: Int32Array) => number
  GetWindowThreadProcessId: (hwnd: unknown, pid: Uint32Array) => number
}

let bindings: Bindings | null = null

function load(): Bindings {
  if (bindings) return bindings
  const user32 = koffi.load('user32.dll')
  const gdi32 = koffi.load('gdi32.dll')
  const kernel32 = koffi.load('kernel32.dll')
  const ntdll = koffi.load('ntdll.dll')
  bindings = {
    GetDC: user32.func('void * __stdcall GetDC(void *hWnd)'),
    GetForegroundWindow: user32.func('void * __stdcall GetForegroundWindow()'),
    GetWindowRect: user32.func('int __stdcall GetWindowRect(void *hWnd, _Out_ int32_t *rect)'),
    GetWindowThreadProcessId: user32.func('uint32_t __stdcall GetWindowThreadProcessId(void *hWnd, _Out_ uint32_t *pid)'),
    ReleaseDC: user32.func('int __stdcall ReleaseDC(void *hWnd, void *hDC)'),
    GetDeviceGammaRamp: gdi32.func('int __stdcall GetDeviceGammaRamp(void *hdc, _Out_ uint16_t *ramp)'),
    SetDeviceGammaRamp: gdi32.func('int __stdcall SetDeviceGammaRamp(void *hdc, uint16_t *ramp)'),
    OpenProcess: kernel32.func('void * __stdcall OpenProcess(uint32_t access, int inherit, uint32_t pid)'),
    CloseHandle: kernel32.func('int __stdcall CloseHandle(void *h)'),
    GetLastError: kernel32.func('uint32_t __stdcall GetLastError()'),
    NtSuspendProcess: ntdll.func('int32_t __stdcall NtSuspendProcess(void *h)'),
    NtResumeProcess: ntdll.func('int32_t __stdcall NtResumeProcess(void *h)')
  } as Bindings
  return bindings
}

function withScreenDc<T>(fn: (b: Bindings, hdc: unknown) => T): T {
  const b = load()
  const hdc = b.GetDC(null)
  if (!hdc) throw new Error('GetDC(NULL) failed: no screen device context')
  try {
    return fn(b, hdc)
  } finally {
    b.ReleaseDC(null, hdc)
  }
}

export function readGammaRamp(): Uint16Array {
  return withScreenDc((b, hdc) => {
    const ramp = new Uint16Array(768)
    if (!b.GetDeviceGammaRamp(hdc, ramp)) throw new Error(`GetDeviceGammaRamp failed (Win32 error ${b.GetLastError()})`)
    return ramp
  })
}

export function writeGammaRamp(ramp: Uint16Array): void {
  if (ramp.length !== 768) throw new Error('gamma ramp must have 768 entries')
  withScreenDc((b, hdc) => {
    if (!b.SetDeviceGammaRamp(hdc, ramp)) {
      throw new Error(
        `Windows rejected the gamma ramp (Win32 error ${b.GetLastError()}). Try a milder preset; some drivers or HDR mode block gamma changes.`
      )
    }
  })
}

function withProcess(pid: number, fn: (b: Bindings, h: unknown) => void): void {
  if (!Number.isInteger(pid) || pid <= 4) throw new Error(`refusing to touch PID ${pid}`)
  const b = load()
  const h = b.OpenProcess(PROCESS_SUSPEND_RESUME, 0, pid)
  if (!h) throw new Error(`OpenProcess(${pid}) failed (Win32 error ${b.GetLastError()})`)
  try {
    fn(b, h)
  } finally {
    b.CloseHandle(h)
  }
}

export function suspendProcess(pid: number): void {
  withProcess(pid, (b, h) => {
    const status = b.NtSuspendProcess(h)
    if (status !== 0) throw new Error(`NtSuspendProcess(${pid}) failed with NTSTATUS 0x${(status >>> 0).toString(16)}`)
  })
}

export function resumeProcess(pid: number): void {
  withProcess(pid, (b, h) => {
    const status = b.NtResumeProcess(h)
    if (status !== 0) throw new Error(`NtResumeProcess(${pid}) failed with NTSTATUS 0x${(status >>> 0).toString(16)}`)
  })
}

export interface ForegroundWindow {
  pid: number
  /** Screen rectangle in physical pixels. */
  rect: { left: number; top: number; right: number; bottom: number }
}

/** The window in front right now (read only). null when there is none (e.g. the secure desktop). */
export function readForegroundWindow(): ForegroundWindow | null {
  const b = load()
  const hwnd = b.GetForegroundWindow()
  if (!hwnd) return null
  const pid = new Uint32Array(1)
  if (b.GetWindowThreadProcessId(hwnd, pid) === 0) throw new Error(`GetWindowThreadProcessId failed (Win32 error ${b.GetLastError()})`)
  const r = new Int32Array(4)
  if (!b.GetWindowRect(hwnd, r)) throw new Error(`GetWindowRect failed (Win32 error ${b.GetLastError()})`)
  return { pid: pid[0] ?? 0, rect: { left: r[0] ?? 0, top: r[1] ?? 0, right: r[2] ?? 0, bottom: r[3] ?? 0 } }
}
