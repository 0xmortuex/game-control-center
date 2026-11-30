// Path safety for restore. Manifest paths come from the backup folder, which anyone with access
// to the destination could edit, so they are untrusted: every part is sanitized and every folder
// level is realpath-checked to stay inside the restore root (same approach as src/main/recover.ts).

import { mkdir, realpath } from 'node:fs/promises'
import { join, sep } from 'node:path'

const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i

export function sanitizeName(raw: string): string {
  let s = raw.replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_').replace(/[. ]+$/g, '')
  if (s === '' || s === '.' || s === '..') s = '_'
  if (RESERVED.test(s)) s = `_${s}`
  if (s.length > 180) {
    const dot = s.lastIndexOf('.')
    const ext = dot > 0 && s.length - dot <= 16 ? s.slice(dot) : ''
    s = s.slice(0, 180 - ext.length) + ext
  }
  return s
}

/** Splits an untrusted relative path into safe parts. "..", drive letters and leading slashes cannot climb out. */
export function sanitizeParts(rel: string): string[] {
  return rel
    .split(/[\\/]+/)
    .filter((p) => p !== '' && p !== '.')
    .map((p) => (p === '..' ? '_' : sanitizeName(p)))
    .slice(0, 64)
}

function norm(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p
}

export function isInside(child: string, root: string): boolean {
  const c = norm(child)
  const r = norm(root)
  if (c === r) return true
  return c.startsWith(r.endsWith(sep) ? r : r + sep)
}

/**
 * Creates root/parts... one level at a time and checks each level's real path. A junction or
 * symlink already inside the root could point anywhere, so nothing is created beneath a level
 * that resolves outside realRoot.
 */
export async function makeContainedDir(root: string, realRoot: string, parts: string[]): Promise<string> {
  let cur = root
  for (const part of parts) {
    cur = join(cur, part)
    try {
      await mkdir(cur)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    }
    const real = await realpath(cur)
    if (!isInside(real, realRoot)) throw new Error(`Folder ${part} redirects outside the restore folder`)
  }
  return cur
}
