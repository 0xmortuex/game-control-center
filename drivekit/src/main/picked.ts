// Paths the user chose in a native dialog. Handlers that read, write or open files must only
// accept paths recorded here (or inside a recorded folder, where stated), never arbitrary strings
// from the window: the window is treated as untrusted.

import { realpathSync } from 'node:fs'
import { resolve, sep } from 'node:path'

function key(p: string): string {
  return resolve(p).toLowerCase()
}

export class PickedPaths {
  private exact = new Set<string>()
  private folders = new Set<string>()

  /** Records files or folders the user picked. */
  add(...paths: string[]): void {
    for (const p of paths) this.exact.add(key(p))
  }

  /** Records a folder whose contents (at any depth) the user implicitly chose, e.g. an output folder DriveKit wrote into. */
  addFolder(dir: string): void {
    this.folders.add(key(dir))
  }

  has(p: string): boolean {
    const k = key(p)
    if (this.exact.has(k)) return true
    for (const f of this.folders) if (k === f || k.startsWith(f + sep)) return true
    return false
  }

  /** Throws unless `p` was picked. `what` names it in the error, e.g. "output folder". */
  assert(p: unknown, what: string): string {
    if (typeof p !== 'string' || !p) throw new Error(`Choose the ${what} first`)
    if (!this.has(p)) throw new Error(`The ${what} must be chosen with DriveKit's file dialog`)
    return p
  }
}

/** Real path of an existing file or folder (resolves junctions, symlinks, 8.3 names, \?\ prefixes). */
export function realPath(p: string): string {
  return realpathSync.native(p)
}
