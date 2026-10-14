/**
 * A small file store with its OWN version and migration table, used by sessions.json and
 * quick.json (same rules as sounds.json):
 *
 * - A missing file is the default (nothing is written until something changes).
 * - A file that cannot be read is NOT overwritten: changes raise until `resetBroken` moves it aside.
 * - A file written by a newer version of the app is refused with a clear message.
 * - Writes are atomic (temp file, then rename).
 */
import fs from 'node:fs'
import type { z } from 'zod'
import { writeJsonFile } from './json-file'

export class VersionedFileError extends Error {
  override name = 'VersionedFileError'
}

export interface VersionedFileSpec<T> {
  /** File name for messages, e.g. "sessions.json". */
  label: string
  version: number
  schema: z.ZodType<T>
  /** Upgrade steps: `migrations[n]` turns a version n file into version n + 1. */
  migrations: Record<number, (raw: unknown) => unknown>
  createDefault: () => T
}

export function parseVersioned<T>(spec: VersionedFileSpec<T>, raw: unknown): { file: T; migratedFrom: number | null } {
  const v = typeof raw === 'object' && raw !== null ? (raw as { version?: unknown }).version : undefined
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) throw new VersionedFileError('it has no valid "version" number')
  if (v > spec.version) {
    throw new VersionedFileError(
      `it was written by a newer version of this app (file version ${v}, this app reads up to ${spec.version}); update the app instead of editing the file`
    )
  }
  let current: unknown = raw
  let at = v
  while (at < spec.version) {
    const step = spec.migrations[at]
    if (!step) throw new VersionedFileError(`there is no upgrade from file version ${at}`)
    current = step(current)
    at++
  }
  const parsed = spec.schema.safeParse(current)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    throw new VersionedFileError(issue ? `${issue.path.join('.') || '(root)'}: ${issue.message}` : 'it does not match the expected format')
  }
  return { file: parsed.data, migratedFrom: v === spec.version ? null : v }
}

export class VersionedStore<T> {
  private data: T
  private constructor(
    private readonly filePath: string,
    private readonly spec: VersionedFileSpec<T>,
    data: T,
    private broken: string | null
  ) {
    this.data = data
  }

  static open<T>(filePath: string, spec: VersionedFileSpec<T>): VersionedStore<T> {
    let text: string
    try {
      text = fs.readFileSync(filePath, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return new VersionedStore(filePath, spec, spec.createDefault(), null)
      return new VersionedStore(filePath, spec, spec.createDefault(), `${filePath} could not be read: ${(err as Error).message}`)
    }
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch (err) {
      return new VersionedStore(filePath, spec, spec.createDefault(), `${filePath} is not valid JSON (${(err as Error).message})`)
    }
    try {
      const { file, migratedFrom } = parseVersioned(spec, raw)
      const store = new VersionedStore(filePath, spec, file, null)
      if (migratedFrom !== null) {
        // Keep the old file next to the new one before it is replaced. An older copy is never overwritten:
        // a version-N file can come back (an old backup is restored), so a second copy gets a time stamp.
        const first = `${filePath}.v${migratedFrom}.bak`
        const target = fs.existsSync(first) ? `${filePath}.v${migratedFrom}-${Date.now()}.bak` : first
        fs.copyFileSync(filePath, target, fs.constants.COPYFILE_EXCL)
        writeJsonFile(filePath, file)
      }
      return store
    } catch (err) {
      if (!(err instanceof VersionedFileError)) throw err
      return new VersionedStore(filePath, spec, spec.createDefault(), `${filePath} is not usable: ${err.message}`)
    }
  }

  /** Why changes are refused (the file on disk could not be understood), or null. */
  get loadError(): string | null {
    return this.broken
  }

  get(): T {
    return this.data
  }

  /** Apply a change, validate the result, write it atomically. Raises for a bad result or an unreadable file. */
  update(change: (f: T) => T): T {
    if (this.broken) throw new Error(`${this.broken}. Use "Keep a copy and start fresh" first.`)
    const next = this.spec.schema.parse(change(structuredClone(this.data)))
    writeJsonFile(this.filePath, next)
    this.data = next
    return next
  }

  /** Move the unreadable file aside (never delete it) and start with the default. */
  resetBroken(now: () => number = Date.now): string {
    if (!this.broken) throw new Error(`${this.spec.label} is readable; there is nothing to reset.`)
    const aside = `${this.filePath}.broken-${now()}`
    if (fs.existsSync(this.filePath)) fs.renameSync(this.filePath, aside)
    this.data = this.spec.createDefault()
    this.broken = null
    return aside
  }
}
