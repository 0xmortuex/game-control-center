/**
 * USB HID on Windows through koffi (setupapi.dll, hid.dll, kernel32.dll): list the collections of a device, open
 * one, and exchange reports with it. Used only by the battery readers.
 *
 * This runs in the main process, so nothing may block it:
 *  - input and output reports use overlapped I/O; completion is looked at with a zero-length wait on a timer
 *  - feature reports (a control transfer, normally a few ms) run on koffi's worker thread
 * Memory that Windows writes to after a call returned (the OVERLAPPED block, the report buffer) is allocated with
 * koffi.alloc, so it has a fixed address, and it is freed only after the I/O is finished or cancelled.
 *
 * Loaded lazily so tests and non-Windows tooling never touch it.
 */
// battery: begin
import koffi from 'koffi'
import type { HidBus, HidCollection, HidId, HidPort } from './hid'

const GENERIC_READ = 0x80000000
const GENERIC_WRITE = 0x40000000
const FILE_SHARE_READ_WRITE = 0x3
const OPEN_EXISTING = 3
const FILE_FLAG_OVERLAPPED = 0x40000000
const DIGCF_PRESENT = 0x02
const DIGCF_DEVICEINTERFACE = 0x10
const HIDP_STATUS_SUCCESS = 0x00110000
const WAIT_OBJECT_0 = 0
const INVALID_HANDLE = -1
/** sizeof(OVERLAPPED) on 64-bit Windows; hEvent is its last field. */
const OVERLAPPED_SIZE = 32
const OVERLAPPED_EVENT_OFFSET = 24
/** How often a pending read or write is looked at. */
const POLL_MS = 15
const WRITE_TIMEOUT_MS = 1000

type Handle = number
type Async<A extends unknown[], R> = { async: (...args: [...A, (err: Error | null, result: R) => void]) => void }

interface Bindings {
  HidD_GetHidGuid: (guid: Uint8Array) => void
  HidD_GetPreparsedData: (h: Handle, out: unknown[]) => number
  HidD_FreePreparsedData: (pp: unknown) => number
  HidP_GetCaps: (pp: unknown, caps: Buffer) => number
  HidD_SetFeature: Async<[Handle, Buffer, number], number>
  HidD_GetFeature: Async<[Handle, Buffer, number], number>
  SetupDiGetClassDevsW: (guid: Uint8Array, enumerator: null, hwnd: null, flags: number) => Handle
  SetupDiEnumDeviceInterfaces: (set: Handle, devinfo: null, guid: Uint8Array, index: number, data: Buffer) => number
  SetupDiGetDeviceInterfaceDetailW: (set: Handle, data: Buffer, detail: Buffer | null, size: number, required: Uint32Array, devinfo: null) => number
  SetupDiDestroyDeviceInfoList: (set: Handle) => number
  CreateFileW: (name: string, access: number, share: number, sa: null, disposition: number, flags: number, template: Handle) => Handle
  CloseHandle: (h: Handle) => number
  CreateEventW: (sa: null, manual: number, initial: number, name: null) => Handle
  ReadFile: (h: Handle, buf: unknown, len: number, read: null, ov: unknown) => number
  WriteFile: (h: Handle, buf: unknown, len: number, written: null, ov: unknown) => number
  WaitForSingleObject: (h: Handle, ms: number) => number
  GetOverlappedResult: (h: Handle, ov: unknown, n: Uint32Array, wait: number) => number
  CancelIoEx: (h: Handle, ov: unknown) => number
}

let bindings: Bindings | null = null

