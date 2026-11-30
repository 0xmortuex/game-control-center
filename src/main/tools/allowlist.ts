/**
 * The allow-list matcher behind the disk cleaner. A file may be listed or
 * removed only when its path is strictly INSIDE one of a fixed set of junk
 * folders. This is deliberately paranoid:
 *
 *  - the path must be an absolute drive path (no UNC, no \\?\ or \\.\ prefixes);
 *  - "." and ".." segments, empty segments, trailing dots/spaces (Windows
 *    strips them), alternate data streams, wildcards and reserved device names
 *    are refused outright rather than "cleaned up";
 *  - case is folded for ASCII only; any other character must match exactly;
 *  - a sibling such as "Temp2" or "Temp.bak" is not inside "Temp";
 *  - before anything is touched, the real path is asked from Windows
 *    (realpath) and must equal the path we were given, so 8.3 short names,
 *    junctions and symbolic links that lead outside the folder are refused.
 */
import path from 'node:path'
import { t } from '../i18n'

const win = path.win32

export class PathRefusedError extends Error {
  override name = 'PathRefusedError'
}

const RESERVED_DEVICE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i
const FORBIDDEN_CHARS = /[<>"|?*]/
const MAX_PATH_LENGTH = 1024

/** Fold ASCII letters only, so non-ASCII case tricks (Kelvin sign, dotted I) can never match by accident. */
export function foldAscii(s: string): string {
  return s.replace(/[A-Z]/g, (c) => c.toLowerCase())
}

/**
 * Returns the path with single backslashes and no trailing separator, or throws
 * PathRefusedError when anything about it is suspicious.
 */
export function strictNormalize(raw: unknown): string {
  if (typeof raw !== 'string' || raw === '') throw new PathRefusedError('the path is empty')
  if (raw.length > MAX_PATH_LENGTH) throw new PathRefusedError('the path is too long')
  for (let i = 0; i < raw.length; i++) {
    if (raw.charCodeAt(i) < 0x20) throw new PathRefusedError('the path has a control character')
  }
  if (FORBIDDEN_CHARS.test(raw)) throw new PathRefusedError('the path has a character that is not allowed')
  if (!/^[A-Za-z]:[\\/]/.test(raw)) throw new PathRefusedError('only absolute drive paths are accepted (no UNC, device or relative paths)')
  const unified = raw.replace(/\//g, '\\')
  const withoutTrailing = unified.length > 3 && unified.endsWith('\\') ? unified.slice(0, -1) : unified
  const segments = withoutTrailing.slice(3).split('\\')
  if (withoutTrailing.length === 3) return withoutTrailing // a drive root, only meaningful to refuse later
  for (const seg of segments) {
    if (seg === '') throw new PathRefusedError('the path has an empty segment')
    if (seg === '.' || seg === '..') throw new PathRefusedError('the path has a "." or ".." segment')
    if (/[. ]$/.test(seg)) throw new PathRefusedError('a path segment ends with a dot or a space (Windows would read it differently)')
    if (seg.includes(':')) throw new PathRefusedError('the path names an alternate data stream')
    if (RESERVED_DEVICE.test(seg)) throw new PathRefusedError('the path names a Windows device')
  }
  return withoutTrailing
}

export interface AllowedRoot {
  /** Which category this folder belongs to. */
  id: string
  /** Absolute folder, already resolved to its real long-name path. */
  path: string
  /** When set, only files whose NAME matches this pattern are inside the list (e.g. thumbcache_*.db). */
  namePattern?: RegExp
}

/** The folders that are never a valid root, however an environment variable is set. */
export function assertSaneRoot(rootPath: string): void {
  const n = strictNormalize(rootPath)
  const segs = foldAscii(n).slice(3).split('\\').filter((s) => s !== '')
  if (segs.length === 0) throw new PathRefusedError(t('tools.refuse.drive', { path: rootPath }))
  const first = segs[0] ?? ''
  const last = segs[segs.length - 1] ?? ''
  if (segs.length === 1 && first !== 'temp' && first !== 'tmp') {
    throw new PathRefusedError(t('tools.refuse.topLevel', { path: rootPath }))
  }
  if (first === 'users' && segs.length <= 2) throw new PathRefusedError(t('tools.refuse.profile', { path: rootPath }))
  if (['documents', 'downloads', 'desktop', 'pictures', 'videos', 'music', 'onedrive'].includes(last)) {
    throw new PathRefusedError(t('tools.refuse.personal', { path: rootPath }))
  }
  if (['program files', 'program files (x86)', 'programdata', 'windows'].includes(last) && segs.length <= 2) {
    throw new PathRefusedError(t('tools.refuse.system', { path: rootPath }))
  }
}

export interface RootMatch {
  root: AllowedRoot
  /** The file's path relative to the root. */
  relative: string
}

export type RealPathFn = (p: string) => string

export class AllowList {
  private readonly roots: { root: AllowedRoot; folded: string }[]

  constructor(roots: readonly AllowedRoot[]) {
    this.roots = roots.map((root) => {
      assertSaneRoot(root.path)
      return { root, folded: foldAscii(strictNormalize(root.path)) }
    })
  }

  /** Purely textual check: which root is this path strictly inside, or null. */
  match(candidate: string): RootMatch | null {
    let normalized: string
    try {
      normalized = strictNormalize(candidate)
    } catch (err) {
      if (err instanceof PathRefusedError) return null
      throw err
    }
    const folded = foldAscii(normalized)
    for (const { root, folded: rootFolded } of this.roots) {
      if (!folded.startsWith(rootFolded + '\\')) continue
      const relative = normalized.slice(rootFolded.length + 1)
      if (root.namePattern) {
        const name = win.basename(normalized)
        // A name filter applies to files directly in the root only.
        if (relative.includes('\\') || !root.namePattern.test(name)) continue
      }
      return { root, relative }
    }
    return null
  }

  /**
   * The full check done right before a file is touched: textual match, then
   * Windows' own answer for the real path must be identical (so no 8.3 short
   * name, junction or link is involved anywhere in the path).
   */
  verify(candidate: string, realpath: RealPathFn): RootMatch {
    const m = this.match(candidate)
    if (!m) throw new PathRefusedError(t('tools.refuse.notInside', { path: candidate }))
    let real: string
    try {
      real = realpath(candidate)
    } catch (err) {
      throw new PathRefusedError(t('tools.refuse.unresolved', { path: candidate, detail: (err as Error).message }))
    }
    let realNormalized: string
    try {
      realNormalized = strictNormalize(real)
    } catch (err) {
      throw new PathRefusedError(t('tools.refuse.unusable', { path: candidate, detail: (err as Error).message }))
    }
    const given = strictNormalize(candidate)
    if (foldAscii(realNormalized) !== foldAscii(given)) {
      throw new PathRefusedError(t('tools.refuse.realElsewhere', { path: candidate, real }))
    }
    return m
  }
}
