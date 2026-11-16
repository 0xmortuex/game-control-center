// Restore and verify. Manifest paths are untrusted: they are sanitized part by part, folders are
// created one level at a time with realpath containment checks. Each file is decoded into a temp
// file next to its destination, hashed and compared with the manifest, given its time, and only
// then renamed to its final name, so a damaged or tampered blob never appears under the real name.
// The caller says whether the set is encrypted (from DriveKit's own settings); a set folder that
// disagrees is refused before anything is read from it.

import { randomBytes } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { lstat, mkdir, realpath, rename, rm, utimes } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { once } from 'node:events'
import { blobBinding, decodeBlob, hashStream, nullSink } from './codec'
import { isInside, makeContainedDir, sanitizeName, sanitizeParts } from './paths'
import { blobPath, openSet, readManifest, readRunIndex, resolveKey } from './store'
import type { ConflictPolicy, ManifestEntry, ProgressFn, RestoreResult, VerifyResult } from './types'

export type RestoreTarget = { kind: 'folder'; path: string } | { kind: 'original'; allowedRoots: string[] }

export interface RestoreOptions {
  target: RestoreTarget
  conflict: ConflictPolicy
  /** Whether DriveKit's own settings say the set is encrypted. */
  expectEncrypted: boolean
  /** Only restore these paths (files or folders, manifest-relative). Empty or missing = everything. */
  paths?: string[]
  password?: string
  key?: Buffer | null
  onProgress?: ProgressFn
  signal?: AbortSignal
}

/**
 * Modification times DriveKit can set back. Node on Windows passes whole seconds as a 32-bit
 * unsigned value, so anything outside 1970..2106 would silently become a different time.
 */
export const MTIME_MIN = 0
export const MTIME_MAX = 4294967295000

function normFilter(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase()
}

export function matchesFilter(path: string, filters: string[]): boolean {
  if (!filters.length) return true
  const p = path.toLowerCase()
  return filters.some((f) => f === '' || p === f || p.startsWith(`${f}/`))
}

async function exists(p: string): Promise<boolean> {
  try {
    await lstat(p)
    return true
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw e
  }
}

/**
 * Decodes into a new temp file (created with 'wx'), checks size and hash, closes it and sets its
 * time. Returns the temp path; removes it on any failure.
 */
async function decodeToTemp(setDir: string, setId: string, entry: ManifestEntry, dir: string, name: string, key: Buffer | null, signal?: AbortSignal): Promise<string> {
  const tmp = join(dir, `.${name.slice(0, 120)}.${randomBytes(4).toString('hex')}.dkrestore`)
  const out = createWriteStream(tmp, { flags: 'wx' })
  try {
    // Surface "file exists" from the open before decoding anything.
    await once(out, 'open')
    const r = await decodeBlob(blobPath(setDir, entry), out, key, { bind: blobBinding(setId, entry.run, entry.blob), maxSize: entry.size, signal })
    if (r.sha256 !== entry.sha256 || r.size !== entry.size) throw new Error('Restored content does not match the backup record (damaged)')
    // The stream may report finish before its handle is closed; set times only after close.
    if (!out.closed) await once(out, 'close')
    await utimes(tmp, new Date(entry.mtime), new Date(entry.mtime))
  } catch (e) {
    out.destroy()
    if (!out.closed) await once(out, 'close').catch(() => undefined)
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') await rm(tmp, { force: true })
    throw e
  }
  return tmp
}

function splitName(name: string): [string, string] {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, '']
}

