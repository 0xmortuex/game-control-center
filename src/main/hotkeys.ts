/** Global hotkeys (overlay toggle, gamma toggle). */
import { globalShortcut } from 'electron'
import type { HotkeyStatus } from '../shared/types'

export function pretty(accel: string): string {
  return accel.replace('CommandOrControl', 'Ctrl').replace(/\+/g, ' + ')
}

export function registerHotkeys(
  keys: { overlay: string; gamma: string },
  handlers: { overlay: () => void; gamma: () => void },
  disabledReason: string | null
): HotkeyStatus {
  globalShortcut.unregisterAll()
  if (disabledReason) return { overlay: disabledReason, gamma: disabledReason }
  if (keys.overlay === keys.gamma) {
    return { overlay: 'Overlay and gamma use the same hotkey; pick two different ones.', gamma: 'Overlay and gamma use the same hotkey; pick two different ones.' }
  }
  const one = (accel: string, fn: () => void): string | null =>
    globalShortcut.register(accel, fn) ? null : `${pretty(accel)} is already taken by another app; choose another in Settings.`
  return { overlay: one(keys.overlay, handlers.overlay), gamma: one(keys.gamma, handlers.gamma) }
}
