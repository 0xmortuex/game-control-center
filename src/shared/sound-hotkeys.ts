/**
 * Hotkey rules for sounds: normalising accelerators, refusing combinations the OS owns,
 * and finding conflicts between sounds, categories, "Stop all" and the app's own hotkeys.
 * Pure: the main process asks Windows to register a key only after these checks pass.
 */
import type { SoundsFile } from './sounds'

export type HotkeyOwner =
  | { kind: 'sound'; id: string }
  | { kind: 'stop-all' }
  | { kind: 'category-next'; id: string }
  | { kind: 'category-random'; id: string }

export interface HotkeyBinding {
  owner: HotkeyOwner
  accelerator: string
}

/** A hotkey the rest of the app already owns (overlay, gamma). */
export interface AppHotkey {
  /** How it is named in a message, e.g. "the overlay hotkey". */
  name: string
  accelerator: string
}

export function ownerKey(o: HotkeyOwner): string {
  return o.kind === 'stop-all' ? 'stop-all' : `${o.kind}:${o.id}`
}

const MODIFIER_ORDER = ['Ctrl', 'Alt', 'Shift', 'Super']

/** "Control+shift+a" -> "Ctrl+Shift+A"; Ctrl, Control and CommandOrControl are one key on Windows. */
export function normalizeAccelerator(accel: string): string {
  const mods = new Set<string>()
  let key = ''
  for (const raw of accel.split('+')) {
    const p = raw.trim().toLowerCase()
    if (p === 'commandorcontrol' || p === 'control' || p === 'ctrl' || p === 'cmdorctrl') mods.add('Ctrl')
    else if (p === 'alt') mods.add('Alt')
    else if (p === 'shift') mods.add('Shift')
    else if (p === 'super' || p === 'meta' || p === 'win') mods.add('Super')
    else key = p.toUpperCase()
  }
  return [...MODIFIER_ORDER.filter((m) => mods.has(m)), key].join('+')
}

/** "Ctrl + Shift + A" for messages. */
export function prettyAccelerator(accel: string): string {
  return normalizeAccelerator(accel)
    .split('+')
    .map((p) => (p.length > 3 && !MODIFIER_ORDER.includes(p) ? p.charAt(0) + p.slice(1).toLowerCase() : p))
    .join(' + ')
}

const EDITING_KEYS: Record<string, string> = { C: 'copy', V: 'paste', X: 'cut', A: 'select all', Z: 'undo', Y: 'redo' }

/** Why Windows or every program owns this combination (so a global hotkey on it is refused), or null. */
export function reservedReason(accel: string): string | null {
  const n = normalizeAccelerator(accel)
  const pretty = prettyAccelerator(accel)
  if (n.split('+').includes('Super')) return `${pretty}: Windows keeps every shortcut that uses the Windows key.`
  if (n === 'Alt+F4') return `${pretty} closes the active window in Windows.`
  if (n === 'Ctrl+Alt+DELETE' || n === 'Ctrl+Shift+ESC' || n === 'Ctrl+Shift+ESCAPE') return `${pretty} is reserved by Windows.`
  const m = /^Ctrl\+([A-Z])$/.exec(n)
  const editing = m ? EDITING_KEYS[m[1] ?? ''] : undefined
  if (editing) return `${pretty} is "${editing}" in every program; a global hotkey on it would break it everywhere.`
  return null
}

export function collectBindings(file: SoundsFile): HotkeyBinding[] {
  const out: HotkeyBinding[] = []
  if (file.settings.stopAllHotkey) out.push({ owner: { kind: 'stop-all' }, accelerator: file.settings.stopAllHotkey })
  for (const s of file.sounds) if (s.hotkey) out.push({ owner: { kind: 'sound', id: s.id }, accelerator: s.hotkey })
  for (const c of file.categories) {
    if (c.nextHotkey) out.push({ owner: { kind: 'category-next', id: c.id }, accelerator: c.nextHotkey })
    if (c.randomHotkey) out.push({ owner: { kind: 'category-random', id: c.id }, accelerator: c.randomHotkey })
  }
  return out
}

export function ownerLabel(file: SoundsFile, o: HotkeyOwner): string {
  switch (o.kind) {
    case 'stop-all':
      return 'Stop all'
    case 'sound':
      return `the sound "${file.sounds.find((s) => s.id === o.id)?.name ?? o.id}"`
    case 'category-next':
      return `the "${file.categories.find((c) => c.id === o.id)?.name ?? o.id}" category (play next)`
    case 'category-random':
      return `the "${file.categories.find((c) => c.id === o.id)?.name ?? o.id}" category (play random)`
  }
}

/**
 * Can `owner` use `accel`? Returns the reason it cannot (reserved by Windows, used by the
 * overlay/gamma hotkey, or used by another sound action), or null.
 */
export function checkAssignment(accel: string, owner: HotkeyOwner, file: SoundsFile, app: readonly AppHotkey[]): string | null {
  const reserved = reservedReason(accel)
  if (reserved) return reserved
  const n = normalizeAccelerator(accel)
  const pretty = prettyAccelerator(accel)
  const appHit = app.find((a) => normalizeAccelerator(a.accelerator) === n)
  if (appHit) return `${pretty} is already used by ${appHit.name}.`
  for (const b of collectBindings(file)) {
    if (ownerKey(b.owner) === ownerKey(owner)) continue
    if (normalizeAccelerator(b.accelerator) === n) return `${pretty} is already used by ${ownerLabel(file, b.owner)}.`
  }
  return null
}

/** Problems already present in a stored file: the later user of a clashing key is the one flagged. */
export function findProblems(file: SoundsFile, app: readonly AppHotkey[]): Map<string, string> {
  const problems = new Map<string, string>()
  const seen = new Map<string, HotkeyOwner>()
  for (const b of collectBindings(file)) {
    const key = ownerKey(b.owner)
    const reserved = reservedReason(b.accelerator)
    const n = normalizeAccelerator(b.accelerator)
    const appHit = app.find((a) => normalizeAccelerator(a.accelerator) === n)
    const first = seen.get(n)
    if (reserved) problems.set(key, reserved)
    else if (appHit) problems.set(key, `${prettyAccelerator(b.accelerator)} is already used by ${appHit.name}.`)
    else if (first) problems.set(key, `${prettyAccelerator(b.accelerator)} is already used by ${ownerLabel(file, first)}.`)
    else seen.set(n, b.owner)
  }
  return problems
}
