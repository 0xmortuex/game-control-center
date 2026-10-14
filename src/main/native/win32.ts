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
  // boost2: begin
  GetProcessInformation: (h: unknown, cls: number, info: Uint32Array, size: number) => number
  SetProcessInformation: (h: unknown, cls: number, info: Uint32Array, size: number) => number
  GetSystemCpuSetInformation: (buf: Uint8Array | null, len: number, returned: Uint32Array, process: unknown, flags: number) => number
  GetProcessDefaultCpuSets: (h: unknown, ids: Uint32Array | null, count: number, required: Uint32Array) => number
  SetProcessDefaultCpuSets: (h: unknown, ids: Uint32Array | null, count: number) => number
  NtSetTimerResolution: (desired: number, set: number, current: Uint32Array) => number
  NtQueryTimerResolution: (min: Uint32Array, max: Uint32Array, current: Uint32Array) => number
  // boost2: end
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
    NtResumeProcess: ntdll.func('int32_t __stdcall NtResumeProcess(void *h)'),
    // boost2: begin
    GetProcessInformation: kernel32.func('int __stdcall GetProcessInformation(void *h, int cls, _Out_ uint32_t *info, uint32_t size)'),
    SetProcessInformation: kernel32.func('int __stdcall SetProcessInformation(void *h, int cls, uint32_t *info, uint32_t size)'),
    GetSystemCpuSetInformation: kernel32.func('int __stdcall GetSystemCpuSetInformation(_Out_ uint8_t *buf, uint32_t len, _Out_ uint32_t *returned, void *process, uint32_t flags)'),
    GetProcessDefaultCpuSets: kernel32.func('int __stdcall GetProcessDefaultCpuSets(void *h, _Out_ uint32_t *ids, uint32_t count, _Out_ uint32_t *required)'),
    SetProcessDefaultCpuSets: kernel32.func('int __stdcall SetProcessDefaultCpuSets(void *h, uint32_t *ids, uint32_t count)'),
    NtSetTimerResolution: ntdll.func('int32_t __stdcall NtSetTimerResolution(uint32_t desired, uint8_t set, _Out_ uint32_t *current)'),
    NtQueryTimerResolution: ntdll.func('int32_t __stdcall NtQueryTimerResolution(_Out_ uint32_t *min, _Out_ uint32_t *max, _Out_ uint32_t *current)')
    // boost2: end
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

// boost2: begin
const PROCESS_SET_INFORMATION = 0x0200
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
const PROCESS_SET_LIMITED_INFORMATION = 0x2000
const ProcessPowerThrottling = 4
const POWER_THROTTLING_VERSION = 1

function openChecked(b: Bindings, pid: number, access: number, what: string): unknown {
  if (!Number.isInteger(pid) || pid <= 4) throw new Error(`refusing to touch PID ${pid}`)
  const h = b.OpenProcess(access, 0, pid)
  if (!h) throw new Error(`OpenProcess(${pid}) for ${what} failed (Win32 error ${b.GetLastError()}); the process may have exited or run with more rights than this app`)
  return h
}

/** PROCESS_POWER_THROTTLING_STATE of a process (EcoQoS): the control and state masks. */
export function getProcessPowerThrottling(pid: number): { controlMask: number; stateMask: number } {
  const b = load()
  const h = openChecked(b, pid, PROCESS_QUERY_LIMITED_INFORMATION, 'reading power throttling')
  try {
    const info = new Uint32Array([POWER_THROTTLING_VERSION, 0, 0])
    if (!b.GetProcessInformation(h, ProcessPowerThrottling, info, 12)) throw new Error(`GetProcessInformation(${pid}) failed (Win32 error ${b.GetLastError()})`)
    return { controlMask: info[1] ?? 0, stateMask: info[2] ?? 0 }
  } finally {
    b.CloseHandle(h)
  }
}

