// Writes an assembled array to a raw image file so other tools (Data Recovery's "Open disk image",
// Deep Scan) can work on it. Only the output file is written; the members are only read.

import { randomBytes } from 'node:crypto'
import { open, realpath, rename, rm, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import type { BlockDevice } from '../device'

export interface ExportResult {
  path: string
  bytes: number
  cancelled: boolean
}

const STEP = 4 * 1024 * 1024

function isNotFound(e: unknown): boolean {
  return (e as NodeJS.ErrnoException).code === 'ENOENT'
}

/**
 * Throws if `out` already exists and is one of `protectedPaths`. Paths alone can't tell: the same file
 * has many names (\?\ prefixes, 8.3 names, hard links, symlinks, junctions, subst drives, \localhost\c$),
 * so the check compares file identity (volume + file id, which is what ino holds on Windows) and real paths.
 */
async function assertNotMember(out: string, protectedPaths: string[]): Promise<void> {
  const lower = (p: string) => resolve(p).toLowerCase()
  if (protectedPaths.some((p) => lower(p) === out.toLowerCase())) throw new Error('The image cannot be saved over one of the member images')
  let target
  try {
    target = await stat(out, { bigint: true })
  } catch (e) {
    // A file that does not exist yet can't be a member: members are open and so exist.
    if (isNotFound(e)) return
    throw e
  }
  if (!target.isFile()) throw new Error(`${out} exists and is not a file`)
  const targetReal = (await realpath(out)).toLowerCase()
  for (const p of protectedPaths) {
    const m = await stat(p, { bigint: true })
    if ((m.dev === target.dev && m.ino === target.ino) || (await realpath(p)).toLowerCase() === targetReal) {
      throw new Error('The image cannot be saved over one of the member images')
    }
  }
}

/**
 * Copies `dev` to `outPath`. Refuses to write over any of `protectedPaths` (the member images).
 * The image is written to a new temporary file next to `outPath` and only renamed over it once it is
 * complete. On cancel or error only that temporary file is deleted: a file already at `outPath` is left as it was.
 */
export async function exportImage(
  dev: BlockDevice,
  outPath: string,
  protectedPaths: string[],
  onProgress?: (done: number, total: number) => void,
  signal?: AbortSignal
): Promise<ExportResult> {
  const out = resolve(outPath)
  await assertNotMember(out, protectedPaths)
  const tmp = join(dirname(out), `.${basename(out)}.${randomBytes(6).toString('hex')}.partial`)
  // 'wx' fails if the name exists, so the temporary file is always one this call created.
  const fh = await open(tmp, 'wx')
  let done = 0
  let ok = false
  try {
    try {
      while (done < dev.size) {
        if (signal?.aborted) break
        const len = Math.min(STEP, dev.size - done)
        const b = await dev.read(done, len)
        if (b.length !== len) throw new Error(`Array read returned ${b.length} of ${len} bytes at ${done}`)
        await fh.write(b, 0, len, done)
        done += len
        onProgress?.(done, dev.size)
      }
    } finally {
      await fh.close()
    }
    if (done === dev.size) {
      // Checked again right before replacing, in case the target changed while the image was written.
      await assertNotMember(out, protectedPaths)
      await rename(tmp, out)
      ok = true
    }
  } finally {
    if (!ok) await rm(tmp, { force: true })
  }
  return { path: out, bytes: done, cancelled: !ok }
}
