/** Checks for the Settings page, in plain words, so a wrong entry is explained instead of a raw validation error. */
import type { Translate } from '../../../shared/i18n'
import type { Settings } from '../../../shared/schemas'
import { pretty } from '../format'

export const MAX_ZAPRET_DIR = 260

/** What is sent for the Zapret folder: trimmed, and without the quotes Explorer's "Copy as path" puts around it. */
export function normalizeZapretDir(raw: string): string {
  let v = raw.trim()
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1).trim()
  return v
}

/** Why this cannot be the Zapret folder, or null when it can. An empty field has a message too: Save must stay off. */
export function zapretDirProblem(raw: string, t: Translate): string | null {
  const v = normalizeZapretDir(raw)
  if (v === '') return t('settings.zapret.empty')
  if (v.length > MAX_ZAPRET_DIR) return t('settings.zapret.tooLong', { length: v.length, max: MAX_ZAPRET_DIR })
  if (/[<>|*?"]/.test(v)) return t('settings.zapret.badChars')
  if (!/^[A-Za-z]:[\\/]/.test(v) && !/^\\\\[^\\]+\\[^\\]+/.test(v)) return t('settings.zapret.notFull')
  return null
}

export type HotkeyOwner = 'overlay' | 'gamma' | 'crosshair'

/** The other app hotkey that already uses this combination, as a sentence, or null. */
export function hotkeyConflict(settings: Pick<Settings, 'overlay' | 'gamma' | 'crosshair'>, owner: HotkeyOwner, accelerator: string, t: Translate): string | null {
  const same = (a: string): boolean => a.toLowerCase() === accelerator.toLowerCase()
  for (const other of ['overlay', 'gamma', 'crosshair'] as const) {
    if (other === owner) continue
    if (same(settings[other].hotkey)) return t('settings.hotkeys.conflict', { keys: pretty(accelerator), owner: t(`settings.hotkeys.owner.${other}`) })
  }
  return null
}
