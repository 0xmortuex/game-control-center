// Backup set configuration stored in <dataDir>/sets.json. Validates everything it loads or saves,
// because the file can be edited by hand and is read by unattended scheduled runs.

import { randomBytes } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { isInside } from './paths'
import { BACKUP_MODES, WEEKDAYS, type BackupMode, type BackupSetConfig, type ImageSourceSpec, type Schedule, type Weekday } from './types'

export const SET_ID_RE = /^[a-f0-9]{16}$/

export function newSetId(): string {
  return randomBytes(8).toString('hex')
}

/**
 * Writes a file by writing a temp file next to it, flushing it to disk and renaming, so readers
 * never see half a file and a power cut can't leave a renamed but empty file behind.
 */
export async function writeJsonAtomic(path: string, data: unknown, opts: { compact?: boolean } = {}): Promise<void> {
  const tmp = `${path}.${randomBytes(4).toString('hex')}.tmp`
  const fh = await open(tmp, 'wx')
  try {
    try {
      // Compact for large machine-written records (disk image block maps), indented otherwise.
      await fh.writeFile(opts.compact ? JSON.stringify(data) : JSON.stringify(data, null, 2))
      await fh.sync()
    } finally {
      await fh.close()
    }
    await rename(tmp, path)
  } catch (e) {
    await rm(tmp, { force: true })
    throw e
  }
}

function isMode(v: unknown): v is BackupMode {
  return typeof v === 'string' && (BACKUP_MODES as readonly string[]).includes(v)
}

function validateSchedule(s: unknown): Schedule | null {
  if (s === null || s === undefined) return null
  if (typeof s !== 'object') throw new Error('Schedule must be an object')
  const o = s as Record<string, unknown>
  if (o.mode !== undefined && !isMode(o.mode)) throw new Error(`Unknown schedule mode ${String(o.mode)}`)
  const mode = o.mode as BackupMode | undefined
  const time = () => {
    if (typeof o.time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(o.time)) throw new Error('Schedule time must be HH:MM (24-hour)')
    return o.time
  }
  if (o.kind === 'daily') return { kind: 'daily', time: time(), ...(mode ? { mode } : {}) }
  if (o.kind === 'weekly') {
    if (!Array.isArray(o.days) || o.days.length === 0) throw new Error('A weekly schedule needs at least one day')
    const days = [...new Set(o.days)]
    for (const d of days) if (!(WEEKDAYS as readonly unknown[]).includes(d)) throw new Error(`Unknown weekday ${String(d)}`)
    return { kind: 'weekly', days: days as Weekday[], time: time(), ...(mode ? { mode } : {}) }
  }
  if (o.kind === 'onlogon') return { kind: 'onlogon', ...(mode ? { mode } : {}) }
  throw new Error(`Unknown schedule kind ${String(o.kind)}`)
}

function validateImageSource(v: unknown): ImageSourceSpec {
  if (!v || typeof v !== 'object') throw new Error('Choose the disk or partition to image')
  const o = v as Record<string, unknown>
  const small = (x: unknown) => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 && x <= 999
  if (!small(o.disk)) throw new Error('The disk number of the image source is invalid')
  if (o.partition !== null && !(small(o.partition) && (o.partition as number) >= 1)) throw new Error('The partition number of the image source is invalid')
  if (typeof o.uniqueId !== 'string' || !o.uniqueId || o.uniqueId.length > 512 || /[\x00-\x1f]/.test(o.uniqueId)) throw new Error('The image source has no valid disk ID')
  if (typeof o.description !== 'string' || o.description.length > 300) throw new Error('The image source description is invalid')
  return { disk: o.disk as number, partition: o.partition as number | null, uniqueId: o.uniqueId, description: o.description }
}

