/**
 * sounds.json: its own file, its own version, its own migrations. Nothing here touches data.json.
 *
 * - A missing file is the empty library (nothing is written until something changes).
 * - A file that cannot be read is NOT overwritten: the page says why and offers to keep a copy
 *   and start fresh. Until then every change raises.
 * - A file written by a newer version of the app is refused with a clear message instead of
 *   being "fixed" by the schema.
 */
import fs from 'node:fs'
import { createDefaultSoundsFile, SOUNDS_FILE_VERSION, soundsFileSchema, type SoundsFile } from '../../shared/sounds'
import { writeJsonFile } from '../json-file'

/**
 * Upgrade steps from older sounds.json versions to the next one. Empty while version 1 is the
 * only version; the first change to the file format adds `1: (raw) => ...` here and bumps
 * SOUNDS_FILE_VERSION. Kept so the shape of a migration is settled before it is needed.
 */
export const SOUNDS_MIGRATIONS: Record<number, (raw: unknown) => unknown> = {}

export class SoundsFileError extends Error {
  override name = 'SoundsFileError'
}

/** Parse the contents of a sounds.json: migrates older versions, refuses newer and unknown ones. */
export function parseSoundsFile(raw: unknown): { file: SoundsFile; migratedFrom: number | null } {
  const v = typeof raw === 'object' && raw !== null ? (raw as { version?: unknown }).version : undefined
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) throw new SoundsFileError('it has no valid "version" number')
  if (v > SOUNDS_FILE_VERSION) {
    throw new SoundsFileError(`it was written by a newer version of this app (file version ${v}, this app reads up to ${SOUNDS_FILE_VERSION}); update the app instead of editing the file`)
  }
  let current: unknown = raw
  let at = v
  while (at < SOUNDS_FILE_VERSION) {
    const step = SOUNDS_MIGRATIONS[at]
    if (!step) throw new SoundsFileError(`there is no upgrade from file version ${at}`)
    current = step(current)
    at++
  }
  const parsed = soundsFileSchema.safeParse(current)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    throw new SoundsFileError(issue ? `${issue.path.join('.') || '(root)'}: ${issue.message}` : 'it does not match the expected format')
  }
  return { file: parsed.data, migratedFrom: v === SOUNDS_FILE_VERSION ? null : v }
}

export class SoundsStore {
  private data: SoundsFile
  private constructor(
    private readonly filePath: string,
    data: SoundsFile,
    private broken: string | null
  ) {
    this.data = data
  }

  static open(filePath: string): SoundsStore {
    let text: string
    try {
      text = fs.readFileSync(filePath, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return new SoundsStore(filePath, createDefaultSoundsFile(), null)
      return new SoundsStore(filePath, createDefaultSoundsFile(), `${filePath} could not be read: ${(err as Error).message}`)
    }
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch (err) {
      return new SoundsStore(filePath, createDefaultSoundsFile(), `${filePath} is not valid JSON (${(err as Error).message})`)
    }
    try {
      const { file, migratedFrom } = parseSoundsFile(raw)
      const store = new SoundsStore(filePath, file, null)
      if (migratedFrom !== null) {
        // Keep the old file next to the new one before it is replaced; an older copy is never overwritten
        // (a version-N file can come back when an old backup is restored).
        const first = `${filePath}.v${migratedFrom}.bak`
        const target = fs.existsSync(first) ? `${filePath}.v${migratedFrom}-${Date.now()}.bak` : first
        fs.copyFileSync(filePath, target, fs.constants.COPYFILE_EXCL)
        writeJsonFile(filePath, file)
      }
      return store
    } catch (err) {
      if (!(err instanceof SoundsFileError)) throw err
      return new SoundsStore(filePath, createDefaultSoundsFile(), `${filePath} is not usable: ${err.message}`)
    }
  }

  /** Why changes are refused (the file on disk could not be understood), or null. */
  get loadError(): string | null {
    return this.broken
  }

  get(): SoundsFile {
    return this.data
  }

  /** Apply a change, validate the result, write it atomically. Raises for a bad result or an unreadable file. */
  update(change: (f: SoundsFile) => SoundsFile): SoundsFile {
    if (this.broken) throw new Error(`${this.broken}. Use "Keep a copy and start fresh" on the Audio page first.`)
    const next = soundsFileSchema.parse(change(structuredClone(this.data)))
    writeJsonFile(this.filePath, next)
    this.data = next
    return next
  }

  /** Move the unreadable file aside (never delete it) and start with an empty library. */
  resetBroken(now: () => number = Date.now): string {
    if (!this.broken) throw new Error('sounds.json is readable; there is nothing to reset.')
    const aside = `${this.filePath}.broken-${now()}`
    if (fs.existsSync(this.filePath)) fs.renameSync(this.filePath, aside)
    this.data = createDefaultSoundsFile()
    this.broken = null
    return aside
  }
}
