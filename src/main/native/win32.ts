/**
 * The few Win32 calls the app makes directly, through koffi (a prebuilt FFI
 * module, nothing is compiled and nothing is injected into other processes).
 *  - Get/SetDeviceGammaRamp on the primary display (gamma light)
 *  - NtSuspendProcess / NtResumeProcess on a PID (game boost "suspend")
 *  - GetForegroundWindow / GetWindowRect / GetWindowThreadProcessId (read only: which window is in
 *    front and where it is, so the crosshair can go on that window's display)
 *  - CreateToolhelp32Snapshot / Process32FirstW / Process32NextW (read only: the process list with
 *    parent PIDs, in-process, so a stalled tasklist.exe can not hold anything up)
 *  - OpenProcess(QUERY_LIMITED) / GetProcessTimes (read only: when a process started, to refuse a
 *    parent PID that was reused by another program)
 *  - EnumWindows / IsWindowVisible / GetWindowRect / DwmGetWindowAttribute (read only: which PIDs own
 *    a real, visible, uncloaked top-level window)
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
  CreateToolhelp32Snapshot: (flags: number, pid: number) => number
  Process32FirstW: (snapshot: number, entry: Buffer) => number
  Process32NextW: (snapshot: number, entry: Buffer) => number
  CloseSnapshot: (snapshot: number) => number
  EnumWindows: (cb: unknown, lparam: number) => number
  IsWindowVisible: (hwnd: unknown) => number
  DwmGetWindowAttribute: (hwnd: unknown, attr: number, value: Uint32Array, size: number) => number
  EnumWindowsProc: unknown
  GetProcessTimes: (h: unknown, creation: Uint32Array, exit: Uint32Array, kernel: Uint32Array, user: Uint32Array) => number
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
  const dwmapi = koffi.load('dwmapi.dll')
  bindings = {
    GetDC: user32.func('void * __stdcall GetDC(void *hWnd)'),
    GetForegroundWindow: user32.func('void * __stdcall GetForegroundWindow()'),
    GetWindowRect: user32.func('int __stdcall GetWindowRect(void *hWnd, _Out_ int32_t *rect)'),
    GetWindowThreadProcessId: user32.func('uint32_t __stdcall GetWindowThreadProcessId(void *hWnd, _Out_ uint32_t *pid)'),
    CreateToolhelp32Snapshot: kernel32.func('intptr_t __stdcall CreateToolhelp32Snapshot(uint32_t flags, uint32_t pid)'),
    Process32FirstW: kernel32.func('int __stdcall Process32FirstW(intptr_t h, _Inout_ uint8_t *entry)'),
    Process32NextW: kernel32.func('int __stdcall Process32NextW(intptr_t h, _Inout_ uint8_t *entry)'),
    CloseSnapshot: kernel32.func('int __stdcall CloseHandle(intptr_t h)'),
    EnumWindowsProc: koffi.proto('int __stdcall GccEnumWindowsProc(void *hwnd, intptr_t lparam)'),
    EnumWindows: user32.func('int __stdcall EnumWindows(GccEnumWindowsProc *cb, intptr_t lparam)'),
    IsWindowVisible: user32.func('int __stdcall IsWindowVisible(void *hwnd)'),
    DwmGetWindowAttribute: dwmapi.func('int32_t __stdcall DwmGetWindowAttribute(void *hwnd, uint32_t attr, _Out_ uint32_t *value, uint32_t size)'),
    ReleaseDC: user32.func('int __stdcall ReleaseDC(void *hWnd, void *hDC)'),
    GetDeviceGammaRamp: gdi32.func('int __stdcall GetDeviceGammaRamp(void *hdc, _Out_ uint16_t *ramp)'),
    SetDeviceGammaRamp: gdi32.func('int __stdcall SetDeviceGammaRamp(void *hdc, uint16_t *ramp)'),
    OpenProcess: kernel32.func('void * __stdcall OpenProcess(uint32_t access, int inherit, uint32_t pid)'),
    GetProcessTimes: kernel32.func('int __stdcall GetProcessTimes(void *h, _Out_ uint32_t *creation, _Out_ uint32_t *exit, _Out_ uint32_t *kernel, _Out_ uint32_t *user)'),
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

export interface ProcessEntry {
  pid: number
  ppid: number
  name: string
}

const TH32CS_SNAPPROCESS = 0x2
// PROCESSENTRY32W on x64: dwSize 0, cntUsage 4, th32ProcessID 8, th32DefaultHeapID 16, th32ModuleID 24,
// cntThreads 28, th32ParentProcessID 32, pcPriClassBase 36, dwFlags 40, szExeFile[260] WCHAR at 44.
const PROCESSENTRY32W_SIZE = 568
const INVALID_SNAPSHOT = -1

/**
 * Every process with its parent PID and image name, read in-process from a Toolhelp snapshot
 * (no child program, so nothing to hang: tasklist.exe could stall for 15 s on a loaded PC).
 */
