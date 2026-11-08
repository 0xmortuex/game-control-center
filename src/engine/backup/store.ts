// On-disk layout of a backup set:
//   <dest>/<setName>-<id>/set.json                 SetHeader (salt and key check, never the password)
//   <dest>/<setName>-<id>/<runId>/manifest.json     written last, atomically: its presence marks the run complete
//   <dest>/<setName>-<id>/<runId>/blobs/<n>.blk     files this run stored
//   <dest>/<setName>-<id>/<runId>/pruned.json       run was pruned but still holds blobs other runs need
// Everything read back from here is treated as untrusted and validated.
//
// Manifest of an unencrypted set: the Manifest object as JSON.
// Manifest of an encrypted set (format 2):
//   { format: 2, encrypted: true, body: "<JSON text>", mac: "<hex>" }
//   body = { setId, runId, mode, base, startedAt, finishedAt, summary, blobs, sealed }
//     summary: file/byte counts for the history list; blobs: [{ run, blob, blobSha256, blobSize }]
//     so stored bytes can be checked (and pruned) without the password; sealed: AES-256-GCM of
//     { sources, files, errors, skipped, notes } with AAD "DKM2|<setId>|<runId>".
//   mac = HMAC-SHA256 over body with a key derived (HKDF) from the set key. It is checked before
//   anything from body is used whenever the key is available.
// Whether a set is encrypted is decided by the app's own settings (sets.json), never by set.json
// alone: callers pass the expected state and a disagreement is refused (see openSet).
// Disk image runs (image.ts) use the same outer format with kind: "image"; readRunIndex, listRuns
// and pruning handle both kinds, readManifest refuses image runs.

