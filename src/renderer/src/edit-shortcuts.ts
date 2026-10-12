/**
 * Ctrl+V / Ctrl+C / Ctrl+X / Ctrl+A / Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z /
 * Shift+Insert / Ctrl+Insert / Shift+Delete in text fields. One capture-phase
 * listener hands the command to the main process, which runs it on the
 * focused field. Anything that already handled the key (preventDefault), and
 * anything that is not an editable text field (the hotkey-capture button
 * included), is left alone.
 */
import { editCommandForKey, isEditableElement, type ElementLike } from '../../shared/edit-keys'
import { invoke } from './api'

export function installEditShortcuts(target: Window): void {
  target.addEventListener(
    'keydown',
    (e) => {
      if (e.defaultPrevented || e.isComposing) return
      const command = editCommandForKey(e)
      if (!command) return
      if (!isEditableElement(e.target as ElementLike | null)) return
      e.preventDefault()
      invoke('edit:run', command).catch((err: unknown) => {
        console.error(`edit command ${command} failed:`, err)
      })
    },
    true
  )
}