export function snapshotProcesses(): ProcessEntry[] {
  const b = load()
  const snap = b.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
  if (snap === INVALID_SNAPSHOT || snap === 0) throw new Error(`CreateToolhelp32Snapshot failed (Win32 error ${b.GetLastError()})`)
  try {
    const entry = Buffer.alloc(PROCESSENTRY32W_SIZE)
    entry.writeUInt32LE(PROCESSENTRY32W_SIZE, 0)
    const out: ProcessEntry[] = []
    let ok = b.Process32FirstW(snap, entry)
    if (!ok) throw new Error(`Process32FirstW failed (Win32 error ${b.GetLastError()})`)
    while (ok) {
      const name = entry.toString('utf16le', 44, 44 + 520).split(' ')[0] ?? ''
      out.push({ pid: entry.readUInt32LE(8), ppid: entry.readUInt32LE(32), name })
      ok = b.Process32NextW(snap, entry)
    }
    return out
  } finally {
    b.CloseSnapshot(snap)
  }
}

const PROCESS_QUERY_LIMITED = 0x1000

/**
 * When a process was started, as FILETIME ticks (100 ns), read only. Used to tell a real parent
 * from a reused PID. Null when the process is gone or cannot be opened (a protected process).
 */
export function processCreationTime(pid: number): number | null {
  if (!Number.isInteger(pid) || pid <= 4) return null
  const b = load()
  const h = b.OpenProcess(PROCESS_QUERY_LIMITED, 0, pid)
  if (!h) return null
  try {
    const t = [new Uint32Array(2), new Uint32Array(2), new Uint32Array(2), new Uint32Array(2)] as const
    if (!b.GetProcessTimes(h, t[0], t[1], t[2], t[3])) return null
    return (t[0][1] as number) * 4294967296 + (t[0][0] as number)
  } finally {
    b.CloseHandle(h)
  }
}

const DWMWA_CLOAKED = 14
/** Smaller than this is a helper window, a tray flyout or a tooltip, not a game window. */
const MIN_GAME_WINDOW = { width: 200, height: 120 }

/**
 * The PIDs that own at least one visible, uncloaked top-level window of a plausible size (read
 * only). A program that lives in the tray has none.
 */
export function pidsWithVisibleWindow(): Set<number> {
  const b = load()
  const pids = new Set<number>()
  let failure: Error | null = null
  const cb = koffi.register((hwnd: unknown): number => {
    try {
      if (!b.IsWindowVisible(hwnd)) return 1
      const r = new Int32Array(4)
      if (!b.GetWindowRect(hwnd, r)) return 1
      if ((r[2] ?? 0) - (r[0] ?? 0) < MIN_GAME_WINDOW.width || (r[3] ?? 0) - (r[1] ?? 0) < MIN_GAME_WINDOW.height) return 1
      const cloaked = new Uint32Array(1)
      if (b.DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, cloaked, 4) === 0 && cloaked[0] !== 0) return 1
      const pid = new Uint32Array(1)
      if (b.GetWindowThreadProcessId(hwnd, pid) !== 0 && (pid[0] ?? 0) > 0) pids.add(pid[0] as number)
    } catch (err) {
      failure = err as Error
      return 0
    }
    return 1
  }, koffi.pointer(b.EnumWindowsProc as never))
  try {
    b.EnumWindows(cb, 0)
  } finally {
    koffi.unregister(cb)
  }
  if (failure) throw failure
  return pids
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
