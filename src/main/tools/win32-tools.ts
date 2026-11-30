/**
 * The Win32 calls the Tools page makes, through koffi (already a dependency;
 * a prebuilt FFI module, nothing compiled, nothing injected into other
 * processes). Loaded lazily so tests and non-Windows tooling never touch it.
 *
 *  - CreateToolhelp32Snapshot / Process32*: the list of processes (read-only)
 *  - GetProcessMemoryInfo, QueryFullProcessImageName: working set, private bytes, path (read-only)
 *  - GetPerformanceInfo: RAM total/available, commit, system cache (read-only)
 *  - EmptyWorkingSet: the one write, on an explicit click, for chosen processes only
 *  - SHQueryRecycleBin (read-only) and SHEmptyRecycleBin (explicit click only)
 */
import koffi from 'koffi'
import { t } from '../i18n'

const PROCESS_QUERY_INFORMATION = 0x0400
const PROCESS_SET_QUOTA = 0x0100
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
const TH32CS_SNAPPROCESS = 0x2
const SHERB_NOCONFIRMATION = 0x1
const SHERB_NOPROGRESSUI = 0x2
const SHERB_NOSOUND = 0x4

type TypeSpec = Parameters<typeof koffi.sizeof>[0]

interface Bindings {
  snapshot: (flags: number, pid: number) => unknown
  first: (h: unknown, e: Record<string, unknown>) => number
  next: (h: unknown, e: Record<string, unknown>) => number
  closeHandle: (h: unknown) => number
  openProcess: (access: number, inherit: number, pid: number) => unknown
  getMemInfo: (h: unknown, out: Record<string, unknown>, cb: number) => number
  imageName: (h: unknown, flags: number, buf: Uint16Array, size: number[]) => number
  perfInfo: (out: Record<string, unknown>, cb: number) => number
  emptyWs: (h: unknown) => number
  queryBin: (root: null, info: Record<string, unknown>) => number
  emptyBin: (hwnd: null, root: null, flags: number) => number
  lastError: () => number
  entryType: TypeSpec
  memType: TypeSpec
  perfType: TypeSpec
  binType: TypeSpec
}

let b: Bindings | null = null

function load(): Bindings {
  if (b) return b
  const k32 = koffi.load('kernel32.dll')
  const shell32 = koffi.load('shell32.dll')
  const entryType = koffi.struct('GCC_PROCESSENTRY32W', {
    dwSize: 'uint32',
    cntUsage: 'uint32',
    th32ProcessID: 'uint32',
    th32DefaultHeapID: 'uintptr',
    th32ModuleID: 'uint32',
    cntThreads: 'uint32',
    th32ParentProcessID: 'uint32',
    pcPriClassBase: 'int32',
    dwFlags: 'uint32',
    szExeFile: koffi.array('char16', 260, 'String')
  })
  const memType = koffi.struct('GCC_PROCESS_MEMORY_COUNTERS_EX', {
    cb: 'uint32',
    PageFaultCount: 'uint32',
    PeakWorkingSetSize: 'uintptr',
    WorkingSetSize: 'uintptr',
    QuotaPeakPagedPoolUsage: 'uintptr',
    QuotaPagedPoolUsage: 'uintptr',
    QuotaPeakNonPagedPoolUsage: 'uintptr',
    QuotaNonPagedPoolUsage: 'uintptr',
    PagefileUsage: 'uintptr',
    PeakPagefileUsage: 'uintptr',
    PrivateUsage: 'uintptr'
  })
  const perfType = koffi.struct('GCC_PERFORMANCE_INFORMATION', {
    cb: 'uint32',
    CommitTotal: 'uintptr',
    CommitLimit: 'uintptr',
    CommitPeak: 'uintptr',
    PhysicalTotal: 'uintptr',
    PhysicalAvailable: 'uintptr',
    SystemCache: 'uintptr',
    KernelTotal: 'uintptr',
    KernelPaged: 'uintptr',
    KernelNonpaged: 'uintptr',
    PageSize: 'uintptr',
    HandleCount: 'uint32',
    ProcessCount: 'uint32',
    ThreadCount: 'uint32'
  })
  const binType = koffi.struct('GCC_SHQUERYRBINFO', { cbSize: 'uint32', i64Size: 'int64', i64NumItems: 'int64' })
  b = {
    snapshot: k32.func('void * __stdcall CreateToolhelp32Snapshot(uint32_t flags, uint32_t pid)'),
    first: k32.func('int __stdcall Process32FirstW(void *h, _Inout_ GCC_PROCESSENTRY32W *e)'),
    next: k32.func('int __stdcall Process32NextW(void *h, _Inout_ GCC_PROCESSENTRY32W *e)'),
    closeHandle: k32.func('int __stdcall CloseHandle(void *h)'),
    openProcess: k32.func('void * __stdcall OpenProcess(uint32_t access, int inherit, uint32_t pid)'),
    getMemInfo: k32.func('int __stdcall K32GetProcessMemoryInfo(void *h, _Out_ GCC_PROCESS_MEMORY_COUNTERS_EX *p, uint32_t cb)'),
    imageName: k32.func('int __stdcall QueryFullProcessImageNameW(void *h, uint32_t flags, _Out_ uint16_t *buf, _Inout_ uint32_t *size)'),
    perfInfo: k32.func('int __stdcall K32GetPerformanceInfo(_Out_ GCC_PERFORMANCE_INFORMATION *p, uint32_t cb)'),
    emptyWs: k32.func('int __stdcall K32EmptyWorkingSet(void *h)'),
    lastError: k32.func('uint32_t __stdcall GetLastError()'),
    queryBin: shell32.func('int32_t __stdcall SHQueryRecycleBinW(void *root, _Inout_ GCC_SHQUERYRBINFO *info)'),
    emptyBin: shell32.func('int32_t __stdcall SHEmptyRecycleBinW(void *hwnd, void *root, uint32_t flags)'),
    entryType,
    memType,
    perfType,
    binType
  } as unknown as Bindings
  return b
}

