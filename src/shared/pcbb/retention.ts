/**
 * Retention: keep at most `maxDays` UTC days and `maxBytes` in total, deleting the OLDEST day
 * files first. Only files named events-YYYY-MM-DD.ndjson are ever touched. The newest day file is
 * never deleted by the size rule (it is the one being written).
 */
import fs from 'node:fs'
import { dayOf, listDays } from './files'

export interface RetentionPolicy {
  maxDays: number
  maxBytes: number
}

export const DEFAULT_RETENTION: RetentionPolicy = { maxDays: 90, maxBytes: 200 * 1024 * 1024 }

export interface RetentionResult {
  deleted: string[]
  keptFiles: number
  keptBytes: number
}

export function applyRetention(dir: string, policy: RetentionPolicy, now: Date = new Date()): RetentionResult {
  if (!Number.isFinite(policy.maxDays) || policy.maxDays < 1) throw new Error('PC Black Box retention: maxDays must be at least 1.')
  if (!Number.isFinite(policy.maxBytes) || policy.maxBytes < 1024) throw new Error('PC Black Box retention: maxBytes must be at least 1024.')
  const files = listDays(dir)
  const deleted: string[] = []
  const cutoff = dayOf(new Date(now.getTime() - (policy.maxDays - 1) * 86_400_000))
  let kept = files.filter((f) => {
    if (f.day < cutoff) {
      fs.rmSync(f.file, { force: true })
      deleted.push(f.name)
      return false
    }
    return true
  })
  let total = kept.reduce((n, f) => n + f.bytes, 0)
  while (total > policy.maxBytes && kept.length > 1) {
    const oldest = kept[0]
    if (!oldest) break
    fs.rmSync(oldest.file, { force: true })
    deleted.push(oldest.name)
    total -= oldest.bytes
    kept = kept.slice(1)
  }
  return { deleted, keptFiles: kept.length, keptBytes: total }
}

/** Delete every day file (the "Clear the Black Box" button). Other files in the folder stay. */
export function clearAll(dir: string): string[] {
  const removed: string[] = []
  for (const f of listDays(dir)) {
    fs.rmSync(f.file, { force: true })
    removed.push(f.name)
  }
  return removed
}
