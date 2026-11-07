// Restore and verify. Manifest paths are untrusted: they are sanitized part by part, folders are
// created one level at a time with realpath containment checks, and files are written with
// exclusive create (or temp file + rename for overwrite) so an existing file or link is never
// written through. Every restored file is hashed and compared with the manifest; a mismatch
// deletes the output and reports the file as failed.

import { randomBytes } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { lstat, mkdir, realpath, rename, rm, utimes } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { once } from 'node:events'
import { decodeBlob, hashStream, nullSink } from './codec'
import { isInside, makeContainedDir, sanitizeName, sanitizeParts } from './paths'
import { blobPath, readHeader, readManifest, resolveKey } from './store'
import type { ConflictPolicy, ManifestEntry, ProgressFn, RestoreResult, VerifyResult } from './types'

export type RestoreTarget = { kind: 'folder'; path: string } | { kind: 'original'; allowedRoots: string[] }

export interface RestoreOptions {
  target: RestoreTarget
  conflict: ConflictPolicy
  /** Only restore these paths (files or folders, manifest-relative). Empty or missing = everything. */
  paths?: string[]
  password?: string
  key?: Buffer | null
  onProgress?: ProgressFn
  signal?: AbortSignal
}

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

/** Decodes into a new file created with 'wx' and checks the hash. Removes the file on any failure. */
async function writeVerified(setDir: string, entry: ManifestEntry, dest: string, key: Buffer | null, signal?: AbortSignal): Promise<void> {
  const out = createWriteStream(dest, { flags: 'wx' })
  try {
    // Surface "file exists" from the open before decoding anything.
    await once(out, 'open')
    const r = await decodeBlob(blobPath(setDir, entry), out, key, signal)
    if (r.sha256 !== entry.sha256 || r.size !== entry.size) throw new Error('Restored content does not match the backup record (damaged)')
    // The stream may report finish before its handle is closed; set times only after close.
    if (!out.closed) await once(out, 'close')
  } catch (e) {
    out.destroy()
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') await rm(dest, { force: true })
    throw e
  }
  await utimes(dest, new Date(entry.mtime), new Date(entry.mtime))
}

function splitName(name: string): [string, string] {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, '']
}

export async function restoreRun(setDir: string, runId: string, opts: RestoreOptions): Promise<RestoreResult> {
  const header = await readHeader(setDir)
  const key = await resolveKey(header, { password: opts.password, key: opts.key })
  const manifest = await readManifest(setDir, runId)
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
      const { root, real, strip } = await rootFor(entry)
      const parts = sanitizeParts(strip ? entry.path.split('/').slice(1).join('/') : entry.path)
      if (!parts.length) throw new Error('Empty file name')
      const name = sanitizeName(parts.pop()!)
      const dir = await makeContainedDir(root, real, parts)
      if (!isInside(dir, root)) throw new Error('Unsafe folder name')
      let dest = join(dir, name)
      if (await exists(dest)) {
        if (opts.conflict === 'skip') {
          result.skipped++
          continue
        }
        if (opts.conflict === 'rename') {
          const [b, ext] = splitName(name)
          let i = 1
          while (await exists((dest = join(dir, `${b} (restored ${i})${ext}`)))) if (++i > 9999) throw new Error('Too many files with this name')
          await writeVerified(setDir, entry, dest, key, opts.signal)
          result.renamed++
        } else {
          // Write next to it, then replace: the old file stays intact if decoding fails, and a link
          // at `dest` is replaced rather than written through.
          const tmp = join(dir, `.${name}.${randomBytes(4).toString('hex')}.dkrestore`)
          await writeVerified(setDir, entry, tmp, key, opts.signal)
          try {
            await rename(tmp, dest)
          } catch (e) {
            await rm(tmp, { force: true })
            throw e
          }
        }
      } else {
        await writeVerified(setDir, entry, dest, key, opts.signal)
      }
      result.restored++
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
 * password of an encrypted set only the stored bytes can be checked; with it (or for plain sets)
 * each blob is decoded and its content hash compared too.
 */
export async function verifyRun(
  setDir: string,
  runId: string,
  opts: { password?: string; key?: Buffer | null; onProgress?: ProgressFn; signal?: AbortSignal } = {}
): Promise<VerifyResult> {
  const header = await readHeader(setDir)
  const canDecode = !header.encryption || !!opts.key || !!opts.password
  const key = canDecode ? await resolveKey(header, { password: opts.password, key: opts.key }) : null
  const manifest = await readManifest(setDir, runId)
  const result: VerifyResult = { runId, checked: 0, deep: canDecode, damaged: [] }
  const seen = new Map<string, string | null>()
  let done = 0
  for (const e of manifest.files) {
    opts.signal?.throwIfAborted()
    opts.onProgress?.({ phase: 'verifying', done, total: manifest.files.length, bytes: 0, current: e.path })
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
        else if (canDecode) {
          const r = await decodeBlob(p, nullSink(), key, opts.signal)
          if (r.sha256 !== e.sha256 || r.size !== e.size) problem = 'Decoded content does not match the original checksum'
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