export interface RawProcess {
  pid: number
  /** The exe file name from the process snapshot ("chrome.exe"). */
  name: string
  workingSetBytes: number | null
  privateBytes: number | null
  /** Full image path; null when Windows does not let a normal user read it. */
  path: string | null
}

/** Every process, with memory figures where Windows allows reading them. Read-only. */
export function readProcesses(): RawProcess[] {
  const w = load()
  const snap = w.snapshot(TH32CS_SNAPPROCESS, 0)
  if (!snap) throw new Error(t('tools.win32.failed', { api: 'CreateToolhelp32Snapshot', code: w.lastError() }))
  const out: RawProcess[] = []
  try {
    const entry: Record<string, unknown> = { dwSize: koffi.sizeof(w.entryType) }
    let ok = w.first(snap, entry)
    while (ok) {
      const pid = entry['th32ProcessID'] as number
      if (pid !== 0) {
        const name = entry['szExeFile'] as string
        let workingSetBytes: number | null = null
        let privateBytes: number | null = null
        let path: string | null = null
        const h = w.openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
        if (h) {
          try {
            const mem: Record<string, unknown> = { cb: koffi.sizeof(w.memType) }
            if (w.getMemInfo(h, mem, koffi.sizeof(w.memType))) {
              workingSetBytes = Number(mem['WorkingSetSize'])
              privateBytes = Number(mem['PrivateUsage'])
            }
            const buf = new Uint16Array(1024)
            const size = [buf.length]
            if (w.imageName(h, 0, buf, size)) path = Buffer.from(buf.buffer, 0, (size[0] ?? 0) * 2).toString('utf16le')
          } finally {
            w.closeHandle(h)
          }
        }
        out.push({ pid, name, workingSetBytes, privateBytes, path })
      }
      ok = w.next(snap, entry)
    }
  } finally {
    w.closeHandle(snap)
  }
  return out
}

export interface RawMemoryInfo {
  totalBytes: number
  availableBytes: number
  committedBytes: number
  commitLimitBytes: number
  cacheBytes: number
}

export function readMemoryInfo(): RawMemoryInfo {
  const w = load()
  const info: Record<string, unknown> = { cb: koffi.sizeof(w.perfType) }
  if (!w.perfInfo(info, koffi.sizeof(w.perfType))) throw new Error(t('tools.win32.failed', { api: 'GetPerformanceInfo', code: w.lastError() }))
  const page = Number(info['PageSize'])
  const pages = (key: string): number => Number(info[key]) * page
  return {
    totalBytes: pages('PhysicalTotal'),
    availableBytes: pages('PhysicalAvailable'),
    committedBytes: pages('CommitTotal'),
    commitLimitBytes: pages('CommitLimit'),
    cacheBytes: pages('SystemCache')
  }
}

/** Ask Windows to move a process's pages out of its working set. Explicit click only; refuses system PIDs. */
export function emptyWorkingSet(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 4) throw new Error(t('tools.win32.refusePid', { pid }))
  const w = load()
  const h = w.openProcess(PROCESS_SET_QUOTA | PROCESS_QUERY_INFORMATION, 0, pid)
  if (!h) throw new Error(t('tools.win32.openProcess', { pid, code: w.lastError() }))
  try {
    if (!w.emptyWs(h)) throw new Error(`EmptyWorkingSet(${pid}) failed (Win32 error ${w.lastError()})`)
  } finally {
    w.closeHandle(h)
  }
}

export function queryRecycleBin(): { bytes: number; items: number } {
  const w = load()
  const info: Record<string, unknown> = { cbSize: koffi.sizeof(w.binType), i64Size: 0n, i64NumItems: 0n }
  const hr = w.queryBin(null, info)
  if (hr !== 0) throw new Error(t('tools.win32.hresult', { api: 'SHQueryRecycleBin', code: `0x${(hr >>> 0).toString(16)}` }))
  return { bytes: Number(info['i64Size']), items: Number(info['i64NumItems']) }
}

/** Permanently empties the Recycle Bin of every drive. Only ever called after an explicit confirmed click. */
export function emptyRecycleBin(): void {
  const w = load()
  const hr = w.emptyBin(null, null, SHERB_NOCONFIRMATION | SHERB_NOPROGRESSUI | SHERB_NOSOUND)
  // S_OK, or S_FALSE (0x1) when it was already empty; a negative value is a failure.
  if (hr < 0) throw new Error(t('tools.win32.hresult', { api: 'SHEmptyRecycleBin', code: `0x${(hr >>> 0).toString(16)}` }))
}
