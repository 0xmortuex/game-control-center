// Which folders "Open folder" may hand to the shell. shell.openPath runs whatever it is given
// (.exe, .bat, .lnk ...), so only folders DriveKit itself handed out are accepted: the
// destinations of saved sets and folders a restore just wrote into. No Electron imports, so it
// can be unit-tested.

import { stat } from 'node:fs/promises'
import { resolve } from 'node:path'

/** Returns the resolved path if it is exactly one of `allowed` (case-insensitive); throws otherwise. */
export function allowedFolder(p: unknown, allowed: Iterable<string>): string {
  if (typeof p !== 'string' || !p) throw new Error('Folder is missing')
  const r = resolve(p)
  for (const a of allowed) if (resolve(a).toLowerCase() === r.toLowerCase()) return r
  throw new Error('DriveKit only opens backup destinations and folders it restored into')
}

/** allowedFolder plus a check that the path is an existing folder right now. */
export async function openableFolder(p: unknown, allowed: Iterable<string>): Promise<string> {
  const r = allowedFolder(p, allowed)
  const st = await stat(r)
  if (!st.isDirectory()) throw new Error(`${r} is not a folder`)
  return r
}
