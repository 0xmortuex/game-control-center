// Writes incoming files into the receiver's chosen folder, and nowhere else.
// Paths come from the other PC, so they are untrusted even after pairing: a modified or buggy
// sender could send '..', absolute paths, drive letters, reserved device names or very deep paths.
// Every part is sanitised (same rules as recovery), each folder level's real path is checked to
// stay inside the destination (a junction already in the destination can't redirect writes),
// and existing files are never overwritten: a new name like "a (1).txt" is used instead.

import { mkdir, open, realpath, rm, stat, statfs, type FileHandle } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { sanitizeDir, sanitizeName } from '../../main/recover'

/** Splits an incoming path into sanitised folder parts and a sanitised file name. */
export function safeParts(rel: string): { dirs: string[]; name: string } {
  const raw = rel.split(/[\\/]+/).filter((p) => p !== '' && p !== '.')
  const last = raw.pop()
  const name = last === undefined || last === '..' ? '_' : sanitizeName(last)
  return { dirs: sanitizeDir(raw.join('/')), name }
}

export async function freeBytes(dir: string): Promise<number> {
  const s = await statfs(dir)
  return s.bavail * s.bsize
}

export interface OpenedFile {
  fh: FileHandle
  path: string
  renamed: boolean
}

export class Destination {
  private verified = new Set<string>()

  private constructor(
    readonly root: string,
    private realRoot: string
  ) {}

  static async open(dir: string): Promise<Destination> {
    const root = resolve(dir)
    const st = await stat(root)
    if (!st.isDirectory()) throw new Error(`${root} is not a folder`)
    return new Destination(root, await realpath(root))
  }

  private inside(real: string): boolean {
    return real === this.realRoot || real.startsWith(this.realRoot.endsWith(sep) ? this.realRoot : this.realRoot + sep)
  }

  /** Creates the folders one level at a time, checking each level's real path before going deeper. */
  private async makeDirs(dirs: string[]): Promise<string> {
    let cur = this.root
    for (const part of dirs) {
      cur = join(cur, part)
      if (this.verified.has(cur)) continue
      try {
        await mkdir(cur)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      }
      const real = await realpath(cur)
      if (!this.inside(real)) throw new Error('A folder in the destination redirects outside it (junction or link); nothing was written there')
      const st = await stat(real)
      if (!st.isDirectory()) throw new Error(`${part} exists in the destination and is not a folder`)
      this.verified.add(cur)
    }
    return cur
  }

  /** Opens a new file for `rel` with O_EXCL, so neither an existing file nor a planted link is ever written through. */
  async create(rel: string): Promise<OpenedFile> {
    const { dirs, name } = safeParts(rel)
    const dir = await this.makeDirs(dirs)
    if (dir !== this.root && !dir.startsWith(this.root + sep)) throw new Error('Unsafe folder name')
    const dot = name.lastIndexOf('.')
    const base = dot > 0 ? name.slice(0, dot) : name
    const ext = dot > 0 ? name.slice(dot) : ''
    for (let i = 0; i < 10000; i++) {
      const path = join(dir, i === 0 ? name : `${base} (${i})${ext}`)
      try {
        return { fh: await open(path, 'wx'), path, renamed: i > 0 }
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      }
    }
    throw new Error(`Too many files named ${name}`)
  }

  /** Removes a partly written file (only ever one we created ourselves). */
  async discard(f: OpenedFile): Promise<void> {
    await f.fh.close()
    await rm(f.path, { force: true })
  }
}
