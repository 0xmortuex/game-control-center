/**
 * Counter names in the language of this Windows. typeperf.exe only understands the LOCAL
 * names ("\Prozessorinformationen(_Total)\..." on German Windows), but the paths this app
 * wants are English. The performance-counter API (pdh.dll) can add a counter by its English
 * path (PdhAddEnglishCounterW) and then tell its full local path (PdhGetCounterInfoW), which
 * is what is returned here. Nothing is measured; the query is closed again.
 * Loaded lazily through koffi, like the other Win32 calls (see win32.ts).
 */
import koffi from 'koffi'

const PDH_MORE_DATA = 0x800007d2
/** Offset of PDH_COUNTER_INFO_W.szFullPath on 64-bit Windows: 6 DWORDs, then 2 pointers. */
const FULL_PATH_POINTER_OFFSET = 40

interface PdhBindings {
  PdhOpenQueryW: (source: null, user: number, query: unknown[]) => number
  PdhCloseQuery: (query: unknown) => number
  PdhAddEnglishCounterW: (query: unknown, path: string, user: number, counter: unknown[]) => number
  PdhGetCounterInfoW: (counter: unknown, explain: number, size: number[], buf: Buffer | null) => number
}

let pdh: PdhBindings | null = null

function load(): PdhBindings {
  if (pdh) return pdh
  const lib = koffi.load('pdh.dll')
  pdh = {
    PdhOpenQueryW: lib.func('uint32_t __stdcall PdhOpenQueryW(str16 source, uintptr_t user, _Out_ void **query)'),
    PdhCloseQuery: lib.func('uint32_t __stdcall PdhCloseQuery(void *query)'),
    PdhAddEnglishCounterW: lib.func('uint32_t __stdcall PdhAddEnglishCounterW(void *query, str16 path, uintptr_t user, _Out_ void **counter)'),
    PdhGetCounterInfoW: lib.func('uint32_t __stdcall PdhGetCounterInfoW(void *counter, int explain, _Inout_ uint32_t *size, _Out_ uint8_t *buf)')
  } as PdhBindings
  return pdh
}

function hex(code: number): string {
  return `0x${(code >>> 0).toString(16).toUpperCase()}`
}

/** The local-language counter path for an English one (wildcards are kept). Raises with the PDH error code. */
export function localCounterPath(englishPath: string): string {
  if (process.platform !== 'win32') throw new Error('performance counters exist on Windows only')
  const api = load()
  const query: unknown[] = [null]
  const opened = api.PdhOpenQueryW(null, 0, query)
  if (opened !== 0) throw new Error(`PdhOpenQuery failed (${hex(opened)})`)
  try {
    const counter: unknown[] = [null]
    const added = api.PdhAddEnglishCounterW(query[0], englishPath, 0, counter)
    if (added !== 0) throw new Error(`Windows has no performance counter "${englishPath}" (PDH ${hex(added)})`)
    const size = [0]
    const probe = api.PdhGetCounterInfoW(counter[0], 0, size, null)
    if ((probe >>> 0) !== PDH_MORE_DATA || size[0] === undefined || size[0] <= 0) throw new Error(`PdhGetCounterInfo gave an unexpected answer (${hex(probe)})`)
    const buf = Buffer.alloc(size[0])
    const got = api.PdhGetCounterInfoW(counter[0], 0, size, buf)
    if (got !== 0) throw new Error(`PdhGetCounterInfo failed (${hex(got)})`)
    const base = koffi.address(buf)
    const offset = Number(buf.readBigUInt64LE(FULL_PATH_POINTER_OFFSET) - base)
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= buf.length) throw new Error('PdhGetCounterInfo returned a path outside its buffer')
    const text = buf.subarray(offset).toString('utf16le')
    const end = text.indexOf('\0')
    if (end <= 0) throw new Error('PdhGetCounterInfo returned an empty path')
    return text.slice(0, end)
  } finally {
    api.PdhCloseQuery(query[0])
  }
}
