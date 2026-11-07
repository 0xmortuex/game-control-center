// On-disk layout of a backup set:
//   <dest>/<setName>-<id>/set.json                 SetHeader (salt and key check, never the password)
//   <dest>/<setName>-<id>/<runId>/manifest.json     written last, atomically: its presence marks the run complete
//   <dest>/<setName>-<id>/<runId>/blobs/<n>.blk     files this run stored
//   <dest>/<setName>-<id>/<runId>/pruned.json       run was pruned but still holds blobs other runs need
// Everything read back from here is treated as untrusted and validated.

import { randomBytes } from 'node:crypto'
import { mkdir, open, readdir, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { deriveKey, KDF_DEFAULTS, keyMatches, makeKeyCheck } from './codec'
import { writeJsonAtomic } from './config'
import { sanitizeName } from './paths'
import { BACKUP_MODES, type BackupMode, type BackupSetConfig, type Manifest, type ManifestEntry, type RunInfo, type SetHeader } from './types'

export const RUN_ID_RE = /^(\d{8}T\d{9}Z)-(full|incremental|differential)$/
export const BLOB_RE = /^\d{1,9}\.blk$/
const HEX64 = /^[a-f0-9]{64}$/

export function setDirName(cfg: Pick<BackupSetConfig, 'name' | 'id'>): string {
  return `${sanitizeName(cfg.name).slice(0, 60)}-${cfg.id}`
}

/** Finds the set folder by id, so renaming a set doesn't lose its earlier backups. */
export async function findSetDir(destination: string, id: string): Promise<string | null> {
  let names: string[]
  try {
    names = await readdir(destination)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw e
  }
  for (const n of names) {
    if (!n.endsWith(`-${id}`)) continue
    const dir = join(destination, n)
    const header = await readHeader(dir).catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return null
      throw e
    })
    if (header && header.id === id) return dir
  }
  return null
}

export async function readHeader(setDir: string): Promise<SetHeader> {
  const raw = JSON.parse(await readFile(join(setDir, 'set.json'), 'utf8')) as unknown
  if (!raw || typeof raw !== 'object') throw new Error('set.json is damaged')
  const h = raw as Record<string, unknown>
  if (h.format !== 1 || typeof h.id !== 'string' || typeof h.name !== 'string' || typeof h.created !== 'number') throw new Error('set.json has an unknown format')
  if (h.encryption !== null) {
    const e = h.encryption as Record<string, unknown> | undefined
    if (
      !e ||
      e.cipher !== 'aes-256-gcm' ||
      e.kdf !== 'scrypt' ||
      typeof e.salt !== 'string' ||
      typeof e.check !== 'string' ||
      ![e.N, e.r, e.p].every((x) => typeof x === 'number' && Number.isInteger(x) && x > 0) ||
      // Bounds stop a tampered header from making scrypt use absurd memory.
      (e.N as number) > 1 << 20 ||
      (e.r as number) > 32 ||
      (e.p as number) > 16
    )
      throw new Error('set.json has invalid encryption settings')
  }
  return raw as SetHeader
}

/**
 * Returns the set folder, creating it and its header on first use. Encryption is fixed when the
 * header is created: a set can't switch between encrypted and plain later.
 */
export async function ensureSetDir(cfg: BackupSetConfig, password?: string): Promise<{ dir: string; header: SetHeader; key: Buffer | null }> {
  const found = await findSetDir(cfg.destination, cfg.id)
  if (found) {
    const header = await readHeader(found)
    if (!!header.encryption !== cfg.encryption)
      throw new Error(
        header.encryption
          ? 'The existing backups of this set are encrypted, so encryption cannot be turned off. Create a new set instead.'
          : 'The existing backups of this set are not encrypted, so encryption cannot be turned on. Create a new set instead.'
      )
    const key = header.encryption && password !== undefined ? await unlock(header, password) : null
    return { dir: found, header, key }
  }
  const dir = join(cfg.destination, setDirName(cfg))
  await mkdir(dir, { recursive: true })
  let encryption: SetHeader['encryption'] = null
  let key: Buffer | null = null
  if (cfg.encryption) {
    if (!password) throw new Error('Enter a password to create this encrypted backup set')
    const salt = randomBytes(16)
    key = await deriveKey(password, salt, KDF_DEFAULTS)
    encryption = { cipher: 'aes-256-gcm', kdf: 'scrypt', ...KDF_DEFAULTS, salt: salt.toString('base64'), check: makeKeyCheck(key) }
  }
  const header: SetHeader = { format: 1, id: cfg.id, name: cfg.name, created: Date.now(), encryption }
  await writeJsonAtomic(join(dir, 'set.json'), header)
  return { dir, header, key }
}

export async function unlock(header: SetHeader, password: string): Promise<Buffer> {
  if (!header.encryption) throw new Error('This backup set is not encrypted')
  const e = header.encryption
  const key = await deriveKey(password, Buffer.from(e.salt, 'base64'), { N: e.N, r: e.r, p: e.p })
  if (!keyMatches(key, e.check)) throw new Error('Wrong password for this backup set')
  return key
}

/** Accepts either a password or an already-derived key (scheduled runs) and checks it. */
export async function resolveKey(header: SetHeader, creds: { password?: string; key?: Buffer | null }): Promise<Buffer | null> {
  if (!header.encryption) return null
  if (creds.key) {
    if (!keyMatches(creds.key, header.encryption.check)) throw new Error('The saved key does not match this backup set')
    return creds.key
  }
  if (creds.password === undefined || creds.password === '') throw new Error('This backup set is encrypted: enter its password')
  return unlock(header, creds.password)
}

