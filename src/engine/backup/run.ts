// Runs one backup. Full stores every file; incremental stores files changed since the previous
// complete run of any kind; differential stores files changed since the last complete full run.
// A file is unchanged when size and mtime match the base run. When they differ the file is
// stored and hashed in one read; if the hash still matches the base, the new blob is dropped
// and the entry keeps pointing at the old one.
//
// The manifest is written last, atomically. Until then the run folder is just "incomplete" and
// is ignored by restore and listing, so a crash or cancel never affects earlier runs.

import { lstat, mkdir, readdir, rm } from 'node:fs/promises'
import { basename, join, parse } from 'node:path'
import { encodeFile } from './codec'
import { writeJsonAtomic } from './config'
import { compileExcludes, type ExcludeMatcher } from './glob'
import { sanitizeName } from './paths'
import { ensureSetDir, listRunFolders, readManifest, resolveKey, withLock } from './store'
import type { BackupMode, BackupSetConfig, Manifest, ManifestEntry, ProgressFn, RunResult } from './types'

export interface RunOptions {
  mode: BackupMode
  password?: string
  key?: Buffer | null
  onProgress?: ProgressFn
  signal?: AbortSignal
  /** For tests: fixed clock. */
  now?: () => Date
}

interface Candidate {
  abs: string
  path: string
  size: number
  mtime: number
}

/** Short stable names for each source folder inside the manifest ("Documents", "D", "Photos (2)"). */
export function sourceKeys(sources: string[]): { key: string; path: string }[] {
  const used = new Set<string>()
  return sources.map((path) => {
    const base = basename(path) || parse(path).root.replace(/[:\\/]+/g, '') || 'source'
    let key = sanitizeName(base)
    for (let i = 2; used.has(key.toLowerCase()); i++) key = `${sanitizeName(base)} (${i})`
    used.add(key.toLowerCase())
    return { key, path }
  })
}

