/**
 * Editing support the window does not have by itself:
 *  - the right-click menu (Electron has none; every field was a dead end);
 *  - running an editing command on behalf of a keyboard shortcut.
 *
 * Paste reads the text with the main process clipboard and inserts it with
 * webContents.insertText. That does not depend on the page's clipboard
 * permission (this app denies every page permission) or on key bindings.
 */
import { Menu, clipboard, type BrowserWindow, type MenuItemConstructorOptions, type WebContents } from 'electron'
import type { EditCommand } from '../shared/types'

export interface EditFlagsLike {
  canUndo: boolean
  canRedo: boolean
  canCut: boolean
  canCopy: boolean
  canPaste: boolean
  canSelectAll: boolean
}

export interface ContextParamsLike {
  isEditable: boolean
  selectionText: string
  editFlags: EditFlagsLike
}

/** The menu for a right-click: edit menu for fields, Copy for selected static text, nothing otherwise. */
export function buildContextMenuTemplate(p: ContextParamsLike, paste: () => void): MenuItemConstructorOptions[] {
  const f = p.editFlags
  if (p.isEditable) {
    return [
      { role: 'undo', enabled: f.canUndo },
      { role: 'redo', enabled: f.canRedo },
      { type: 'separator' },
      { role: 'cut', enabled: f.canCut },
      { role: 'copy', enabled: f.canCopy },
      { label: 'Paste', enabled: f.canPaste, click: paste },
      { type: 'separator' },
      { role: 'selectAll', enabled: f.canSelectAll }
    ]
  }
  if (p.selectionText.trim() !== '') return [{ role: 'copy', enabled: f.canCopy }]
  return []
}

export function menuLabels(template: readonly MenuItemConstructorOptions[]): string[] {
  const names: Record<string, string> = { undo: 'Undo', redo: 'Redo', cut: 'Cut', copy: 'Copy', paste: 'Paste', selectAll: 'Select all' }
  return template.filter((i) => i.type !== 'separator').map((i) => i.label ?? names[i.role ?? ''] ?? '')
}

/** Insert the clipboard text at the caret (replacing a selection). Does nothing for an empty clipboard. */
export async function pasteText(wc: Pick<WebContents, 'insertText'>, readText: () => Promise<string>): Promise<void> {
  const text = await readText()
  if (text !== '') await wc.insertText(text)
}

export async function runEditCommand(
  wc: Pick<WebContents, 'insertText' | 'undo' | 'redo' | 'cut' | 'copy' | 'selectAll'>,
  command: EditCommand,
  readText: () => Promise<string> = () => clipboard.readText()
): Promise<void> {
  switch (command) {
    case 'paste':
      return pasteText(wc, readText)
    case 'undo':
      return wc.undo()
    case 'redo':
      return wc.redo()
    case 'cut':
      return wc.cut()
    case 'copy':
      return wc.copy()
    case 'selectAll':
      return wc.selectAll()
  }
}

/** Show the right-click menu for this window's page. */
export function installContextMenu(wc: WebContents, window: BrowserWindow): void {
  wc.on('context-menu', (_event, params) => {
    const template = buildContextMenuTemplate(params, () => {
      pasteText(wc, () => clipboard.readText()).catch((err: unknown) => {
        console.error('Paste from the context menu failed:', err)
      })
    })
    const safeMode = process.env['GCC_SAFE_MODE'] === '1'
    const hook = globalThis as { __gccLastContextMenu?: string[] | null; __gccMenu?: Menu | null }
    if (safeMode) {
      // Test hook: a native menu cannot be read from the page, so safe mode records what it showed.
      hook.__gccLastContextMenu = menuLabels(template)
      hook.__gccMenu = null
    }
    if (template.length === 0) return
    const menu = Menu.buildFromTemplate(template)
    if (safeMode) hook.__gccMenu = menu
    menu.popup({ window, x: params.x, y: params.y })
  })
}
