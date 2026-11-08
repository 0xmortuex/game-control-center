// Unattended run for Task Scheduler:  DriveKit.exe [app path] --drivekit-backup <setId>
// Exit codes: 0 success, 1 failed, 2 finished but some files could not be backed up,
// 3 backup succeeded but backup.log could not be written.

import { appendFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { getSet, SET_ID_RE } from './config'
import { loadKey } from './keystore'
import { pruneSet } from './prune'
import { runImageBackup, type ImageRunOptions, type ImageRunResult, type ImageSource } from './image'
import { runBackup } from './run'
import { findSetDir } from './store'
import type { BackupMode, BackupSetConfig, RunResult } from './types'

export const EXIT = { ok: 0, failed: 1, partial: 2, logFailed: 3 } as const

/** A disk or partition opened for imaging; close() releases it (and any shadow copies). */
export interface OpenedImageSource {
  source: ImageSource
  close(): Promise<void>
}

export interface HeadlessDeps {
  /** Opens the source of a disk image set. Needs Windows and administrator rights, so the app supplies it. */
  openImageSource?(cfg: BackupSetConfig): Promise<OpenedImageSource>
}

/** Opens the source of an image set, runs one image backup and releases the source again, also on failure. */
export async function runImageSource(cfg: BackupSetConfig, openSource: (cfg: BackupSetConfig) => Promise<OpenedImageSource>, opts: ImageRunOptions): Promise<ImageRunResult> {
  const opened = await openSource(cfg)
  let r: ImageRunResult
  try {
    r = await runImageBackup(cfg, opened.source, opts)
  } catch (e) {
    await opened.close().catch((c: unknown) => {
      throw new Error(`${(e as Error).message} (and while releasing the disk: ${(c as Error).message})`)
    })
    throw e
  }
  await opened.close()
  return r
}

function runImageSet(cfg: BackupSetConfig, mode: BackupMode, key: Buffer | null, deps: HeadlessDeps): Promise<RunResult> {
  if (!deps.openImageSource) throw new Error('Disk image sets cannot be run here (no disk access)')
  return runImageSource(cfg, deps.openImageSource, { mode, key })
}

export async function runBackupHeadless(setId: string, dataDir: string, deps: HeadlessDeps = {}): Promise<number> {
  let code: number
  let line: string
  try {
    if (!SET_ID_RE.test(setId)) throw new Error(`Invalid backup set id ${JSON.stringify(setId)}`)
    const cfg = await getSet(dataDir, setId)
    const mode = cfg.schedule?.mode ?? cfg.mode
    const key = cfg.encryption ? await loadKey(dataDir, setId) : null
    if (cfg.encryption && !key) throw new Error('This encrypted set has no saved key for scheduled runs. Open DriveKit and save the schedule again with the password.')
    const r = cfg.kind === 'image' ? await runImageSet(cfg, mode, key, deps) : await runBackup(cfg, { mode, key })
    let pruned = ''
    if (cfg.retention > 0) {
      const dir = await findSetDir(cfg.destination, cfg.id)
      if (!dir) throw new Error('The set folder disappeared after the run')
      const p = await pruneSet(dir, cfg.retention, { key })
      pruned = ` pruned=${p.deletedRuns.length}`
    }
    code = r.errors.length ? EXIT.partial : EXIT.ok
    line = `${code === EXIT.ok ? 'OK' : 'PARTIAL'} run=${r.runId} mode=${r.mode} files=${r.files} stored=${r.stored} storedBytes=${r.storedBytes} errors=${r.errors.length}${pruned}`
    if (r.errors.length) line += ` firstError=${JSON.stringify(`${r.errors[0]!.path}: ${r.errors[0]!.error}`)}`
  } catch (e) {
    code = EXIT.failed
    line = `FAILED ${JSON.stringify((e as Error).message)}`
  }
  const full = `${new Date().toISOString()} set=${setId.replace(/[^a-zA-Z0-9]/g, '?')} ${line}`
  try {
    await mkdir(dataDir, { recursive: true })
    await appendFile(join(dataDir, 'backup.log'), `${full}\n`, 'utf8')
  } catch (e) {
    console.error(`${full}\nCould not write backup.log: ${(e as Error).message}`)
    return code === EXIT.ok ? EXIT.logFailed : code
  }
  if (code === EXIT.ok) console.log(full)
  else console.error(full)
  return code
}
