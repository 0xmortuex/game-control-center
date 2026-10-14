/**
 * The real display backend: EnumDisplaySettingsW and ChangeDisplaySettingsExW through koffi, on
 * the primary display only. Loaded lazily so tests never touch it.
 *
 * What it can change: dmDisplayFrequency, and nothing else (width, height and depth are sent
 * with the values Windows just reported). The change uses CDS_FULLSCREEN, which Windows treats as temporary: the
 * saved display settings in the registry are not written, and Windows drops it when this process
 * ends. A mode is first checked with CDS_TEST, and only a rate the display lists for its current
 * resolution and depth is ever tried.
 */
import koffi from 'koffi'
import type { DisplayModeInfo } from '../../shared/extras'
import type { DisplayBackend } from './display'

const ENUM_CURRENT_SETTINGS = 0xffffffff
const DM_BITSPERPEL = 0x00040000
const DM_PELSWIDTH = 0x00080000
const DM_PELSHEIGHT = 0x00100000
const DM_DISPLAYFREQUENCY = 0x00400000
const CDS_TEST = 0x00000002
const CDS_FULLSCREEN = 0x00000004
const DISP_CHANGE_SUCCESSFUL = 0

// DEVMODEW is 220 bytes; only these fields are used (byte offsets).
const DEVMODE_SIZE = 220
const OFF_SIZE = 68
const OFF_FIELDS = 72
const OFF_BITS = 168
const OFF_WIDTH = 172
const OFF_HEIGHT = 176
const OFF_FREQ = 184

interface Bindings {
  enumSettings: (device: null, mode: number, devmode: Uint8Array) => number
  changeSettings: (device: null, devmode: Uint8Array | null, hwnd: null, flags: number, param: null) => number
}

let bindings: Bindings | null = null

function load(): Bindings {
  if (bindings) return bindings
  const user32 = koffi.load('user32.dll')
  bindings = {
    enumSettings: user32.func('int __stdcall EnumDisplaySettingsW(const uint16_t *device, uint32_t mode, _Inout_ uint8_t *devmode)'),
    changeSettings: user32.func('int32_t __stdcall ChangeDisplaySettingsExW(const uint16_t *device, uint8_t *devmode, void *hwnd, uint32_t flags, void *param)')
  } as Bindings
  return bindings
}

function emptyDevMode(): Uint8Array {
  const b = new Uint8Array(DEVMODE_SIZE)
  new DataView(b.buffer).setUint16(OFF_SIZE, DEVMODE_SIZE, true)
  return b
}

function toMode(b: Uint8Array): DisplayModeInfo {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength)
  return {
    width: v.getUint32(OFF_WIDTH, true),
    height: v.getUint32(OFF_HEIGHT, true),
    bitsPerPixel: v.getUint32(OFF_BITS, true),
    refreshHz: v.getUint32(OFF_FREQ, true)
  }
}

function readCurrent(w: Bindings): { mode: DisplayModeInfo; raw: Uint8Array } {
  const raw = emptyDevMode()
  if (!w.enumSettings(null, ENUM_CURRENT_SETTINGS, raw)) throw new Error('EnumDisplaySettings could not read the current display mode')
  return { mode: toMode(raw), raw }
}

/** Win32 returns 0 and 1 for "default" / "hardware default" rates: those are not a number of Hz. */
function usable(hz: number): boolean {
  return hz >= 24
}

export function createRealDisplayBackend(): DisplayBackend {
  return {
    current(): DisplayModeInfo {
      return readCurrent(load()).mode
    },

    supportedHz(): number[] {
      const w = load()
      const cur = readCurrent(w).mode
      const rates = new Set<number>()
      const raw = emptyDevMode()
      for (let i = 0; i < 2000; i++) {
        raw.fill(0)
        new DataView(raw.buffer).setUint16(OFF_SIZE, DEVMODE_SIZE, true)
        if (!w.enumSettings(null, i, raw)) break
        const m = toMode(raw)
        if (m.width === cur.width && m.height === cur.height && m.bitsPerPixel === cur.bitsPerPixel && usable(m.refreshHz)) rates.add(m.refreshHz)
      }
      return [...rates].sort((a, b) => a - b)
    },

    setRefreshHz(hz: number): void {
      const w = load()
      const { raw } = readCurrent(w)
      const view = new DataView(raw.buffer)
      // The request names width, height and depth with the values Windows just reported (so they cannot change)
      // and a new frequency.
      view.setUint32(OFF_FIELDS, DM_BITSPERPEL | DM_PELSWIDTH | DM_PELSHEIGHT | DM_DISPLAYFREQUENCY, true)
      view.setUint32(OFF_FREQ, hz, true)
      const test = w.changeSettings(null, raw, null, CDS_TEST, null)
      if (test !== DISP_CHANGE_SUCCESSFUL) throw new Error(`Windows says ${hz} Hz is not possible right now (display change code ${test})`)
      const r = w.changeSettings(null, raw, null, CDS_FULLSCREEN, null)
      if (r !== DISP_CHANGE_SUCCESSFUL) throw new Error(`Windows did not switch the display to ${hz} Hz (display change code ${r})`)
    },

    resetToSaved(): void {
      const r = load().changeSettings(null, null, null, 0, null)
      if (r !== DISP_CHANGE_SUCCESSFUL) throw new Error(`Windows did not return the display to its saved mode (display change code ${r})`)
    }
  }
}
