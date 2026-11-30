/**
 * What the battery readers need from USB HID, as an interface: the real one is hid-win.ts (Windows, through
 * koffi); tests pass a fake.
 *
 * Nothing here blocks: every wait is a promise, because this runs in the main process.
 */
// battery: begin
export interface HidId {
  vid: number
  pid: number
}

/** One top-level collection of a plugged-in device (Windows opens each as its own file). */
export interface HidCollection extends HidId {
  path: string
  /** The USB interface number (the "mi_03" of the path); null for a device with one interface. */
  iface: number | null
  usagePage: number
  usage: number
  /** Report lengths in bytes, with the report id byte; 0 = the collection has none of that kind. */
  inLen: number
  outLen: number
  featLen: number
}

export interface HidPort {
  /** Send an output report. `bytes` starts with the report id (0 when the device uses none); it is padded to the report length. */
  write(bytes: readonly number[]): Promise<void>
  /**
   * The next input report (with its report id byte), or null when none came in time (or the port was closed
   * meanwhile). A report that arrives after the wait gave up is kept for the next call. `pollMs` is how often the
   * wait looks whether one came; a long-lived listener passes a larger value than the default.
   */
  read(timeoutMs: number, pollMs?: number): Promise<Uint8Array | null>
  /** Send a feature report; `bytes` starts with the report id and is padded to the report length. */
  setFeature(bytes: readonly number[]): Promise<void>
  /** Read the feature report with this id (with its report id byte). */
  getFeature(reportId: number): Promise<Uint8Array>
  close(): void
}

export interface HidBus {
  /** The collections of these devices that are plugged in now. Cheap enough to call every couple of seconds. */
  list(ids: readonly HidId[]): HidCollection[]
  /** Open a collection. Raises when Windows refuses (the device was just unplugged). */
  open(c: HidCollection): HidPort
}

export const sameId = (a: HidId, b: HidId): boolean => a.vid === b.vid && a.pid === b.pid
// battery: end
