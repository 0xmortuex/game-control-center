// Writes recovered files. Runs in the app (normal user), never in the elevated helper.
// File and folder names come from the scanned disk, so they are untrusted: every path part is
// sanitised and the final path is checked to stay inside the chosen output folder.

import { mkdir, open, realpath, stat, utimes } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import type { FoundFile } from '../shared/types'
import { volumeGuids } from './volumes'

const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i

export function sanitizeName(raw: string): string {
  let s = raw.replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_').replace(/[. ]+$/g, '')
  if (s === '' || s === '.' || s === '..') s = '_'
  if (RESERVED.test(s)) s = `_${s}`
  if (s.length > 180) {
    const dot = s.lastIndexOf('.')
    const ext = dot > 0 && s.length - dot <= 16 ? s.slice(dot) : ''
    s = s.slice(0, 180 - ext.length) + ext
  }
  return s
}

export function sanitizeDir(dir: string): string[] {
  return dir
    .split(/[\\/]+/)
    .filter((p) => p !== '' && p !== '.')
    .map((p) => (p === '..' ? '_' : sanitizeName(p)))
    .slice(0, 32)
}

function refuse(letter: string): never {
  throw new Error(
    `Can't save to ${letter}: because that drive is being recovered. Saving there could overwrite the files you want back. Choose a folder on a different drive.`
  )
}

/** The nearest part of `p` that exists, so a not-yet-created output folder can still be checked. */
async function existingAncestor(p: string): Promise<string> {
  let cur = resolve(p)
  for (;;) {
    try {
      await stat(cur)
      return cur
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    }
    const up = dirname(cur)
    if (up === cur) throw new Error(`No part of ${p} exists`)
    cur = up
  }
}

/**
 * Refuses an output folder on a drive that is being recovered: writing there could overwrite the deleted data.
 * Compares Windows volume GUIDs, not path text, so \\?\ paths, volume GUID paths, junctions and folder
 * mount points can't slip past. (Serial numbers are not used: cloned disks share them.)
 */
export async function checkTarget(
  targetDir: string,
  sourceLetters: string[],
  guidsOf: (paths: string[]) => Promise<string[]> = volumeGuids
): Promise<void> {
  const letters = sourceLetters.map((l) => l.toUpperCase())
  const m = /^(?:\\\\[?.]\\)?([A-Za-z]):/.exec(resolve(targetDir))
  if (m && letters.includes(m[1]!.toUpperCase())) refuse(m[1]!.toUpperCase())
  if (!letters.length) return
  // Follow junctions and symlinks first; the volume lookup works on the final location.
  const target = await realpath(await existingAncestor(targetDir))
  const [targetGuid, ...sourceGuids] = await guidsOf([target, ...letters.map((l) => `${l}:\\`)])
  letters.forEach((l, i) => {
    if (sourceGuids[i] === targetGuid) refuse(l)
  })
}

/**
 * Creates root/parts... one level at a time, checking each level's real path before going deeper.
 * A junction or symlink already inside the output folder could point anywhere, including the
 * source drive, so nothing is created beneath a level that resolves outside `realRoot`.
 */
async function makeContainedDir(root: string, realRoot: string, parts: string[]): Promise<void> {
  let cur = root
  for (const part of parts) {
    cur = join(cur, part)
    try {
      await mkdir(cur)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    }
    const real = await realpath(cur)
    if (real !== realRoot && !real.startsWith(realRoot + sep)) throw new Error('Folder redirects outside the output folder')
  }
}

export interface RecoverResult {
  recovered: number
  bytes: number
  failed: { name: string; error: string }[]
  folder: string
}

export type ReadChunk = (file: FoundFile, offset: number, length: number) => Promise<Buffer>

const CHUNK = 4 * 1024 * 1024

async function openUnique(dir: string, name: string) {
  const dot = name.lastIndexOf('.')
  const base = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  for (let i = 0; i < 10000; i++) {
    const candidate = join(dir, i === 0 ? name : `${base} (${i})${ext}`)
    try {
      return { fh: await open(candidate, 'wx'), path: candidate }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    }
  }
  throw new Error(`Too many files named ${name}`)
}

export async function recoverFiles(
  files: FoundFile[],
  targetDir: string,
  read: ReadChunk,
  onProgress?: (done: number, total: number, bytes: number) => void,
  signal?: AbortSignal
): Promise<RecoverResult> {
  const root = resolve(targetDir)
  await mkdir(root, { recursive: true })
  const realRoot = await realpath(root)
  const result: RecoverResult = { recovered: 0, bytes: 0, failed: [], folder: root }
  let i = 0
  for (const f of files) {
    if (signal?.aborted) break
    i++
    try {
      const parts = [...(f.volume ? [sanitizeName(f.volume)] : []), ...(f.status === 'carved' ? ['Deep Scan'] : []), ...sanitizeDir(f.dir)]
      const dir = join(root, ...parts)
      if (dir !== root && !dir.startsWith(root + sep)) throw new Error('Unsafe folder name')
      await makeContainedDir(root, realRoot, parts)
      const { fh, path } = await openUnique(dir, sanitizeName(f.name))
      try {
        if (f.inline !== undefined) {
          await fh.write(Buffer.from(f.inline, 'base64'))
        } else {
          for (let off = 0; off < f.size; off += CHUNK) {
            const len = Math.min(CHUNK, f.size - off)
            const data = await read(f, off, len)
            if (data.length !== len) throw new Error(`Read ${data.length} of ${len} bytes at offset ${off}`)
            await fh.write(data, 0, data.length, off)
          }
        }
      } finally {
        await fh.close()
      }
      if (f.mtime) await utimes(path, new Date(f.mtime), new Date(f.mtime))
      result.recovered++
      result.bytes += f.size
    } catch (e) {
      result.failed.push({ name: f.dir ? `${f.dir}/${f.name}` : f.name, error: (e as Error).message })
    }
    onProgress?.(i, files.length, result.bytes)
  }
  return result
}
