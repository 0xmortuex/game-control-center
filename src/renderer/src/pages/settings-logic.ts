/** Checks for the Settings page, in plain words, so a wrong entry is explained instead of a raw validation error. */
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
export function zapretDirProblem(raw: string): string | null {
  const v = normalizeZapretDir(raw)
  if (v === '') return 'Enter the folder Zapret is in, for example C:\\zapret-v72.10.'
  if (v.length > MAX_ZAPRET_DIR) return `That path is ${v.length} characters long; Windows paths here can be at most ${MAX_ZAPRET_DIR}.`
  if (/[<>|*?"]/.test(v)) return 'A folder path cannot contain any of < > | * ? "'
  if (!/^[A-Za-z]:[\\/]/.test(v) && !/^\\\\[^\\]+\\[^\\]+/.test(v)) return 'Use the full path, starting with a drive letter (C:\\...) or a network share (\\\\server\\share).'
  return null
}

export type HotkeyOwner = 'overlay' | 'gamma' | 'crosshair'

const OWNER_LABEL: Record<HotkeyOwner, string> = { overlay: 'Overlay', gamma: 'Gamma light', crosshair: 'Crosshair' }

/** The other app hotkey that already uses this combination, as a sentence, or null. */
export function hotkeyConflict(settings: Pick<Settings, 'overlay' | 'gamma' | 'crosshair'>, owner: HotkeyOwner, accelerator: string): string | null {
  const same = (a: string): boolean => a.toLowerCase() === accelerator.toLowerCase()
  for (const other of ['overlay', 'gamma', 'crosshair'] as const) {
    if (other === owner) continue
    if (same(settings[other].hotkey)) return `${pretty(accelerator)} is already the ${OWNER_LABEL[other]} hotkey. Pick a different combination.`
  }
  return null
}