export async function restoreRun(setDir: string, runId: string, opts: RestoreOptions): Promise<RestoreResult> {
  const header = await openSet(setDir, opts.expectEncrypted)
  const key = await resolveKey(header, { password: opts.password, key: opts.key })
  const manifest = await readManifest(setDir, runId, header, key)
  const filters = (opts.paths ?? []).map(normFilter)
  const entries = manifest.files.filter((e) => matchesFilter(e.path, filters))
  const result: RestoreResult = { restored: 0, skipped: 0, renamed: 0, bytes: 0, failed: [], folder: null }

  // Resolve each destination root once. In "original" mode a root must be one of the set's
  // current sources: the manifest alone can't send files to an arbitrary folder.
  const roots = new Map<string, { root: string; real: string; strip: boolean }>()
  const allowed = opts.target.kind === 'original' ? opts.target.allowedRoots.map((r) => resolve(r)) : []
  async function rootFor(entry: ManifestEntry): Promise<{ root: string; real: string; strip: boolean }> {
    if (opts.target.kind === 'folder') {
      const cached = roots.get('')
      if (cached) return cached
      const root = resolve(opts.target.path)
      await mkdir(root, { recursive: true })
      const r = { root, real: await realpath(root), strip: false }
      roots.set('', r)
      result.folder = root
      return r
    }
    const k = entry.path.split('/')[0]!
    const cached = roots.get(k)
    if (cached) return cached
    const src = manifest.sources.find((s) => s.key === k)
    if (!src) throw new Error('The backup record does not say which source folder this file came from')
    const root = resolve(src.path)
    if (!allowed.some((a) => a.toLowerCase() === root.toLowerCase())) throw new Error(`Original folder ${root} is not one of this set's source folders`)
    await mkdir(root, { recursive: true })
    const r = { root, real: await realpath(root), strip: true }
    roots.set(k, r)
    return r
  }

  let done = 0
  for (const entry of entries) {
    opts.signal?.throwIfAborted()
    opts.onProgress?.({ phase: 'restoring', done, total: entries.length, bytes: result.bytes, current: entry.path })
    done++
    try {
      if (!(entry.mtime >= MTIME_MIN && entry.mtime <= MTIME_MAX)) throw new Error('The backup record has an impossible modification time for this file (damaged or tampered)')
      const { root, real, strip } = await rootFor(entry)
      const parts = sanitizeParts(strip ? entry.path.split('/').slice(1).join('/') : entry.path)
      if (!parts.length) throw new Error('Empty file name')
      const name = sanitizeName(parts.pop()!)
      const dir = await makeContainedDir(root, real, parts)
      if (!isInside(dir, root)) throw new Error('Unsafe folder name')
      const dest = join(dir, name)
      const existed = await exists(dest)
      if (existed && opts.conflict === 'skip') {
        result.skipped++
        continue
      }
      const tmp = await decodeToTemp(setDir, header.id, entry, dir, name, key, opts.signal)
      try {
        if (existed && opts.conflict === 'overwrite') {
          // Replaces the file (or a link at `dest`) instead of writing through it.
          await rename(tmp, dest)
        } else {
          // Never replace a file here. rename() would overwrite, so the name is checked right
          // before; a file created by something else in that instant is the only window.
          let final = dest
          if (existed) {
            const [b, ext] = splitName(name)
            let i = 1
            while (await exists((final = join(dir, `${b} (restored ${i})${ext}`)))) if (++i > 9999) throw new Error('Too many files with this name')
          } else if (await exists(final)) throw new Error('A file with this name appeared while restoring; it was left alone')
          await rename(tmp, final)
          if (existed) result.renamed++
        }
      } catch (e) {
        await rm(tmp, { force: true })
        throw e
      }
      if (!(existed && opts.conflict === 'rename')) result.restored++
      result.bytes += entry.size
    } catch (e) {
      if (opts.signal?.aborted) throw e
      result.failed.push({ path: entry.path, error: (e as Error).message })
    }
  }
  opts.onProgress?.({ phase: 'restoring', done, total: entries.length, bytes: result.bytes })
  return result
}

/**
 * Re-hashes every blob the run needs (including blobs stored by earlier runs). Without the
 * password of an encrypted set only the stored bytes can be checked, against the manifest's clear
 * (unauthenticated) blob list; with it (or for plain sets) the manifest is authenticated and each
 * blob is decoded and its content hash compared too.
 */
export async function verifyRun(
  setDir: string,
  runId: string,
  opts: { expectEncrypted: boolean; password?: string; key?: Buffer | null; onProgress?: ProgressFn; signal?: AbortSignal }
): Promise<VerifyResult> {
  const header = await openSet(setDir, opts.expectEncrypted)
  const canDecode = !header.encryption || !!opts.key || !!opts.password
  const key = canDecode ? await resolveKey(header, { password: opts.password, key: opts.key }) : null
  type Item = { path: string; run: string; blob: string; blobSha256: string; blobSize: number; content: { sha256: string; size: number } | null }
  let items: Item[]
  if (canDecode) {
    items = (await readManifest(setDir, runId, header, key)).files.map((e) => ({ ...e, content: { sha256: e.sha256, size: e.size } }))
  } else {
    // File names are sealed: report blobs by their stored location instead.
    items = (await readRunIndex(setDir, runId, header, null)).blobs.map((b) => ({ ...b, path: `${b.run}/blobs/${b.blob}`, content: null }))
  }
  const result: VerifyResult = { runId, checked: 0, deep: canDecode, damaged: [] }
  const seen = new Map<string, string | null>()
  let done = 0
  for (const e of items) {
    opts.signal?.throwIfAborted()
    opts.onProgress?.({ phase: 'verifying', done, total: items.length, bytes: 0, current: e.path })
    done++
    const id = `${e.run}/${e.blob}`
    let problem: string | null
    if (seen.has(id)) problem = seen.get(id)!
    else {
      problem = null
      const p = blobPath(setDir, e)
      try {
        const st = await lstat(p)
        if (st.size !== e.blobSize) problem = `Stored size is ${st.size} bytes, expected ${e.blobSize}`
        else if ((await hashStream(p)) !== e.blobSha256) problem = 'Stored bytes do not match their checksum'
        else if (e.content) {
          const r = await decodeBlob(p, nullSink(), key, { bind: blobBinding(header.id, e.run, e.blob), maxSize: e.content.size, signal: opts.signal })
          if (r.sha256 !== e.content.sha256 || r.size !== e.content.size) problem = 'Decoded content does not match the original checksum'
        }
      } catch (err) {
        if (opts.signal?.aborted) throw err
        problem = (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'Stored file is missing' : (err as Error).message
      }
      seen.set(id, problem)
      result.checked++
    }
    if (problem) result.damaged.push({ path: e.path, run: e.run, blob: e.blob, problem })
  }
  return result
}