/** Checks and normalises a set. Throws a user-readable message on the first problem. */
export function validateSet(raw: unknown): BackupSetConfig {
  if (!raw || typeof raw !== 'object') throw new Error('Backup set must be an object')
  const o = raw as Record<string, unknown>
  if (typeof o.id !== 'string' || !SET_ID_RE.test(o.id)) throw new Error('Backup set id is invalid')
  const name = typeof o.name === 'string' ? o.name.trim() : ''
  if (!name) throw new Error('Give the backup set a name')
  if (name.length > 80) throw new Error('The set name is too long (80 characters at most)')
  if (o.kind !== undefined && o.kind !== 'image') throw new Error(`Unknown backup set kind ${String(o.kind)}`)
  const image = o.kind === 'image' ? validateImageSource(o.image) : null
  if (!image && o.image !== undefined) throw new Error('Only disk image sets have an image source')
  if (image && Array.isArray(o.sources) && o.sources.length) throw new Error('A disk image set has no source folders')
  if (!image && (!Array.isArray(o.sources) || o.sources.length === 0)) throw new Error('Add at least one source folder')
  const sources: string[] = []
  for (const s of image ? [] : (o.sources as unknown[])) {
    if (typeof s !== 'string' || !isAbsolute(s)) throw new Error(`Source folder must be an absolute path: ${String(s)}`)
    const r = resolve(s)
    if (sources.some((x) => isInside(r, x) || isInside(x, r))) throw new Error(`Source folders overlap: ${s}`)
    sources.push(r)
  }
  if (typeof o.destination !== 'string' || !isAbsolute(o.destination)) throw new Error('Choose an absolute destination folder')
  const destination = resolve(o.destination)
  for (const s of sources) {
    // Backing up into a source folder would back up the backups.
    if (isInside(destination, s)) throw new Error(`The destination is inside the source folder ${s}`)
    if (isInside(s, destination)) throw new Error(`The source folder ${s} is inside the destination`)
  }
  if (!isMode(o.mode)) throw new Error(`Unknown backup mode ${String(o.mode)}`)
  if (typeof o.compression !== 'boolean') throw new Error('compression must be true or false')
  if (typeof o.encryption !== 'boolean') throw new Error('encryption must be true or false')
  const excludes = o.excludes === undefined || image ? [] : o.excludes
  if (!Array.isArray(excludes) || excludes.some((e) => typeof e !== 'string')) throw new Error('Exclude patterns must be a list of text')
  const retention = o.retention
  if (typeof retention !== 'number' || !Number.isInteger(retention) || retention < 0 || retention > 1000) throw new Error('Retention must be a whole number from 0 to 1000')
  return {
    id: o.id,
    name,
    ...(image ? { kind: 'image' as const, image } : {}),
    sources,
    destination,
    mode: o.mode,
    compression: o.compression,
    encryption: o.encryption,
    excludes: (excludes as string[]).map((e) => e.trim()).filter(Boolean),
    retention,
    schedule: validateSchedule(o.schedule)
  }
}

export async function loadSets(dataDir: string): Promise<BackupSetConfig[]> {
  let text: string
  try {
    text = await readFile(join(dataDir, 'sets.json'), 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw e
  }
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch (e) {
    throw new Error(`Backup settings file ${join(dataDir, 'sets.json')} is damaged: ${(e as Error).message}`)
  }
  if (!data || typeof data !== 'object' || !Array.isArray((data as { sets?: unknown }).sets)) throw new Error('Backup settings file has an unknown format')
  return (data as { sets: unknown[] }).sets.map(validateSet)
}

export async function saveSets(dataDir: string, sets: BackupSetConfig[]): Promise<void> {
  await mkdir(dataDir, { recursive: true })
  await writeJsonAtomic(join(dataDir, 'sets.json'), { format: 1, sets: sets.map(validateSet) })
}

export async function getSet(dataDir: string, id: string): Promise<BackupSetConfig> {
  const set = (await loadSets(dataDir)).find((s) => s.id === id)
  if (!set) throw new Error(`No backup set with id ${id}`)
  return set
}
