/**
 * Editing shortcuts for text fields. Pure functions (no DOM types) so they are
 * unit tested; the renderer wires them to keydown (src/renderer/src/edit-shortcuts.ts)
 * and the main process runs the command (src/main/edit.ts).
 */
import type { EditCommand } from './types'

export interface KeyLike {
  key: string
  ctrlKey: boolean
  shiftKey: boolean
  altKey: boolean
  metaKey: boolean
}

/** Which editing command a key press means, or null. Other Ctrl+Shift+letter combos are left alone. */
export function editCommandForKey(e: KeyLike): EditCommand | null {
  if (e.altKey || e.metaKey) return null
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key
  if (e.ctrlKey && !e.shiftKey) {
    switch (key) {
      case 'v':
        return 'paste'
      case 'c':
        return 'copy'
      case 'x':
        return 'cut'
      case 'a':
        return 'selectAll'
      case 'z':
        return 'undo'
      case 'y':
        return 'redo'
      case 'Insert':
        return 'copy'
      default:
        return null
    }
  }
  if (e.ctrlKey && e.shiftKey) return key === 'z' ? 'redo' : null
  if (e.shiftKey) {
    if (key === 'Insert') return 'paste'
    if (key === 'Delete') return 'cut'
  }
  return null
}

export interface ElementLike {
  tagName?: string
  type?: string
  isContentEditable?: boolean
  disabled?: boolean
  readOnly?: boolean
}

const TEXT_INPUT_TYPES = new Set(['', 'text', 'search', 'url', 'tel', 'email', 'password', 'number'])

/** True for an enabled, writable text input, a textarea or a contenteditable element. */
export function isEditableElement(el: ElementLike | null | undefined): boolean {
  if (!el) return false
  if (el.disabled || el.readOnly) return false
  const tag = (el.tagName ?? '').toUpperCase()
  if (tag === 'TEXTAREA') return true
  if (tag === 'INPUT') return TEXT_INPUT_TYPES.has((el.type ?? '').toLowerCase())
  return el.isContentEditable === true
}
