// Retention: keep the last N complete full runs and every run made after the oldest kept full
// (incrementals and differentials depend on it). Older runs are deleted, except blobs that a
// kept run still references: such a run keeps only those blobs and is marked pruned.json.
// Incomplete run folders (crashed or interrupted runs) are removed too; the lock guarantees
// no run is in progress.

import { readdir, rm, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { writeJsonAtomic } from './config'
import { listRunFolders, readHeader, readRunIndex, resolveKey, withLock } from './store'
import type { ProgressFn, PruneResult } from './types'

export interface PruneOptions {
  /** Password or saved key of an encrypted set: needed to authenticate the manifests pruning trusts. */
  password?: string
  key?: Buffer | null
  onProgress?: ProgressFn
}

export async function pruneSet(setDir: string, keepFull: number, opts: PruneOptions = {}): Promise<PruneResult> {
  const { onProgress } = opts
  if (!Number.isInteger(keepFull) || keepFull < 1) throw new Error('Pruning needs "keep last N full backups" set to 1 or more')
  return withLock(setDir, async () => {
    const folders = await listRunFolders(setDir)
    const result: PruneResult = { deletedRuns: [], keptBlobHolders: [], removedIncomplete: [] }
    for (const f of folders.filter((x) => x.state === 'incomplete')) {
      await rm(join(setDir, f.id), { recursive: true, force: true })
      result.removedIncomplete.push(f.id)
    }
    const complete = folders.filter((x) => x.state === 'complete').map((x) => x.id)
    const fulls = complete.filter((id) => id.endsWith('-full'))
    if (fulls.length <= keepFull) return result
    const oldestKept = fulls[fulls.length - keepFull]!
    const kept = complete.filter((id) => id >= oldestKept)
    const drop = complete.filter((id) => id < oldestKept)

    // Blobs referenced by any kept run, keyed "run/blob". Earlier pruned holders may also be needed.
    // For encrypted sets the key authenticates each manifest (HMAC over the blob list), so someone
    // who can write to the backup drive can't edit the list to make pruning delete needed blobs.
    // A kept run whose manifest can't be read or verified stops the prune.
    const header = await readHeader(setDir)
    const key = await resolveKey(header, { password: opts.password, key: opts.key })
    const referenced = new Set<string>()
    for (const id of kept) for (const b of (await readRunIndex(setDir, id, header, key)).blobs) referenced.add(`${b.run}/${b.blob}`)

    let done = 0
    const holders = [...drop, ...folders.filter((x) => x.state === 'pruned').map((x) => x.id)]
    for (const id of holders) {
      onProgress?.({ phase: 'pruning', done: done++, total: holders.length, bytes: 0, current: id })
      const dir = join(setDir, id)
      const needed = new Set([...referenced].filter((r) => r.startsWith(`${id}/`)).map((r) => r.slice(id.length + 1)))
      if (needed.size === 0) {
        await rm(dir, { recursive: true, force: true })
        if (drop.includes(id)) result.deletedRuns.push(id)
        continue
      }
      // Mark first, then delete the manifest: an interruption leaves a holder, never a half-run.
      await writeJsonAtomic(join(dir, 'pruned.json'), { prunedAt: Date.now(), blobs: [...needed] })
      await rm(join(dir, 'manifest.json'), { force: true })
      for (const b of await readdir(join(dir, 'blobs'))) if (!needed.has(b)) await unlink(join(dir, 'blobs', b))
      result.keptBlobHolders.push(id)
      if (drop.includes(id)) result.deletedRuns.push(id)
    }
    return result
  })
}