function stamp(d: Date): string {
  const p = (n: number, w = 2) => String(n).padStart(w, '0')
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}${p(d.getUTCMilliseconds(), 3)}Z`
}

async function walk(
  root: string,
  key: string,
  exclude: ExcludeMatcher,
  out: Candidate[],
  skipped: Manifest['skipped'],
  errors: Manifest['errors'],
  signal?: AbortSignal
): Promise<void> {
  const stack: string[] = ['']
  while (stack.length) {
    signal?.throwIfAborted()
    const rel = stack.pop()!
    const dir = rel ? join(root, ...rel.split('/')) : root
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (e) {
      if (!rel) throw new Error(`Cannot read source folder ${root}: ${(e as Error).message}`)
      errors.push({ path: `${key}/${rel}`, error: `Folder not read: ${(e as Error).message}` })
      continue
    }
    for (const d of entries) {
      const childRel = rel ? `${rel}/${d.name}` : d.name
      if (exclude(childRel, d.name)) continue
      const abs = join(dir, d.name)
      // Junctions show up as symbolic links. Following them could loop or leave the source.
      if (d.isSymbolicLink()) {
        skipped.push({ path: `${key}/${childRel}`, reason: 'link or junction (not followed)' })
        continue
      }
      if (d.isDirectory()) {
        stack.push(childRel)
        continue
      }
      if (!d.isFile()) {
        skipped.push({ path: `${key}/${childRel}`, reason: 'not a regular file' })
        continue
      }
      try {
        const st = await lstat(abs)
        out.push({ abs, path: `${key}/${childRel}`, size: st.size, mtime: st.mtimeMs })
      } catch (e) {
        errors.push({ path: `${key}/${childRel}`, error: (e as Error).message })
      }
    }
  }
}

function lc(p: string): string {
  return p.toLowerCase()
}

export async function runBackup(cfg: BackupSetConfig, opts: RunOptions): Promise<RunResult> {
  const { dir: setDir, header } = await ensureSetDir(cfg)
  const key = await resolveKey(header, { password: opts.password, key: opts.key })
  return withLock(setDir, async () => {
    const folders = await listRunFolders(setDir)
    const complete = folders.filter((f) => f.state === 'complete').map((f) => f.id)
    const notes: string[] = []
    let mode = opts.mode
    let baseId: string | null = null
    if (mode !== 'full') {
      const lastFull = [...complete].reverse().find((id) => id.endsWith('-full')) ?? null
      if (!lastFull) {
        notes.push(`No full backup existed yet, so this ${mode} run was made as a full backup.`)
        mode = 'full'
      } else baseId = mode === 'incremental' ? complete[complete.length - 1]! : lastFull
    }
    const base = baseId ? await readManifest(setDir, baseId) : null
    const baseByPath = new Map<string, ManifestEntry>((base?.files ?? []).map((e) => [lc(e.path), e]))

    const now = opts.now ?? (() => new Date())
    let started = now()
    let runId = ''
    let runDir = ''
    for (let i = 0; i < 1000; i++) {
      runId = `${stamp(new Date(started.getTime() + i))}-${mode}`
      runDir = join(setDir, runId)
      try {
        await mkdir(runDir)
        break
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
        runId = ''
      }
    }
    if (!runId) throw new Error('Could not create a run folder (too many runs at the same time)')
    started = now()

    try {
      const blobs = join(runDir, 'blobs')
      await mkdir(blobs)
      const exclude = compileExcludes(cfg.excludes)
      const errors: Manifest['errors'] = []
      const skipped: Manifest['skipped'] = []
      const candidates: Candidate[] = []
      const sources = sourceKeys(cfg.sources)
      opts.onProgress?.({ phase: 'scanning', done: 0, total: 0, bytes: 0 })
      for (const s of sources) await walk(s.path, s.key, exclude, candidates, skipped, errors, opts.signal)

      const total = candidates.length
      const totalBytes = candidates.reduce((a, c) => a + c.size, 0)
      const files: ManifestEntry[] = []
      let done = 0
      let bytes = 0
      let blobNo = 0
      for (const c of candidates) {
        opts.signal?.throwIfAborted()
        opts.onProgress?.({ phase: 'backing up', done, total, bytes, current: c.path })
        const prev = baseByPath.get(lc(c.path))
        if (mode !== 'full' && prev && prev.size === c.size && prev.mtime === c.mtime) {
          files.push({ ...prev, path: c.path })
        } else {
          const blob = `${++blobNo}.blk`
          const dest = join(blobs, blob)
          try {
            const r = await encodeFile(c.abs, dest, { gzip: cfg.compression, key, signal: opts.signal })
            if (mode !== 'full' && prev && prev.sha256 === r.sha256 && prev.size === r.size) {
              // Only the timestamp changed: keep the old bytes, record the new mtime.
              await rm(dest)
              files.push({ ...prev, path: c.path, mtime: c.mtime })
            } else {
              files.push({ path: c.path, size: r.size, mtime: c.mtime, sha256: r.sha256, run: runId, blob, gz: cfg.compression, blobSha256: r.blobSha256, blobSize: r.blobSize })
            }
          } catch (e) {
            if (opts.signal?.aborted) throw e
            await rm(dest, { force: true })
            // Keep the last good version in the manifest so a locked file isn't recorded as deleted.
            if (prev) {
              files.push({ ...prev, path: c.path })
              errors.push({ path: c.path, error: `${(e as Error).message} (kept the version from ${prev.run})` })
            } else errors.push({ path: c.path, error: (e as Error).message })
          }
        }
        done++
        bytes += c.size
      }
      opts.onProgress?.({ phase: 'backing up', done, total, bytes })

      const manifest: Manifest = {
        format: 1,
        setId: cfg.id,
        runId,
        mode,
        base: baseId,
        startedAt: started.getTime(),
        finishedAt: now().getTime(),
        encrypted: !!key,
        sources,
        files,
        errors,
        skipped,
        notes
      }
      await writeJsonAtomic(join(runDir, 'manifest.json'), manifest)
      const mine = files.filter((f) => f.run === runId)
      return {
        runId,
        mode,
        files: files.length,
        totalBytes,
        stored: mine.length,
        storedBytes: mine.reduce((a, f) => a + f.blobSize, 0),
        errors,
        skipped,
        notes
      }
    } catch (e) {
      // The run never got a manifest, so nothing references its folder: remove it.
      try {
        await rm(runDir, { recursive: true, force: true })
      } catch (cleanup) {
        throw new Error(`${(e as Error).message}. Also could not remove the unfinished run folder ${runDir}: ${(cleanup as Error).message}`)
      }
      throw e
    }
  })
}
