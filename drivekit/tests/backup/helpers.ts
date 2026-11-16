import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { newSetId, readHeader, readManifest, resolveKey, type BackupSetConfig, type Manifest } from '../../src/engine/backup'

export async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'dk-backup-'))
}

export async function cleanup(dirs: string[]): Promise<void> {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
}

/** Writes files; an explicit mtime (seconds) keeps change detection deterministic in fast tests. */
export async function put(root: string, rel: string, data: string | Buffer, mtimeSec?: number): Promise<void> {
  const p = join(root, ...rel.split('/'))
  await mkdir(dirname(p), { recursive: true })
  await writeFile(p, data)
  if (mtimeSec !== undefined) await utimes(p, mtimeSec, mtimeSec)
}

/** Reads a whole tree into rel-path -> bytes (forward slashes). */
export async function readTree(root: string): Promise<Map<string, Buffer>> {
  const out = new Map<string, Buffer>()
  async function walk(dir: string, rel: string): Promise<void> {
    for (const d of await readdir(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${d.name}` : d.name
      if (d.isDirectory()) await walk(join(dir, d.name), r)
      else if (d.isFile()) out.set(r, await readFile(join(dir, d.name)))
    }
  }
  await walk(root, '')
  return out
}

export async function snapshot(root: string, exclude: (rel: string) => boolean = () => false): Promise<Map<string, Buffer>> {
  const t = await readTree(root)
  for (const k of [...t.keys()]) if (exclude(k)) t.delete(k)
  return t
}

export function sameTree(a: Map<string, Buffer>, b: Map<string, Buffer>): { ok: boolean; diff: string[] } {
  const diff: string[] = []
  for (const [k, v] of a) if (!b.has(k)) diff.push(`missing ${k}`)
  else if (!b.get(k)!.equals(v)) diff.push(`different ${k}`)
  for (const k of b.keys()) if (!a.has(k)) diff.push(`extra ${k}`)
  return { ok: diff.length === 0, diff }
}

export async function mtimeOf(p: string): Promise<number> {
  return (await stat(p)).mtimeMs
}

export function rnd(n: number): Buffer {
  return randomBytes(n)
}

export function makeSet(over: Partial<BackupSetConfig> & Pick<BackupSetConfig, 'sources' | 'destination'>): BackupSetConfig {
  return {
    id: newSetId(),
    name: 'Test set',
    mode: 'full',
    compression: false,
    encryption: false,
    excludes: [],
    retention: 0,
    schedule: null,
    ...over
  }
}

/** Reads a run's manifest, unlocking the set first when a password is given. */
export async function manifestOf(setDir: string, runId: string, password?: string): Promise<Manifest> {
  const header = await readHeader(setDir)
  const key = password === undefined ? null : await resolveKey(header, { password })
  return readManifest(setDir, runId, header, key)
}
