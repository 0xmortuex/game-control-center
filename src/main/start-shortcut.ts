/**
 * Keeps one Start menu shortcut for the installed/unpacked app, carrying the app's
 * AppUserModelID. With it, Windows groups the running window with the shortcut, so
 * "Pin to taskbar" pins Game Control Center (name, icon, this exe) instead of a bare
 * "Electron". Only the packaged app does this: a development run must never leave a
 * shortcut to node_modules\electron\dist\electron.exe behind.
 */
export interface ShortcutDetails {
  target: string
  cwd: string
  description: string
  icon: string
  iconIndex: number
  appUserModelId: string
}

export interface ShortcutShell {
  readShortcutLink(path: string): { target?: string; appUserModelId?: string }
  writeShortcutLink(path: string, operation: 'create' | 'update' | 'replace', details: ShortcutDetails): boolean
}

/** The folder of a Windows file path (everything before the last backslash or slash). */
function folderOf(file: string): string {
  const i = Math.max(file.lastIndexOf('\\'), file.lastIndexOf('/'))
  return i < 0 ? '' : file.slice(0, i)
}

export function desiredShortcut(execPath: string, appUserModelId: string, description: string): ShortcutDetails {
  return { target: execPath, cwd: folderOf(execPath), description, icon: execPath, iconIndex: 0, appUserModelId }
}

export type ShortcutOutcome = 'created' | 'updated' | 'unchanged'

/** Make the shortcut at `lnkPath` match `want`. Throws when Windows refuses the write. */
export function ensureStartShortcut(
  shell: ShortcutShell,
  exists: (p: string) => boolean,
  lnkPath: string,
  want: ShortcutDetails
): ShortcutOutcome {
  let current: { target?: string; appUserModelId?: string } | null = null
  if (exists(lnkPath)) {
    try {
      current = shell.readShortcutLink(lnkPath)
    } catch {
      current = null // an unreadable shortcut is replaced below
    }
  }
  if (current && current.target?.toLowerCase() === want.target.toLowerCase() && current.appUserModelId === want.appUserModelId) {
    return 'unchanged'
  }
  const ok = shell.writeShortcutLink(lnkPath, 'replace', want)
  if (!ok) throw new Error(`Windows would not write the Start menu shortcut ${lnkPath}`)
  return current ? 'updated' : 'created'
}
