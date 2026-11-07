// Writes an assembled array to a raw image file so other tools (Data Recovery's "Open disk image",
// Deep Scan) can work on it. Only the output file is written; the members are only read.

import { open, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { BlockDevice } from '../device'

export interface ExportResult {
  path: string
  bytes: number
  cancelled: boolean
}

const STEP = 4 * 1024 * 1024

/**
 * Copies `dev` to `outPath`. Refuses to write over any of `protectedPaths` (the member images).
 * On cancel or error the partial file is deleted, so a half-written image is never left looking complete.
 */
export async function exportImage(
  dev: BlockDevice,
  outPath: string,
  protectedPaths: string[],
  onProgress?: (done: number, total: number) => void,
  signal?: AbortSignal
): Promise<ExportResult> {
  const out = resolve(outPath)
  const lower = (p: string) => resolve(p).toLowerCase()
  if (protectedPaths.some((p) => lower(p) === out.toLowerCase())) throw new Error('The image cannot be saved over one of the member images')
  const fh = await open(out, 'w')
  let done = 0
  let ok = false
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
    ok = done === dev.size
  } finally {
    await fh.close()
    if (!ok) await rm(out, { force: true })
  }
  return { path: out, bytes: done, cancelled: !ok }
}
