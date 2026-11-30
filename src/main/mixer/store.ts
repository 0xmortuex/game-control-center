/**
 * mixer.json: its own file, its own version. Nothing here touches data.json.
 *
 * - A missing file is "no rules, nothing held" (nothing is written until something changes).
 * - A file that cannot be read is NOT overwritten: it holds the volumes to put back, so every
 *   change is refused until the owner sorts it out (the page says why).
 * - A file written by a newer app is refused with a clear message instead of being "fixed".
 */
import fs from 'node:fs'
import { createDefaultMixerFile, MIXER_FILE_VERSION, mixerFileSchema, type MixerFile } from '../../shared/mixer'
import { writeJsonFile } from '../json-file'
import { t } from '../i18n'

export class MixerFileError extends Error {
  override name = 'MixerFileError'
}

/** Upgrade steps from older versions. Empty while version 1 is the only one. */
export const MIXER_MIGRATIONS: Record<number, (raw: unknown) => unknown> = {}

export function parseMixerFile(raw: unknown): MixerFile {
  const v = typeof raw === 'object' && raw !== null ? (raw as { version?: unknown }).version : undefined
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) throw new MixerFileError(t('audio.mixer.file.noVersion'))
  if (v > MIXER_FILE_VERSION) {
    throw new MixerFileError(t('audio.mixer.file.newer', { version: String(v), max: String(MIXER_FILE_VERSION) }))
  }
  let current: unknown = raw
  for (let at = v; at < MIXER_FILE_VERSION; at++) {
    const step = MIXER_MIGRATIONS[at]
    if (!step) throw new MixerFileError(t('audio.mixer.file.noUpgrade', { version: String(at) }))
    current = step(current)
  }
  const parsed = mixerFileSchema.safeParse(current)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    throw new MixerFileError(issue ? `${issue.path.join('.') || '(root)'}: ${issue.message}` : t('audio.mixer.file.format'))
  }
  return parsed.data
}

export class MixerStore {
  private data: MixerFile
  private constructor(
    private readonly filePath: string,
    data: MixerFile,
    private readonly broken: string | null
  ) {
    this.data = data
  }

  static open(filePath: string): MixerStore {
    let text: string
    try {
      text = fs.readFileSync(filePath, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return new MixerStore(filePath, createDefaultMixerFile(), null)
      return new MixerStore(filePath, createDefaultMixerFile(), t('audio.mixer.file.unreadable', { file: filePath, error: (err as Error).message }))
    }
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch (err) {
      return new MixerStore(filePath, createDefaultMixerFile(), t('audio.mixer.file.notJson', { file: filePath, error: (err as Error).message }))
    }
    try {
      return new MixerStore(filePath, parseMixerFile(raw), null)
    } catch (err) {
      if (!(err instanceof MixerFileError)) throw err
      return new MixerStore(filePath, createDefaultMixerFile(), t('audio.mixer.file.notUsable', { file: filePath, error: err.message }))
    }
  }

  /** Why changes are refused (the file on disk could not be understood), or null. */
  get loadError(): string | null {
    return this.broken
  }

  get(): MixerFile {
    return this.data
  }

  /** Apply a change, validate the result, write it atomically. Raises for a bad result or an unreadable file. */
  update(change: (f: MixerFile) => MixerFile): MixerFile {
    if (this.broken) throw new Error(t('audio.mixer.file.broken', { error: this.broken }))
    const next = mixerFileSchema.parse(change(structuredClone(this.data)))
    writeJsonFile(this.filePath, next)
    this.data = next
    return next
  }
}