import { randomBytes } from 'node:crypto'
import { mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { deriveKey, hmacHex, hmacMatches, KDF_DEFAULTS, keyMatches, makeKeyCheck, openText, sealText } from './codec'
import { writeJsonAtomic } from './config'
import { sanitizeName } from './paths'
import { BACKUP_MODES, type BackupMode, type BackupSetConfig, type Manifest, type ManifestEntry, type RunInfo, type SetHeader } from './types'

export const RUN_ID_RE = /^(\d{8}T\d{9}Z)-(full|incremental|differential)$/
export const BLOB_RE = /^\d{1,9}\.blk$/
const HEX64 = /^[a-f0-9]{64}$/
const MAX_FILES = 10_000_000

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
  if ((h.format !== 1 && h.format !== 2) || typeof h.id !== 'string' || typeof h.name !== 'string' || typeof h.created !== 'number') throw new Error('set.json has an unknown format')
  if (h.encryption !== null) {
    if (h.format === 1)
      throw new Error('This encrypted backup set was made by an older DriveKit whose format is no longer supported. Create a new encrypted set and back up again.')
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

/** Refuses a set folder whose header disagrees with the app's own record of whether the set is encrypted. */
export function checkExpected(header: SetHeader, expectEncrypted: boolean): void {
  if (!!header.encryption === expectEncrypted) return
  throw new Error(
    expectEncrypted
      ? "The backup folder says this set is not encrypted, but DriveKit's settings say it is. Its set.json may have been replaced; nothing was read from it."
      : "The backup folder says this set is encrypted, but DriveKit's settings say it is not. Its set.json may have been replaced; nothing was read from it."
  )
}

/** Reads the header of an existing set folder and checks it against the expected encryption state. */
export async function openSet(setDir: string, expectEncrypted: boolean): Promise<SetHeader> {
  const header = await readHeader(setDir)
  checkExpected(header, expectEncrypted)
  return header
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
  const header: SetHeader = { format: 2, id: cfg.id, name: cfg.name, created: Date.now(), encryption }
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

// ------------------------------------------------------------------ manifest validation

function count(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
}

function validEntry(e: unknown): e is ManifestEntry {
  if (!e || typeof e !== 'object') return false
  const o = e as Record<string, unknown>
  return (
    typeof o.path === 'string' &&
    o.path.length > 0 &&
    o.path.length < 4096 &&
    count(o.size) &&
    // Range-checked per file on restore; here it only has to be a real number.
    typeof o.mtime === 'number' &&
    Number.isFinite(o.mtime) &&
    typeof o.sha256 === 'string' &&
    HEX64.test(o.sha256) &&
    typeof o.run === 'string' &&
    RUN_ID_RE.test(o.run) &&
    typeof o.blob === 'string' &&
    BLOB_RE.test(o.blob) &&
    typeof o.gz === 'boolean' &&
    typeof o.blobSha256 === 'string' &&
    HEX64.test(o.blobSha256) &&
    count(o.blobSize)
  )
}

/** A stored blob as listed in the clear part of a manifest. */
export interface BlobRef {
  run: string
  blob: string
  blobSha256: string
  blobSize: number
}

function validBlobRef(e: unknown): e is BlobRef {
  if (!e || typeof e !== 'object') return false
  const o = e as Record<string, unknown>
  return typeof o.run === 'string' && RUN_ID_RE.test(o.run) && typeof o.blob === 'string' && BLOB_RE.test(o.blob) && typeof o.blobSha256 === 'string' && HEX64.test(o.blobSha256) && count(o.blobSize)
}

function isMode(v: unknown): v is BackupMode {
  return (BACKUP_MODES as readonly unknown[]).includes(v)
}

interface Summary {
  files: number
  totalBytes: number
  stored: number
  storedBytes: number
  errors: number
}

/** What can be known about a run without the password of an encrypted set. */
export interface RunIndex {
  runId: string
  mode: BackupMode
  base: string | null
  startedAt: number
  finishedAt: number
  summary: Summary
  /** Every blob the run needs, once each (including blobs stored by earlier runs). */
  blobs: BlobRef[]
}

export interface SealedBody {
  /** "image" for disk image runs; absent for file runs. */
  kind?: string
  setId: string
  runId: string
  mode: BackupMode
  base: string | null
  startedAt: number
  finishedAt: number
  summary: Summary
  blobs: BlobRef[]
  sealed: string
}

const blobId = (b: Pick<BlobRef, 'run' | 'blob'>) => `${b.run}/${b.blob}`
const sealAad = (setId: string, runId: string) => `DKM2|${setId}|${runId}`

function uniqueBlobs(files: ManifestEntry[]): BlobRef[] {
  const seen = new Map<string, BlobRef>()
  for (const f of files) if (!seen.has(blobId(f))) seen.set(blobId(f), { run: f.run, blob: f.blob, blobSha256: f.blobSha256, blobSize: f.blobSize })
  return [...seen.values()]
}

function summarize(m: Pick<Manifest, 'runId' | 'files' | 'errors'>): Summary {
  const mine = m.files.filter((e) => e.run === m.runId)
  return {
    files: m.files.length,
    totalBytes: m.files.reduce((a, e) => a + e.size, 0),
    stored: mine.length,
    storedBytes: mine.reduce((a, e) => a + e.blobSize, 0),
    errors: m.errors.length
  }
}

export function checkRunFields(o: Record<string, unknown>, setId: string, runId: string): void {
  if (o.runId !== runId || !isMode(o.mode)) throw new Error(`Manifest of run ${runId} has an unknown format`)
  if (o.setId !== setId) throw new Error(`Manifest of run ${runId} belongs to a different backup set`)
  if (o.base !== null && (typeof o.base !== 'string' || !RUN_ID_RE.test(o.base))) throw new Error(`Manifest of run ${runId} has an invalid base run`)
  if (typeof o.startedAt !== 'number' || typeof o.finishedAt !== 'number') throw new Error(`Manifest of run ${runId} has invalid times`)
}

function checkContent(o: Record<string, unknown>, runId: string): void {
  if (!Array.isArray(o.files) || o.files.length > MAX_FILES || !o.files.every(validEntry)) throw new Error(`Manifest of run ${runId} has invalid file entries`)
  if (!Array.isArray(o.sources) || !o.sources.every((s) => s && typeof s.key === 'string' && typeof s.path === 'string'))
    throw new Error(`Manifest of run ${runId} has invalid sources`)
  for (const k of ['errors', 'skipped', 'notes']) if (!Array.isArray(o[k])) o[k] = []
}

export async function readManifestJson(setDir: string, runId: string): Promise<Record<string, unknown>> {
  if (!RUN_ID_RE.test(runId)) throw new Error(`Invalid run id ${runId}`)
  let raw: unknown
  try {
    raw = JSON.parse(await readFile(join(setDir, runId, 'manifest.json'), 'utf8'))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`Run ${runId} is incomplete or missing`)
    throw new Error(`Manifest of run ${runId} is damaged: ${(e as Error).message}`)
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`Manifest of run ${runId} is damaged`)
  return raw as Record<string, unknown>
}

/** Summary and blob list, the parts of a run index that are readable without the password. */
export function checkIndexFields(b: Record<string, unknown>, runId: string): void {
  const s = b.summary as Record<string, unknown> | undefined
  if (!s || !['files', 'totalBytes', 'stored', 'storedBytes', 'errors'].every((k) => count(s[k]))) throw new Error(`Manifest of run ${runId} has an invalid summary`)
  if (!Array.isArray(b.blobs) || b.blobs.length > MAX_FILES || !b.blobs.every(validBlobRef)) throw new Error(`Manifest of run ${runId} has invalid blob entries`)
}

/** Parses the clear body of an encrypted manifest; checks its MAC first when the key is given. */
export function readSealedBody(outer: Record<string, unknown>, header: SetHeader, runId: string, key: Buffer | null): SealedBody {
  if (outer.format !== 2 || outer.encrypted !== true || typeof outer.body !== 'string' || typeof outer.mac !== 'string' || !HEX64.test(outer.mac))
    throw new Error(`Manifest of run ${runId} is not an encrypted manifest although the set is encrypted: it may have been replaced`)
  if (key && !hmacMatches(key, outer.body, outer.mac)) throw new Error(`Manifest of run ${runId} failed its integrity check (damaged or tampered)`)
  let body: unknown
  try {
    body = JSON.parse(outer.body)
  } catch (e) {
    throw new Error(`Manifest of run ${runId} is damaged: ${(e as Error).message}`)
  }
  if (!body || typeof body !== 'object') throw new Error(`Manifest of run ${runId} is damaged`)
  const b = body as Record<string, unknown>
  checkRunFields(b, header.id, runId)
  checkIndexFields(b, runId)
  if (typeof b.sealed !== 'string') throw new Error(`Manifest of run ${runId} has no encrypted part`)
  return b as unknown as SealedBody
}

/** Writes a run's manifest atomically: sealed and authenticated for encrypted sets, plain otherwise. */
export async function writeManifest(setDir: string, header: SetHeader, manifest: Manifest, key: Buffer | null): Promise<void> {
  const file = join(setDir, manifest.runId, 'manifest.json')
  if (!header.encryption) return writeJsonAtomic(file, manifest)
  if (!key) throw new Error('Internal error: writing an encrypted manifest needs the key')
  const { sources, files, errors, skipped, notes } = manifest
  const body: SealedBody = {
    setId: manifest.setId,
    runId: manifest.runId,
    mode: manifest.mode,
    base: manifest.base,
    startedAt: manifest.startedAt,
    finishedAt: manifest.finishedAt,
    summary: summarize(manifest),
    blobs: uniqueBlobs(files),
    sealed: sealText(key, sealAad(manifest.setId, manifest.runId), JSON.stringify({ sources, files, errors, skipped, notes }))
  }
  const text = JSON.stringify(body)
  await writeJsonAtomic(file, { format: 2, encrypted: true, body: text, mac: hmacHex(key, text) })
}

/**
 * Reads a run's full manifest. For an encrypted set the key is required: the MAC is checked, the
 * sealed part decrypted and every file's blob cross-checked with the clear blob list.
 */
export async function readManifest(setDir: string, runId: string, header: SetHeader, key: Buffer | null): Promise<Manifest> {
  const outer = await readManifestJson(setDir, runId)
  const notImage = (kind: unknown) => {
    if (kind === 'image') throw new Error(`Run ${runId} is a disk image run, not a file backup`)
  }
  if (!header.encryption) {
    notImage(outer.kind)
    if (outer.encrypted === true) throw new Error(`Manifest of run ${runId} is encrypted although the set is not`)
    if (outer.format !== 1 && outer.format !== 2) throw new Error(`Manifest of run ${runId} has an unknown format`)
    checkRunFields(outer, header.id, runId)
    checkContent(outer, runId)
    return { ...(outer as unknown as Manifest), encrypted: false }
  }
  if (!key) throw new Error('This backup set is encrypted: enter its password')
  const body = readSealedBody(outer, header, runId, key)
  notImage(body.kind)
  let inner: unknown
  try {
    inner = JSON.parse(openText(key, sealAad(header.id, runId), body.sealed))
  } catch (e) {
    throw new Error(`Manifest of run ${runId}: ${(e as Error).message}`)
  }
  if (!inner || typeof inner !== 'object') throw new Error(`Manifest of run ${runId} is damaged`)
  const o = inner as Record<string, unknown>
  checkContent(o, runId)
  const files = o.files as ManifestEntry[]
  const listed = new Map(body.blobs.map((b) => [blobId(b), b]))
  for (const f of files) {
    const b = listed.get(blobId(f))
    if (!b || b.blobSha256 !== f.blobSha256 || b.blobSize !== f.blobSize) throw new Error(`Manifest of run ${runId} is inconsistent (damaged or tampered)`)
  }
  return {
    format: 2,
    setId: body.setId,
    runId,
    mode: body.mode,
    base: body.base,
    startedAt: body.startedAt,
    finishedAt: body.finishedAt,
    encrypted: true,
    sources: o.sources as Manifest['sources'],
    files,
    errors: o.errors as Manifest['errors'],
    skipped: o.skipped as Manifest['skipped'],
    notes: o.notes as string[]
  }
}

/**
 * What can be read about a run without the password: counts and the list of blobs it needs.
 * For an encrypted set without the key this part is not authenticated (it is enough to check
 * stored bytes for accidental damage, nothing is restored from it). With the key it is.
 */
export async function readRunIndex(setDir: string, runId: string, header: SetHeader, key: Buffer | null): Promise<RunIndex> {
  if (!header.encryption) {
    const outer = await readManifestJson(setDir, runId)
    if (outer.kind === 'image') {
      if (outer.encrypted === true) throw new Error(`Manifest of run ${runId} is encrypted although the set is not`)
      checkRunFields(outer, header.id, runId)
      checkIndexFields(outer, runId)
      const o = outer as unknown as RunIndex
      return { runId, mode: o.mode, base: o.base, startedAt: o.startedAt, finishedAt: o.finishedAt, summary: o.summary, blobs: o.blobs }
    }
    const m = await readManifest(setDir, runId, header, null)
    return { runId, mode: m.mode, base: m.base, startedAt: m.startedAt, finishedAt: m.finishedAt, summary: summarize(m), blobs: uniqueBlobs(m.files) }
  }
  const b = readSealedBody(await readManifestJson(setDir, runId), header, runId, key)
  return { runId, mode: b.mode, base: b.base, startedAt: b.startedAt, finishedAt: b.finishedAt, summary: b.summary, blobs: b.blobs }
}

export function blobPath(setDir: string, entry: Pick<ManifestEntry, 'run' | 'blob'>): string {
  // Both parts are regex-checked when manifests are read, so this cannot leave the set folder.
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

/**
 * Runs of a set, oldest first. A run whose manifest can't be read is reported with `problem`
 * (and complete: false) instead of failing the whole list.
 */
export async function listRuns(setDir: string, expectEncrypted: boolean): Promise<RunInfo[]> {
  const header = await openSet(setDir, expectEncrypted)
  const out: RunInfo[] = []
  const blank = (id: string, problem: string | null): RunInfo => ({
    id,
    mode: runMode(id),
    complete: false,
    startedAt: 0,
    finishedAt: 0,
    base: null,
    files: 0,
    totalBytes: 0,
    stored: 0,
    storedBytes: 0,
    errors: 0,
    problem
  })
  for (const f of await listRunFolders(setDir)) {
    if (f.state === 'pruned') continue
    if (f.state === 'incomplete') {
      out.push(blank(f.id, null))
      continue
    }
    let ix: RunIndex
    try {
      ix = await readRunIndex(setDir, f.id, header, null)
    } catch (e) {
      out.push(blank(f.id, (e as Error).message))
      continue
    }
    out.push({ id: ix.runId, mode: ix.mode, complete: true, startedAt: ix.startedAt, finishedAt: ix.finishedAt, base: ix.base, ...ix.summary, problem: null })
  }
  return out
}

// ------------------------------------------------------------------ lock

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    // EPERM means the process exists but belongs to someone else.
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Lock files hold "<pid>:<random>" (format 1 wrote just the pid). */
function holderAlive(text: string): boolean {
  const pid = Number(text.trim().split(':')[0])
  // Unreadable content is treated as live: never take over a lock we can't attribute.
  if (!Number.isInteger(pid) || pid <= 0) return true
  return pidAlive(pid)
}

async function readLock(lock: string): Promise<string | null> {
  try {
    return await readFile(lock, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw e
  }
}

async function createLock(lock: string, text: string): Promise<boolean> {
  let fh
  try {
    fh = await open(lock, 'wx')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw e
  }
  try {
    await fh.writeFile(text)
  } finally {
    await fh.close()
  }
  return true
}

const BUSY = 'Another backup or prune of this set is running'

async function acquireLock(lock: string, token: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    if (await createLock(lock, token)) return
    const seen = await readLock(lock)
    if (seen === null) continue // released meanwhile
    if (holderAlive(seen)) throw new Error(BUSY)
    // Stale: move it aside atomically, then check that what we moved is the lock we judged dead.
    const aside = `${lock}.stale-${randomBytes(6).toString('hex')}`
    try {
      await rename(lock, aside)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue // someone else moved it first
      throw e
    }
    const moved = await readFile(aside, 'utf8')
    if (moved !== seen) {
      // Another process replaced the stale lock between our read and the rename: give it back.
      await createLock(lock, moved)
      await rm(aside, { force: true })
      throw new Error(BUSY)
    }
    await rm(aside, { force: true })
  }
  throw new Error(BUSY)
}

async function releaseLock(lock: string, token: string): Promise<void> {
  // Only delete the lock if it is still ours.
  if ((await readLock(lock)) === token) await rm(lock, { force: true })
}

/** One writer per set (run or prune). A lock left by a crashed process is taken over. */
export async function withLock<T>(setDir: string, fn: () => Promise<T>): Promise<T> {
  const lock = join(setDir, 'lock')
  const token = `${process.pid}:${randomBytes(8).toString('hex')}`
  await acquireLock(lock, token)
  try {
    return await fn()
  } finally {
    await releaseLock(lock, token)
  }
}
