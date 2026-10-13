/**
 * Backup and restore of the app's OWN data files (see data-files.ts for which).
 *
 * A backup is one JSON file: a header, every file's text verbatim with its SHA-256, and a
 * hash over all of it. The hash catches damage and hand edits; it is not a signature, so a
 * backup from someone else is checked by the same schemas as the app's own files but is not
 * "authentic" in any cryptographic sense.
 *
 * Restoring never writes over the live files directly (the running app keeps its own copy of
 * them in memory and would write it back). A restore is STAGED into `restore-staged\` and
 * applied at the next start, before any file is opened: the current files are copied to
 * `<name>.bak` first, then replaced atomically.
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { RestoreFilePreview, RestorePreview } from '../../shared/doctor'
import { dataFileSpec, inspectDataFile } from './data-files'

export const BACKUP_FORMAT = 'gcc-backup'
export const BACKUP_VERSION = 1
export const STAGED_DIR = 'restore-staged'
const MANIFEST = 'manifest.json'

export class BackupRefusedError extends Error {
  override name = 'BackupRefusedError'
}

export interface BackupFile {
  name: string
  sha256: string
  /** The file's text exactly as it was on disk. */
  content: string
}

export interface BackupEnvelope {
  format: typeof BACKUP_FORMAT
  version: number
  appVersion: string
  createdAt: string
  files: BackupFile[]
  /** SHA-256 over the header and every file's name and hash. */
  hash: string
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function envelopeHash(e: Pick<BackupEnvelope, 'format' | 'version' | 'appVersion' | 'createdAt' | 'files'>): string {
  return sha256(JSON.stringify([e.format, e.version, e.appVersion, e.createdAt, e.files.map((f) => [f.name, f.sha256])]))
}

/** Every file must be one the app owns and must read as valid, current-or-older data. Raises with the first problem. */
function checkFiles(files: readonly { name: string; content: string }[]): void {
  const seen = new Set<string>()
  for (const f of files) {
    const spec = dataFileSpec(f.name)
    if (!spec) throw new BackupRefusedError(`"${f.name}" is not one of the app's data files, so it is not restored.`)
    if (seen.has(f.name)) throw new BackupRefusedError(`${f.name} is in the backup twice.`)
    seen.add(f.name)
    const r = inspectDataFile(spec, f.content)
    if (r.state === 'newer') {
      throw new BackupRefusedError(`${f.name} was written by a newer app (file version ${r.version}; this app understands up to ${r.known}). Update the app to restore it.`)
    }
    if (r.state === 'invalid') throw new BackupRefusedError(`${f.name} in the backup is not valid: ${r.reason}.`)
  }
}

export function buildBackup(input: { files: { name: string; content: string }[]; appVersion: string; now: Date }): { text: string; envelope: BackupEnvelope } {
  if (input.files.length === 0) throw new BackupRefusedError('There is nothing to back up yet.')
  checkFiles(input.files)
  const files: BackupFile[] = input.files.map((f) => ({ name: f.name, sha256: sha256(f.content), content: f.content }))
  const head: Omit<BackupEnvelope, 'hash'> = { format: BACKUP_FORMAT, version: BACKUP_VERSION, appVersion: input.appVersion, createdAt: input.now.toISOString(), files }
  const envelope: BackupEnvelope = { ...head, hash: envelopeHash(head) }
  return { text: JSON.stringify(envelope, null, 2), envelope }
}

export function parseBackup(text: string): BackupEnvelope {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (err) {
    throw new BackupRefusedError(`This file is not JSON, so it is not a backup (${(err as Error).message}).`)
  }
  if (typeof raw !== 'object' || raw === null || (raw as { format?: unknown }).format !== BACKUP_FORMAT) {
    throw new BackupRefusedError('This is not a Game Control Center backup file.')
  }
  const o = raw as Record<string, unknown>
  if (typeof o['version'] !== 'number' || !Number.isInteger(o['version'])) throw new BackupRefusedError('The backup has no version number.')
  if (o['version'] > BACKUP_VERSION) {
    throw new BackupRefusedError(`This backup was made by a newer app (backup format ${o['version']}; this app reads up to ${BACKUP_VERSION}). Update the app to restore it.`)
  }
  if (typeof o['appVersion'] !== 'string' || typeof o['createdAt'] !== 'string' || typeof o['hash'] !== 'string' || !Array.isArray(o['files'])) {
    throw new BackupRefusedError('The backup is missing parts of its header.')
  }
  const files: BackupFile[] = []
  for (const item of o['files']) {
    const f = item as Record<string, unknown>
    if (typeof f['name'] !== 'string' || typeof f['sha256'] !== 'string' || typeof f['content'] !== 'string') {
      throw new BackupRefusedError('One file entry in the backup is damaged.')
    }
    if (sha256(f['content']) !== f['sha256']) {
      throw new BackupRefusedError(`${f['name']} in the backup has changed since it was written (its hash does not match). The file is damaged or was edited.`)
    }
    files.push({ name: f['name'], sha256: f['sha256'], content: f['content'] })
  }
  const envelope: BackupEnvelope = {
    format: BACKUP_FORMAT,
    version: o['version'],
    appVersion: o['appVersion'],
    createdAt: o['createdAt'],
    files,
    hash: o['hash']
  }
  if (envelopeHash(envelope) !== envelope.hash) {
    throw new BackupRefusedError('The backup has changed since it was written (its hash does not match). The file is damaged or was edited.')
  }
  if (files.length === 0) throw new BackupRefusedError('The backup holds no files.')
  checkFiles(files)
  return envelope
}

// ---- preview ---------------------------------------------------------------------

function describeText(name: string, text: string): { lines: string[]; note: string | null; version: number | null } {
  const spec = dataFileSpec(name)
  if (!spec) return { lines: [], note: 'not one of the app\'s files', version: null }
  const r = inspectDataFile(spec, text)
  if (r.state === 'ok') return { lines: r.summary, note: null, version: r.version }
  if (r.state === 'newer') return { lines: [], note: `written by a newer app (version ${r.version})`, version: r.version }
  return { lines: [], note: `not valid (${r.reason})`, version: null }
}

/** What restoring would do, file by file. `current` maps a file name to its text, or null when it does not exist. */
export function planRestore(envelope: BackupEnvelope, current: ReadonlyMap<string, string | null>, sourcePath: string, id: string): RestorePreview {
  const files: RestoreFilePreview[] = envelope.files.map((f) => {
    const now = current.get(f.name) ?? null
    const after = describeText(f.name, f.content)
    const before = now === null ? null : describeText(f.name, now)
    const change = now === null ? 'added' : now === f.content ? 'identical' : 'replaced'
    return {
      name: f.name,
      label: dataFileSpec(f.name)?.label ?? f.name,
      change,
      after: after.lines,
      before: before?.lines ?? [],
      version: after.version ?? 0,
      beforeNote: before?.note ?? null
    }
  })
  const inBackup = new Set(envelope.files.map((f) => f.name))
  const untouched = [...current.entries()].filter(([name, text]) => text !== null && !inBackup.has(name)).map(([name]) => name)
  return {
    id,
    sourcePath,
    backupAppVersion: envelope.appVersion,
    backupCreatedAt: envelope.createdAt,
    files,
    untouched,
    nothingToDo: files.every((f) => f.change === 'identical')
  }
}

// ---- staging and applying ------------------------------------------------------------

interface StagedManifest {
  createdAt: string
  backupCreatedAt: string
  backupAppVersion: string
  files: { name: string; sha256: string }[]
}

export function stagedRestoreExists(dataDir: string): boolean {
  return fs.existsSync(path.join(dataDir, STAGED_DIR))
}

export function cancelStagedRestore(dataDir: string): void {
  fs.rmSync(path.join(dataDir, STAGED_DIR), { recursive: true, force: true })
}

/**
 * Copy the files that would change into `restore-staged\` (replacing anything staged before).
 * The live files are not touched. Returns the staged file names.
 */
export function stageRestore(dataDir: string, envelope: BackupEnvelope, plan: RestorePreview, now: Date): string[] {
  const toStage = plan.files.filter((f) => f.change !== 'identical').map((f) => f.name)
  if (toStage.length === 0) throw new BackupRefusedError('Every file in the backup is already the same as the current one, so there is nothing to restore.')
  const dir = path.join(dataDir, STAGED_DIR)
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  const manifest: StagedManifest = { createdAt: now.toISOString(), backupCreatedAt: envelope.createdAt, backupAppVersion: envelope.appVersion, files: [] }
  for (const name of toStage) {
    const f = envelope.files.find((x) => x.name === name)
    if (!f) throw new Error(`Internal error: ${name} is in the plan but not in the backup.`)
    fs.writeFileSync(path.join(dir, name), f.content, 'utf8')
    manifest.files.push({ name, sha256: f.sha256 })
  }
  fs.writeFileSync(path.join(dir, MANIFEST), JSON.stringify(manifest, null, 2), 'utf8')
  return toStage
}

export interface AppliedRestore {
  replaced: { name: string; backup: string | null }[]
  backupAppVersion: string
  backupCreatedAt: string
}

function backupNameFor(dataDir: string, name: string, now: () => number): string {
  const first = path.join(dataDir, `${name}.bak`)
  return fs.existsSync(first) ? path.join(dataDir, `${name}.${now()}.bak`) : first
}

/**
 * Called at the start of the app, before any data file is opened. Null when nothing is staged.
 * Everything staged is verified first (hash and schema); nothing is written if any file fails.
 * Each current file is copied to a `.bak` (an older `.bak` is never overwritten) and the copy is
 * checked before the file is replaced.
 */
export function applyStagedRestore(dataDir: string, now: () => number = Date.now): AppliedRestore | null {
  const dir = path.join(dataDir, STAGED_DIR)
  if (!fs.existsSync(dir)) return null
  let manifest: StagedManifest
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), 'utf8')) as StagedManifest
  } catch (err) {
    throw new Error(`The staged restore in ${dir} has no readable manifest: ${(err as Error).message}`, { cause: err })
  }
  const staged: { name: string; content: string }[] = []
  for (const entry of manifest.files) {
    const spec = dataFileSpec(entry.name)
    if (!spec) throw new Error(`The staged restore lists "${entry.name}", which is not one of the app's files.`)
    const content = fs.readFileSync(path.join(dir, entry.name), 'utf8')
    if (sha256(content) !== entry.sha256) throw new Error(`The staged file ${entry.name} does not match what was confirmed (it changed after the preview). Nothing was restored.`)
    const r = inspectDataFile(spec, content)
    if (r.state !== 'ok') throw new Error(`The staged file ${entry.name} is not valid any more. Nothing was restored.`)
    staged.push({ name: entry.name, content })
  }

  const replaced: AppliedRestore['replaced'] = []
  for (const f of staged) {
    const live = path.join(dataDir, f.name)
    let backup: string | null = null
    if (fs.existsSync(live)) {
      backup = backupNameFor(dataDir, f.name, now)
      fs.copyFileSync(live, backup, fs.constants.COPYFILE_EXCL)
      if (!fs.readFileSync(backup).equals(fs.readFileSync(live))) {
        throw new Error(`The copy ${backup} does not match ${live}; ${f.name} was not replaced. ${replaced.length} file(s) before it were already replaced.`)
      }
    }
    const tmp = `${live}.${process.pid}.tmp`
    fs.writeFileSync(tmp, f.content, 'utf8')
    fs.renameSync(tmp, live)
    replaced.push({ name: f.name, backup })
  }
  fs.rmSync(dir, { recursive: true, force: true })
  return { replaced, backupAppVersion: manifest.backupAppVersion, backupCreatedAt: manifest.backupCreatedAt }
}