export function setProcessPowerThrottling(pid: number, controlMask: number, stateMask: number): void {
  const b = load()
  const h = openChecked(b, pid, PROCESS_SET_INFORMATION | PROCESS_QUERY_LIMITED_INFORMATION, 'setting power throttling')
  try {
    const info = new Uint32Array([POWER_THROTTLING_VERSION, controlMask >>> 0, stateMask >>> 0])
    if (!b.SetProcessInformation(h, ProcessPowerThrottling, info, 12)) throw new Error(`SetProcessInformation(${pid}) failed (Win32 error ${b.GetLastError()})`)
  } finally {
    b.CloseHandle(h)
  }
}

/** The raw CPU set records of this PC (read only). */
export function readSystemCpuSets(): { buffer: Uint8Array; length: number } {
  const b = load()
  const returned = new Uint32Array(1)
  b.GetSystemCpuSetInformation(null, 0, returned, null, 0) // asks for the size
  const size = returned[0] ?? 0
  if (size === 0) throw new Error('GetSystemCpuSetInformation reported no CPU sets')
  const buffer = new Uint8Array(size)
  if (!b.GetSystemCpuSetInformation(buffer, size, returned, null, 0)) throw new Error(`GetSystemCpuSetInformation failed (Win32 error ${b.GetLastError()})`)
  return { buffer, length: returned[0] ?? size }
}

export function getProcessDefaultCpuSets(pid: number): number[] {
  const b = load()
  const h = openChecked(b, pid, PROCESS_QUERY_LIMITED_INFORMATION, 'reading the CPU set')
  try {
    const required = new Uint32Array(1)
    b.GetProcessDefaultCpuSets(h, null, 0, required)
    const n = required[0] ?? 0
    if (n === 0) return []
    const ids = new Uint32Array(n)
    if (!b.GetProcessDefaultCpuSets(h, ids, n, required)) throw new Error(`GetProcessDefaultCpuSets(${pid}) failed (Win32 error ${b.GetLastError()})`)
    return [...ids].slice(0, required[0] ?? n)
  } finally {
    b.CloseHandle(h)
  }
}

/** An empty list clears the default CPU set ("any core"). */
export function setProcessDefaultCpuSets(pid: number, ids: readonly number[]): void {
  const b = load()
  const h = openChecked(b, pid, PROCESS_SET_LIMITED_INFORMATION, 'setting the CPU set')
  try {
    const ok = ids.length === 0 ? b.SetProcessDefaultCpuSets(h, null, 0) : b.SetProcessDefaultCpuSets(h, new Uint32Array(ids), ids.length)
    if (!ok) throw new Error(`SetProcessDefaultCpuSets(${pid}) failed (Win32 error ${b.GetLastError()})`)
  } finally {
    b.CloseHandle(h)
  }
}

/** Current system timer resolution in 100 ns units (read only). */
export function queryTimerResolution(): { min: number; max: number; current: number } {
  const b = load()
  const min = new Uint32Array(1)
  const max = new Uint32Array(1)
  const cur = new Uint32Array(1)
  const status = b.NtQueryTimerResolution(min, max, cur)
  if (status !== 0) throw new Error(`NtQueryTimerResolution failed with NTSTATUS 0x${(status >>> 0).toString(16)}`)
  return { min: min[0] ?? 0, max: max[0] ?? 0, current: cur[0] ?? 0 }
}

/** STATUS_TIMER_RESOLUTION_NOT_SET: a release of a request that was never made, or was already given back. */
export const STATUS_TIMER_RESOLUTION_NOT_SET = 0xc0000245

export class NtStatusError extends Error {
  override name = 'NtStatusError'
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message)
  }
}

/** Ask for (set true) or give back (set false) a timer resolution for THIS process. Returns the resolution now in force. */
export function setTimerResolution(hundredNs: number, set: boolean): number {
  const b = load()
  const cur = new Uint32Array(1)
  const status = b.NtSetTimerResolution(hundredNs, set ? 1 : 0, cur)
  if (status !== 0) throw new NtStatusError(`NtSetTimerResolution failed with NTSTATUS 0x${(status >>> 0).toString(16)}`, status >>> 0)
  return cur[0] ?? 0
}
// boost2: end
