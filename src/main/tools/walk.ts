/**
 * File-system access shared by the cleaner and the space viewer. Reading only,
 * never following links: a directory entry that is a symbolic link or a
 * junction is reported as a link and is not entered.
 */
import fs from 'node:fs'
import { t } from '../i18n'

export interface DirEntry {
  name: string
  isDirectory: boolean
  isFile: boolean
  isLink: boolean
}

export interface StatInfo {
  size: number
  mtimeMs: number
  isFile: boolean
  isDirectory: boolean
  isLink: boolean
}

export interface WalkIo {
  readdir(dir: string): Promise<DirEntry[]>
  lstat(p: string): Promise<StatInfo>
}

export const realIo: WalkIo = {
  async readdir(dir) {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true })
    return entries.map((e) => ({ name: e.name, isDirectory: e.isDirectory(), isFile: e.isFile(), isLink: e.isSymbolicLink() }))
  },
  async lstat(p) {
    const s = await fs.promises.lstat(p)
    return { size: s.size, mtimeMs: s.mtimeMs, isFile: s.isFile(), isDirectory: s.isDirectory(), isLink: s.isSymbolicLink() }
  }
}

/** Errors that mean "Windows would not let us look" or "it vanished". Counted and reported, never fatal. */
const SKIPPABLE = new Set(['ENOENT', 'EACCES', 'EPERM', 'EBUSY', 'ENOTDIR'])

export function isSkippable(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code
  return typeof code === 'string' && SKIPPABLE.has(code)
}

export class ScanCancelledError extends Error {
  override name = 'ScanCancelledError'
  constructor() {
    super(t('space.cancelled'))
  }
}

export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new ScanCancelledError()
}

/** Run `fn` over `items` with at most `limit` in flight. The first failure rejects. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++
      if (i >= items.length) return
      results[i] = await fn(items[i] as T)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()))
  return results
}
