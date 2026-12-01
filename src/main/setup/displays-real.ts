/**
 * Every display attached to the desktop and the modes its driver lists: EnumDisplayDevicesW and
 * EnumDisplaySettingsW through koffi. Read-only (nothing here calls ChangeDisplaySettings). Loaded
 * lazily so tests never touch it; the decision about the rates is in checks.ts.
 */
import koffi from 'koffi'
import type { DisplayFact, DisplayMode } from './checks'

const ENUM_CURRENT_SETTINGS = 0xffffffff
const DISPLAY_DEVICE_ATTACHED_TO_DESKTOP = 0x1
const DISPLAY_DEVICE_PRIMARY_DEVICE = 0x4
const DISPLAY_DEVICE_MIRRORING_DRIVER = 0x8

// DISPLAY_DEVICEW: cb (4), DeviceName WCHAR[32], DeviceString WCHAR[128], StateFlags, DeviceID WCHAR[128], DeviceKey WCHAR[128].
const DD_SIZE = 840
const DD_OFF_NAME = 4
const DD_OFF_FLAGS = 324

// DEVMODEW is 220 bytes; only these fields are read (byte offsets), as in extras/display-real.ts.
const DEVMODE_SIZE = 220
const OFF_SIZE = 68
const OFF_BITS = 168
const OFF_WIDTH = 172
const OFF_HEIGHT = 176
const OFF_FREQ = 184

interface Bindings {
  enumDevices: (device: null, index: number, dd: Uint8Array, flags: number) => number
  enumSettings: (device: string, mode: number, devmode: Uint8Array) => number
}

let bindings: Bindings | null = null

function load(): Bindings {
  if (bindings) return bindings
  const user32 = koffi.load('user32.dll')
  bindings = {
    enumDevices: user32.func('int __stdcall EnumDisplayDevicesW(const char16_t *device, uint32_t index, _Inout_ uint8_t *dd, uint32_t flags)'),
    enumSettings: user32.func('int __stdcall EnumDisplaySettingsW(const char16_t *device, uint32_t mode, _Inout_ uint8_t *devmode)')
  } as Bindings
  return bindings
}

function wide(b: Uint8Array, offset: number, chars: number): string {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength)
  let s = ''
  for (let i = 0; i < chars; i++) {
    const c = v.getUint16(offset + 2 * i, true)
    if (c === 0) break
    s += String.fromCharCode(c)
  }
  return s
}

function devMode(): Uint8Array {
  const b = new Uint8Array(DEVMODE_SIZE)
  new DataView(b.buffer).setUint16(OFF_SIZE, DEVMODE_SIZE, true)
  return b
}

function toMode(b: Uint8Array): DisplayMode {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength)
  return { width: v.getUint32(OFF_WIDTH, true), height: v.getUint32(OFF_HEIGHT, true), bitsPerPixel: v.getUint32(OFF_BITS, true), refreshHz: v.getUint32(OFF_FREQ, true) }
}

/** Raises when Windows cannot give the current mode of an attached display. */
export function listActiveDisplays(): DisplayFact[] {
  const w = load()
  const out: DisplayFact[] = []
  for (let i = 0; i < 64; i++) {
    const dd = new Uint8Array(DD_SIZE)
    new DataView(dd.buffer).setUint32(0, DD_SIZE, true)
    if (!w.enumDevices(null, i, dd, 0)) break
    const flags = new DataView(dd.buffer).getUint32(DD_OFF_FLAGS, true)
    if ((flags & DISPLAY_DEVICE_ATTACHED_TO_DESKTOP) === 0 || (flags & DISPLAY_DEVICE_MIRRORING_DRIVER) !== 0) continue
    const device = wide(dd, DD_OFF_NAME, 32)
    const cur = devMode()
    if (!w.enumSettings(device, ENUM_CURRENT_SETTINGS, cur)) throw new Error(`EnumDisplaySettings could not read the current mode of ${device}`)
    const modes: DisplayMode[] = []
    for (let m = 0; m < 5000; m++) {
      const b = devMode()
      if (!w.enumSettings(device, m, b)) break
      modes.push(toMode(b))
    }
    out.push({ device, primary: (flags & DISPLAY_DEVICE_PRIMARY_DEVICE) !== 0, current: toMode(cur), modes })
  }
  return out
}