function load(): Bindings {
  if (bindings) return bindings
  const setupapi = koffi.load('setupapi.dll')
  const hid = koffi.load('hid.dll')
  const k32 = koffi.load('kernel32.dll')
  bindings = {
    HidD_GetHidGuid: hid.func('void __stdcall HidD_GetHidGuid(_Out_ uint8_t *guid)'),
    HidD_GetPreparsedData: hid.func('uint8_t __stdcall HidD_GetPreparsedData(intptr_t h, _Out_ void **pp)'),
    HidD_FreePreparsedData: hid.func('uint8_t __stdcall HidD_FreePreparsedData(void *pp)'),
    HidP_GetCaps: hid.func('int32_t __stdcall HidP_GetCaps(void *pp, _Out_ uint8_t *caps)'),
    HidD_SetFeature: hid.func('uint8_t __stdcall HidD_SetFeature(intptr_t h, uint8_t *buf, uint32_t len)'),
    HidD_GetFeature: hid.func('uint8_t __stdcall HidD_GetFeature(intptr_t h, _Inout_ uint8_t *buf, uint32_t len)'),
    SetupDiGetClassDevsW: setupapi.func('intptr_t __stdcall SetupDiGetClassDevsW(uint8_t *guid, void *enumerator, void *hwnd, uint32_t flags)'),
    SetupDiEnumDeviceInterfaces: setupapi.func('int __stdcall SetupDiEnumDeviceInterfaces(intptr_t set, void *devinfo, uint8_t *guid, uint32_t index, _Inout_ uint8_t *data)'),
    SetupDiGetDeviceInterfaceDetailW: setupapi.func(
      'int __stdcall SetupDiGetDeviceInterfaceDetailW(intptr_t set, uint8_t *ifaceData, _Inout_ uint8_t *detail, uint32_t size, _Out_ uint32_t *required, void *devinfoData)'
    ),
    SetupDiDestroyDeviceInfoList: setupapi.func('int __stdcall SetupDiDestroyDeviceInfoList(intptr_t set)'),
    CreateFileW: k32.func('intptr_t __stdcall CreateFileW(const char16_t *name, uint32_t access, uint32_t share, void *sa, uint32_t disposition, uint32_t flags, intptr_t template)'),
    CloseHandle: k32.func('int __stdcall CloseHandle(intptr_t h)'),
    CreateEventW: k32.func('intptr_t __stdcall CreateEventW(void *sa, int manual, int initial, void *name)'),
    ReadFile: k32.func('int __stdcall ReadFile(intptr_t h, void *buf, uint32_t len, void *read, void *ov)'),
    WriteFile: k32.func('int __stdcall WriteFile(intptr_t h, void *buf, uint32_t len, void *written, void *ov)'),
    WaitForSingleObject: k32.func('uint32_t __stdcall WaitForSingleObject(intptr_t h, uint32_t ms)'),
    GetOverlappedResult: k32.func('int __stdcall GetOverlappedResult(intptr_t h, void *ov, _Out_ uint32_t *n, int wait)'),
    CancelIoEx: k32.func('int __stdcall CancelIoEx(intptr_t h, void *ov)')
  } as Bindings
  return bindings
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function callAsync<A extends unknown[], R>(fn: Async<A, R>, ...args: A): Promise<R> {
  return new Promise((resolve, reject) => {
    fn.async(...args, (err, result) => (err ? reject(err) : resolve(result)))
  })
}

const byteArrays = new Map<number, unknown>()
/** The koffi type "len bytes" (made once per length). */
function bytesType(len: number): unknown {
  let t = byteArrays.get(len)
  if (!t) {
    t = koffi.array('uint8_t', len)
    byteArrays.set(len, t)
  }
  return t
}

/** A zeroed OVERLAPPED with its own manual-reset event, at a fixed address. */
function newOverlapped(b: Bindings): { ov: unknown; ev: Handle } {
  const ev = b.CreateEventW(null, 1, 0, null)
  if (!ev) throw new Error('Windows could not create an event for a device read')
  const ov: unknown = koffi.alloc('uint8_t', OVERLAPPED_SIZE)
  return { ov, ev }
}

function armOverlapped(ov: unknown, ev: Handle): void {
  koffi.encode(ov, bytesType(OVERLAPPED_SIZE) as never, new Uint8Array(OVERLAPPED_SIZE))
  koffi.encode(ov, OVERLAPPED_EVENT_OFFSET, 'intptr_t', ev)
}

/** The device path of every HID collection that is plugged in. */
function listPaths(b: Bindings): string[] {
  const guid = new Uint8Array(16)
  b.HidD_GetHidGuid(guid)
  const set = b.SetupDiGetClassDevsW(guid, null, null, DIGCF_PRESENT | DIGCF_DEVICEINTERFACE)
  if (set === INVALID_HANDLE) throw new Error('Windows could not list the HID devices (SetupDiGetClassDevs failed)')
  const paths: string[] = []
  try {
    for (let i = 0; ; i++) {
      // SP_DEVICE_INTERFACE_DATA: 32 bytes on 64-bit Windows, its size in the first field.
      const data = Buffer.alloc(32)
      data.writeUInt32LE(32, 0)
      if (!b.SetupDiEnumDeviceInterfaces(set, null, guid, i, data)) break
      const need = new Uint32Array(1)
      b.SetupDiGetDeviceInterfaceDetailW(set, data, null, 0, need, null)
      if ((need[0] ?? 0) < 6) continue
      // SP_DEVICE_INTERFACE_DETAIL_DATA_W: cbSize (8 on 64-bit Windows), then the path as UTF-16 from byte 4.
      const detail = Buffer.alloc((need[0] ?? 0) + 8)
      detail.writeUInt32LE(8, 0)
      if (!b.SetupDiGetDeviceInterfaceDetailW(set, data, detail, detail.length, need, null)) continue
      let end = 4
      while (end + 1 < detail.length && detail.readUInt16LE(end) !== 0) end += 2
      paths.push(detail.toString('utf16le', 4, end))
    }
  } finally {
    b.SetupDiDestroyDeviceInfoList(set)
  }
  return paths
}

const ID_IN_PATH = /vid_([0-9a-f]{4})&pid_([0-9a-f]{4})/i
const IFACE_IN_PATH = /&mi_([0-9a-f]{2})/i

/** Usage and report lengths of one collection; null when Windows will not open it at all. */
function readCaps(b: Bindings, path: string): Pick<HidCollection, 'usagePage' | 'usage' | 'inLen' | 'outLen' | 'featLen'> | null {
  // Access 0: enough to ask for the description, and allowed even for the keyboard and mouse collections Windows owns.
  const h = b.CreateFileW(path, 0, FILE_SHARE_READ_WRITE, null, OPEN_EXISTING, 0, 0)
  if (h === INVALID_HANDLE) return null
  try {
    const pp: unknown[] = [null]
    if (!b.HidD_GetPreparsedData(h, pp)) return null
    try {
      // HIDP_CAPS: 64 bytes; the first five 16-bit fields are the ones needed.
      const caps = Buffer.alloc(64)
      if (b.HidP_GetCaps(pp[0], caps) !== HIDP_STATUS_SUCCESS) return null
      return { usage: caps.readUInt16LE(0), usagePage: caps.readUInt16LE(2), inLen: caps.readUInt16LE(4), outLen: caps.readUInt16LE(6), featLen: caps.readUInt16LE(8) }
    } finally {
      b.HidD_FreePreparsedData(pp[0])
    }
  } finally {
    b.CloseHandle(h)
  }
}

class WinHidPort implements HidPort {
  private readonly b = load()
  /** Overlapped handle for input and output reports; opened at the first read or write. */
  private io: Handle | null = null
  /** Plain handle for feature reports; opened at the first feature call. */
  private feat: Handle | null = null
  private readOv: { ov: unknown; ev: Handle } | null = null
  private readBuf: unknown = null
  private reading = false
  private closed = false

  constructor(private readonly c: HidCollection) {
    // Opened here once so that a device that is gone is refused by open(), not by a later read.
    this.feat = this.openHandle(0)
  }

  private openHandle(flags: number): Handle {
    const h = this.b.CreateFileW(this.c.path, GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ_WRITE, null, OPEN_EXISTING, flags, 0)
    if (h === INVALID_HANDLE) throw new Error('Windows refused to open the device (it was unplugged, or another program holds it exclusively)')
    return h
  }

  private ioHandle(): Handle {
    this.io ??= this.openHandle(FILE_FLAG_OVERLAPPED)
    return this.io
  }

  private featHandle(): Handle {
    if (this.closed) throw new Error('The device port is closed')
    this.feat ??= this.openHandle(0)
    return this.feat
  }

  private padded(bytes: readonly number[], len: number, what: string): Buffer {
    if (len === 0) throw new Error(`This device collection has no ${what} report`)
    if (bytes.length > len) throw new Error(`A ${what} report of ${bytes.length} bytes does not fit this device (${len} bytes)`)
    const buf = Buffer.alloc(len)
    buf.set(bytes)
    return buf
  }

  async read(timeoutMs: number, pollMs: number = POLL_MS): Promise<Uint8Array | null> {
    if (this.closed) throw new Error('The device port is closed')
    if (this.c.inLen === 0) throw new Error('This device collection has no input report')
    const h = this.ioHandle()
    if (!this.reading) {
      this.readOv ??= newOverlapped(this.b)
      this.readBuf ??= koffi.alloc('uint8_t', this.c.inLen)
      armOverlapped(this.readOv.ov, this.readOv.ev)
      // FALSE here is the normal "pending". A real failure leaves the event unset, which reads as "nothing came".
      this.b.ReadFile(h, this.readBuf, this.c.inLen, null, this.readOv.ov)
      this.reading = true
    }
    const ov = this.readOv as { ov: unknown; ev: Handle }
    const until = Date.now() + timeoutMs
    for (;;) {
      if (this.b.WaitForSingleObject(ov.ev, 0) === WAIT_OBJECT_0) {
        this.reading = false
        const n = new Uint32Array(1)
        if (!this.b.GetOverlappedResult(h, ov.ov, n, 0)) throw new Error('Reading from the device failed (it was probably unplugged)')
        const len = n[0] ?? 0
        return len === 0 ? new Uint8Array(0) : Uint8Array.from(koffi.decode(this.readBuf, bytesType(len) as never) as ArrayLike<number>)
      }
      const left = until - Date.now()
      if (left <= 0) return null
      await sleep(Math.min(pollMs, left))
      // close() during the wait has already cancelled the read and freed its memory.
      if (this.closed) return null
    }
  }

  async write(bytes: readonly number[]): Promise<void> {
    if (this.closed) throw new Error('The device port is closed')
    const data = this.padded(bytes, this.c.outLen, 'output')
    const h = this.ioHandle()
    const { ov, ev } = newOverlapped(this.b)
    const buf: unknown = koffi.alloc('uint8_t', data.length)
    let finished = false
    try {
      koffi.encode(buf, bytesType(data.length) as never, data)
      armOverlapped(ov, ev)
      this.b.WriteFile(h, buf, data.length, null, ov)
      const until = Date.now() + WRITE_TIMEOUT_MS
      while (this.b.WaitForSingleObject(ev, 0) !== WAIT_OBJECT_0) {
        if (Date.now() >= until) throw new Error('The device did not take the request in time')
        await sleep(5)
      }
      finished = true
      const n = new Uint32Array(1)
      if (!this.b.GetOverlappedResult(h, ov, n, 0)) throw new Error('Sending to the device failed (it was probably unplugged)')
    } finally {
      if (!finished) {
        // Windows may still write to the OVERLAPPED: cancel and wait for that to be over before the memory goes.
        this.b.CancelIoEx(h, ov)
        this.b.GetOverlappedResult(h, ov, new Uint32Array(1), 1)
      }
      this.b.CloseHandle(ev)
      koffi.free(ov)
      koffi.free(buf)
    }
  }

  async setFeature(bytes: readonly number[]): Promise<void> {
    const data = this.padded(bytes, this.c.featLen, 'feature')
    if (!(await callAsync(this.b.HidD_SetFeature, this.featHandle(), data, data.length))) throw new Error('The device refused a feature report')
  }

  async getFeature(reportId: number): Promise<Uint8Array> {
    const data = this.padded([reportId], this.c.featLen, 'feature')
    if (!(await callAsync(this.b.HidD_GetFeature, this.featHandle(), data, data.length))) throw new Error('The device did not return its feature report')
    return new Uint8Array(data)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    if (this.io !== null) {
      // Closing the handle ends every request on it; the wait makes sure Windows is done with the memory below.
      if (this.reading && this.readOv) {
        this.b.CancelIoEx(this.io, this.readOv.ov)
        this.b.GetOverlappedResult(this.io, this.readOv.ov, new Uint32Array(1), 1)
      }
      this.b.CloseHandle(this.io)
    }
    if (this.feat !== null) this.b.CloseHandle(this.feat)
    if (this.readOv) {
      this.b.CloseHandle(this.readOv.ev)
      koffi.free(this.readOv.ov)
    }
    if (this.readBuf !== null) koffi.free(this.readBuf)
    this.io = null
    this.feat = null
    this.readOv = null
    this.readBuf = null
    this.reading = false
  }
}

export function createWinHidBus(): HidBus {
  /**
   * What each collection is, by device path. A path names one plugged-in device instance and its description does
   * not change while it is plugged in, so it is read once (that is the part that opens the device); listing again
   * only walks Windows' device list. An entry goes when its device is unplugged.
   */
  const known = new Map<string, ReturnType<typeof readCaps>>()
  return {
    list(ids: readonly HidId[]): HidCollection[] {
      const b = load()
      const out: HidCollection[] = []
      const present = new Set<string>()
      for (const path of listPaths(b)) {
        const m = ID_IN_PATH.exec(path)
        if (!m) continue
        const vid = parseInt(m[1] as string, 16)
        const pid = parseInt(m[2] as string, 16)
        if (!ids.some((i) => i.vid === vid && i.pid === pid)) continue
        present.add(path)
        let caps = known.get(path)
        if (!caps) {
          // A collection Windows would not open this time is tried again at the next listing.
          caps = readCaps(b, path)
          if (caps) known.set(path, caps)
        }
        if (!caps) continue
        const mi = IFACE_IN_PATH.exec(path)
        out.push({ path, vid, pid, iface: mi ? parseInt(mi[1] as string, 16) : null, ...caps })
      }
      for (const path of [...known.keys()]) if (!present.has(path)) known.delete(path)
      return out
    },
    open: (c) => new WinHidPort(c)
  }
}
// battery: end
