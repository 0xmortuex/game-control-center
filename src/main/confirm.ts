// Last-moment confirmation for operations that erase or overwrite disks, asked by the MAIN process
// with a native dialog. The window's own typed confirmation is not enough on its own, because the
// window is treated as untrusted.

import { BrowserWindow, dialog } from 'electron'

export interface DestructiveSummary {
  /** What will happen, e.g. "Erase disk 2 and copy disk 1 onto it". */
  action: string
  /** Each disk/partition/drive that will be changed: number, model, size, letters. */
  targets: string[]
  /** Extra warnings to show. */
  warnings?: string[]
  /** What the user loses, said precisely. Defaults to losing everything on the listed items. */
  consequence?: string
  /** Label of the confirm button when "Erase and continue" would be wrong (e.g. a move erases nothing on purpose). */
  confirmButton?: string
}

/** Shows a native warning dialog; resolves only if the user clicks the explicit confirm button. */
export async function confirmDestructive(s: DestructiveSummary): Promise<void> {
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
  const opts = {
    type: 'warning' as const,
    title: 'DriveKit: confirm',
    message: s.action,
    detail: [...s.targets.map((t) => `• ${t}`), ...(s.warnings ?? []), '', s.consequence ?? 'Everything on the items above will be lost. This cannot be undone.'].join('\n'),
    buttons: ['Cancel', s.confirmButton ?? 'Erase and continue'],
    defaultId: 0,
    cancelId: 0,
    noLink: true
  }
  const r = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts)
  if (r.response !== 1) throw new Error('Cancelled. Nothing was changed.')
}