function validEntry(e: unknown): e is ManifestEntry {
  if (!e || typeof e !== 'object') return false
  const o = e as Record<string, unknown>
  return (
    typeof o.path === 'string' &&
    o.path.length > 0 &&
    o.path.length < 4096 &&
    typeof o.size === 'number' &&
    o.size >= 0 &&
    typeof o.mtime === 'number' &&
    typeof o.sha256 === 'string' &&
    HEX64.test(o.sha256) &&
    typeof o.run === 'string' &&
    RUN_ID_RE.test(o.run) &&
    typeof o.blob === 'string' &&
    BLOB_RE.test(o.blob) &&
    typeof o.gz === 'boolean' &&
    typeof o.blobSha256 === 'string' &&
    HEX64.test(o.blobSha256) &&
    typeof o.blobSize === 'number'
  )
}

export async function readManifest(setDir: string, runId: string): Promise<Manifest> {
  if (!RUN_ID_RE.test(runId)) throw new Error(`Invalid run id ${runId}`)
  let raw: unknown
  try {
    raw = JSON.parse(await readFile(join(setDir, runId, 'manifest.json'), 'utf8'))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`Run ${runId} is incomplete or missing`)
    throw new Error(`Manifest of run ${runId} is damaged: ${(e as Error).message}`)
  }
  const m = raw as Record<string, unknown>
  if (!m || m.format !== 1 || m.runId !== runId || !(BACKUP_MODES as readonly unknown[]).includes(m.mode)) throw new Error(`Manifest of run ${runId} has an unknown format`)
  if (!Array.isArray(m.files) || !m.files.every(validEntry)) throw new Error(`Manifest of run ${runId} has invalid file entries`)
  if (!Array.isArray(m.sources) || !m.sources.every((s) => s && typeof s.key === 'string' && typeof s.path === 'string'))
    throw new Error(`Manifest of run ${runId} has invalid sources`)
  for (const k of ['errors', 'skipped', 'notes']) if (!Array.isArray(m[k])) m[k] = []
  return m as unknown as Manifest
}

export function blobPath(setDir: string, entry: Pick<ManifestEntry, 'run' | 'blob'>): string {
  // Both parts are regex-checked in readManifest, so this cannot leave the set folder.
  if (!RUN_ID_RE.test(entry.run) || !BLOB_RE.test(entry.blob)) throw new Error('Invalid blob reference')
  return join(setDir, entry.run, 'blobs', entry.blob)
}

export function runMode(runId: string): BackupMode {
  const m = RUN_ID_RE.exec(runId)
  if (!m) throw new Error(`Invalid run id ${runId}`)
  return m[2] as BackupMode
}

export interface RunFolder {
  id: string
  state: 'complete' | 'incomplete' | 'pruned'
}

/** All run folders, oldest first. Run ids sort by time because the timestamp is fixed-width. */
export async function listRunFolders(setDir: string): Promise<RunFolder[]> {
  const out: RunFolder[] = []
  for (const d of await readdir(setDir, { withFileTypes: true })) {
    if (!d.isDirectory() || !RUN_ID_RE.test(d.name)) continue
    const has = async (f: string) =>
      stat(join(setDir, d.name, f)).then(
        () => true,
        (e: NodeJS.ErrnoException) => {
          if (e.code === 'ENOENT') return false
          throw e
        }
      )
    const state = (await has('pruned.json')) ? 'pruned' : (await has('manifest.json')) ? 'complete' : 'incomplete'
    out.push({ id: d.name, state })
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

export async function listRuns(setDir: string): Promise<RunInfo[]> {
  const out: RunInfo[] = []
  for (const f of await listRunFolders(setDir)) {
    if (f.state === 'pruned') continue
    if (f.state === 'incomplete') {
      out.push({ id: f.id, mode: runMode(f.id), complete: false, startedAt: 0, finishedAt: 0, base: null, files: 0, totalBytes: 0, stored: 0, storedBytes: 0, errors: 0 })
      continue
    }
    const m = await readManifest(setDir, f.id)
    const mine = m.files.filter((e) => e.run === m.runId)
    out.push({
      id: m.runId,
      mode: m.mode,
      complete: true,
      startedAt: m.startedAt,
      finishedAt: m.finishedAt,
      base: m.base,
      files: m.files.length,
      totalBytes: m.files.reduce((a, e) => a + e.size, 0),
      stored: mine.length,
      storedBytes: mine.reduce((a, e) => a + e.blobSize, 0),
      errors: m.errors.length
    })
  }
  return out
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    // EPERM means the process exists but belongs to someone else.
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** One writer per set (run or prune). A lock left by a crashed process is taken over. */
export async function withLock<T>(setDir: string, fn: () => Promise<T>): Promise<T> {
  const lock = join(setDir, 'lock')
  for (let attempt = 0; ; attempt++) {
    try {
      const fh = await open(lock, 'wx')
      await fh.writeFile(String(process.pid))
      await fh.close()
      break
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || attempt > 0) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Another backup or prune of this set is running')
        throw e
      }
      const pid = Number((await readFile(lock, 'utf8')).trim())
      if (Number.isInteger(pid) && pid > 0 && pidAlive(pid)) throw new Error('Another backup or prune of this set is running')
      await rm(lock, { force: true })
    }
  }
  try {
    return await fn()
  } finally {
    await rm(lock, { force: true })
  }
}
