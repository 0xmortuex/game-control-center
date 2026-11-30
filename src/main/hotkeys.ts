/** Global hotkeys (overlay toggle, gamma toggle, crosshair toggle). */
import { globalShortcut } from 'electron'
import type { HotkeyStatus } from '../shared/types'
import { t } from './i18n'

export function pretty(accel: string): string {
  return accel.replace('CommandOrControl', 'Ctrl').replace(/\+/g, ' + ')
}

/** The two calls of Electron's globalShortcut this module needs; a fake is passed in tests. */
export interface ShortcutRegistrar {
  register(accelerator: string, callback: () => void): boolean
  unregisterAll(): void
}

type Feature = keyof HotkeyStatus
const ORDER: Feature[] = ['overlay', 'gamma', 'crosshair']

/** "Ctrl", "Control" and "CommandOrControl" are the same key on Windows; letters are not case sensitive. */
function normalise(accel: string): string {
  return accel
    .split('+')
    .map((p) => (/^(commandorcontrol|control|ctrl)$/i.test(p) ? 'ctrl' : p.toLowerCase()))
    .sort()
    .join('+')
}

function capitalise(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1)
}

export function registerHotkeys(
  keys: Record<Feature, string>,
  handlers: Record<Feature, () => void>,
  disabledReason: string | null,
  registrar: ShortcutRegistrar = globalShortcut
): HotkeyStatus {
  registrar.unregisterAll()
  if (disabledReason) return { overlay: disabledReason, gamma: disabledReason, crosshair: disabledReason }

  const result: HotkeyStatus = { overlay: null, gamma: null, crosshair: null }
  const byKey = new Map<string, Feature[]>()
  for (const f of ORDER) {
    const k = normalise(keys[f])
    byKey.set(k, [...(byKey.get(k) ?? []), f])
  }
  for (const group of byKey.values()) {
    if (group.length < 2) continue
    const name = (f: Feature | undefined): string => (f ? t(`main.hotkeys.feature.${f}`) : '')
    // Three features is the most there are: the list is never longer.
    const message =
      group.length === 2
        ? t('main.hotkeys.clash2', { first: capitalise(name(group[0])), second: name(group[1]) })
        : t('main.hotkeys.clash3', { first: capitalise(name(group[0])), second: name(group[1]), third: name(group[2]) })
    for (const f of group) result[f] = message
  }
  for (const f of ORDER) {
    if (result[f] !== null) continue // in a clash: not registered at all
    const accel = keys[f]
    if (!registrar.register(accel, handlers[f])) result[f] = t('main.hotkeys.taken', { keys: pretty(accel) })
  }
  return result
}
