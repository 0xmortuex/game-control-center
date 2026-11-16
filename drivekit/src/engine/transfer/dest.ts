// Writes incoming files into the receiver's chosen folder, and nowhere else.
// Paths come from the other PC, so they are untrusted even after pairing: a modified or buggy
// sender could send '..', absolute paths, drive letters, reserved device names or very deep paths.
// Every part is sanitised (same rules as recovery), each folder level's real path is checked to
// stay inside the destination (a junction already in the destination can't redirect writes),
// and existing files are never overwritten: a new name like "a (1).txt" is used instead.
//
// Each file is written to a temporary ".<name>.<random>.dkpart" next to its final place and only
// renamed to its final name after its SHA-256 has been checked, so a crash or a failed file never
// leaves a partial file under a real name (a leftover .dkpart is the only trace).

import { randomBytes } from 'node:crypto'
import { lstat, mkdir, open, realpath, rename, rm, stat, statfs, type FileHandle } from 'node:fs/promises'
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

/** True if `p` is `root` or inside it. Handles a root that already ends in a separator (a drive root like D:\). */
export function isInside(root: string, p: string): boolean {
  return p === root || p.startsWith(root.endsWith(sep) ? root : root + sep)
}

export const PART_SUFFIX = '.dkpart'

export interface OpenedFile {
  fh: FileHandle
  /** The temporary file being written. */
  tempPath: string
  dir: string
  name: string
  closed: boolean
}

export interface CommittedFile {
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
    return isInside(this.realRoot, real)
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

  /** Opens a new temporary file for `rel` with O_EXCL, so neither an existing file nor a planted link is ever written through. */
  async create(rel: string): Promise<OpenedFile> {
    const { dirs, name } = safeParts(rel)
    const dir = await this.makeDirs(dirs)
    if (!isInside(this.root, dir)) throw new Error('Unsafe folder name')
    for (let i = 0; i < 10; i++) {
      const tempPath = join(dir, `.${name}.${randomBytes(4).toString('hex')}${PART_SUFFIX}`)
      try {
        return { fh: await open(tempPath, 'wx'), tempPath, dir, name, closed: false }
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      }
    }
    throw new Error(`Could not create a temporary file for ${name}`)
  }

  /**
   * Closes the verified temporary file and gives it its final name: the incoming name, or
   * "name (1).ext" and so on if something already has that name. Nothing is overwritten (fs.rename
   * would replace an existing file on Windows, so each name is checked with lstat first; the only
   * gap is another local program creating that exact name in between).
   */
  async commit(f: OpenedFile): Promise<CommittedFile> {
    await this.close(f)
    const dot = f.name.lastIndexOf('.')
    const base = dot > 0 ? f.name.slice(0, dot) : f.name
    const ext = dot > 0 ? f.name.slice(dot) : ''
    for (let i = 0; i < 10000; i++) {
      const path = join(f.dir, i === 0 ? f.name : `${base} (${i})${ext}`)
      try {
        await lstat(path)
        continue
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
      }
      await rename(f.tempPath, path)
      return { path, renamed: i > 0 }
    }
    throw new Error(`Too many files named ${f.name}`)
  }

  private async close(f: OpenedFile): Promise<void> {
    if (f.closed) return
    f.closed = true
    await f.fh.close()
  }

  /** Removes a partly written file (only ever a temporary file we created ourselves). */
  async discard(f: OpenedFile): Promise<void> {
    await this.close(f)
    await rm(f.tempPath, { force: true })
  }
}
