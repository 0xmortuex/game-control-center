// Backup & Restore: IPC handlers. All logic lives in src/engine/backup; this file adds dialogs,
// progress events, one-operation-per-set bookkeeping and Task Scheduler wiring.
//
// Disk image sets: the disk is read through the elevated read-only scan helper (image-source.ts).
// A run is rebuilt to an .img file chosen in the save dialog (backup:image-export); writing it to a
// disk is done by Clone & Migrate's own confirmed path (clone:plan / clone:start), never here.

import { app, dialog, shell } from 'electron'
import { existsSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  createTask,
  deleteKey,
  deleteTask,
  ensureSetDir,
  exportImageRun,
  findSetDir,
  hasKey,
  listRuns,
  loadSets,
  matchesFilter,
  newSetId,
  openSet,
  pruneSet,
  queryTask,
  readManifest,
  resolveKey,
  restoreRun,
  runBackup,
  runImageSource,
  saveKey,
  saveSets,
  unlockSet,
  validateSet,
  verifyImageSet,
  verifyRun,
  BACKUP_MODES,
  type BackupMode,
  type BackupSetConfig,
  type ConflictPolicy,
  type ImageSourceSpec,
  type LaunchCommand,
  type Progress,
  type RunInfo,
  type Schedule
} from '../../../engine/backup'
import { PickedPaths } from '../../picked'
import { listDisks, type WinDisk } from '../../windisks'
import { allowImageSource } from '../clone'
import { diskIdentities } from '../clone/winops'
import type { ModuleContext } from '../types'
import { openImageSource, windowsSourceDeps } from './image-source'
import { openableFolder } from './open-folder'

const CONFLICTS: ConflictPolicy[] = ['skip', 'overwrite', 'rename']

function launch(): LaunchCommand {
  // Unpackaged, process.execPath is electron.exe and needs the app folder as its first argument.
  return { exePath: process.execPath, appPath: app.isPackaged ? null : app.getAppPath() }
}

function sizeText(n: number): string {
  if (n >= 1024 ** 4) return `${(n / 1024 ** 4).toFixed(2)} TB`
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`
  return `${(n / 1024 ** 2).toFixed(1)} MB`
}

/**
 * The image source of a new set, from the disk and partition numbers the window picked. The disk's
 * unique ID and the description come from Windows here, never from the window.
 */
async function imageSpec(raw: unknown): Promise<ImageSourceSpec> {
  const o = (raw ?? {}) as { disk?: unknown; partition?: unknown }
  const disk = o.disk
  const partition = o.partition ?? null
  if (typeof disk !== 'number' || !Number.isSafeInteger(disk)) throw new Error('Choose the disk to image')
  if (partition !== null && (typeof partition !== 'number' || !Number.isSafeInteger(partition))) throw new Error('Choose the partition to image')
  const d: WinDisk | undefined = (await listDisks()).find((x) => x.number === disk)
  if (!d) throw new Error(`Disk ${disk} is not connected`)
  const facts = (await diskIdentities()).get(disk)
  if (!facts?.identity.uniqueId) throw new Error(`Windows reports no unique ID for disk ${disk}, so DriveKit could not tell later whether it is still the same disk.`)
  let description = `Disk ${d.number}: ${d.name} (${sizeText(d.size)}, ${d.partitionStyle})`
  if (partition !== null) {
    const p = d.partitions.find((x) => x.number === partition)
    if (!p) throw new Error(`Disk ${disk} has no partition ${partition}`)
    description += ` - partition ${p.number}${p.letter ? ` ${p.letter}:` : ''}${p.label ? ` "${p.label}"` : ''} (${p.fileSystem ?? p.type ?? 'unknown'}, ${sizeText(p.size)})`
  }
  return { disk, partition, uniqueId: facts.identity.uniqueId, description: description.slice(0, 300) }
}

function str(v: unknown, what: string): string {
  if (typeof v !== 'string' || !v) throw new Error(`${what} is missing`)
  return v
}

function optPassword(v: unknown): string | undefined {
  if (v === undefined || v === null || v === '') return undefined
  if (typeof v !== 'string') throw new Error('Password must be text')
  return v
}

export function register(ctx: ModuleContext): void {
  const busy = new Map<string, { op: string; ac: AbortController }>()
  // Folders the user chose in our dialogs; the window can't name arbitrary paths.
  const picked = new PickedPaths()
  // Folders a restore wrote into, so "Open folder" may open them.
  const restoredFolders = new Set<string>()
  const sourceDeps = () => windowsSourceDeps({ elevated: ctx.elevated, launch: { exe: process.execPath, baseArgs: app.isPackaged ? [] : [app.getAppPath()] } })

  async function setById(id: unknown): Promise<BackupSetConfig> {
    const sets = await loadSets(ctx.dataDir)
    const set = sets.find((s) => s.id === id)
    if (!set) throw new Error('That backup set no longer exists')
    return set
  }

  async function imageSetById(id: unknown): Promise<BackupSetConfig> {
    const set = await setById(id)
    if (set.kind !== 'image') throw new Error('This is a folder backup set, not a disk image set')
    return set
  }

  function refuseImage(set: BackupSetConfig): void {
    if (set.kind === 'image') throw new Error('Disk image runs have no file list. Restore the whole image instead (save it as an .img file or write it to a disk).')
  }

  async function setDirOf(set: BackupSetConfig): Promise<string> {
    const dir = await findSetDir(set.destination, set.id)
    if (!dir) throw new Error(`No backups of "${set.name}" were found in ${set.destination}. Is the destination drive connected?`)
    return dir
  }

  /** Runs one operation per set and streams throttled progress to the UI. */
  async function exclusive<T>(setId: string, op: string, fn: (onProgress: (p: Progress) => void, signal: AbortSignal) => Promise<T>): Promise<T> {
    const cur = busy.get(setId)
    if (cur) throw new Error(`This set is busy (${cur.op}). Wait for it to finish or cancel it.`)
    const ac = new AbortController()
    busy.set(setId, { op, ac })
    let last = 0
    const onProgress = (p: Progress) => {
      const now = Date.now()
      if (now - last < 100 && p.done !== p.total) return
      last = now
      ctx.send('backup-progress', { setId, op, ...p })
    }
    try {
      return await fn(onProgress, ac.signal)
    } finally {
      busy.delete(setId)
      ctx.send('backup-progress', { setId, op, phase: 'idle', done: 0, total: 0, bytes: 0 })
    }
  }

  async function applySchedule(set: BackupSetConfig, password: string | undefined): Promise<void> {
    if (!set.schedule) return
    if (set.encryption) {
      // A scheduled run has nobody to type the password, so a DPAPI-protected key is saved instead.
      if (password !== undefined) {
        const dir = await setDirOf(set)
        await saveKey(ctx.dataDir, set.id, await unlockSet(await openSet(dir, set.encryption), password))
      } else if (!(await hasKey(ctx.dataDir, set.id))) {
        throw new Error('Enter the set password so scheduled runs can encrypt without asking')
      }
    }
    await createTask(set.id, set.schedule, launch())
  }

  async function removeSchedule(id: string): Promise<void> {
    if ((await queryTask(id)).exists) await deleteTask(id)
    await deleteKey(ctx.dataDir, id)
  }

  ctx.handle('backup:list-sets', async () => {
    const sets = await loadSets(ctx.dataDir)
    const out: (BackupSetConfig & { lastRun: RunInfo | null; problem: string | null; busy: string | null })[] = []
    for (const s of sets) {
      let lastRun: RunInfo | null = null
      let problem: string | null = null
      try {
        const dir = await findSetDir(s.destination, s.id)
        if (dir) lastRun = [...(await listRuns(dir, s.encryption))].reverse().find((r) => r.complete) ?? null
        else problem = 'No backups found at the destination yet (or the drive is not connected)'
      } catch (e) {
        // Shown on the set card; one unreachable destination must not hide the other sets.
        problem = (e as Error).message
      }
      out.push({ ...s, lastRun, problem, busy: busy.get(s.id)?.op ?? null })
    }
    return out
  })

  ctx.handle('backup:save-set', async (raw: unknown, password: unknown) => {
    if (!raw || typeof raw !== 'object') throw new Error('Nothing to save')
    const input = raw as Partial<BackupSetConfig>
    const pw = optPassword(password)
    const sets = await loadSets(ctx.dataDir)
    const prev = input.id ? sets.find((s) => s.id === input.id) : undefined
    if (input.id && !prev) throw new Error('That backup set no longer exists')
    if (prev && (prev.kind === 'image') !== (input.kind === 'image')) throw new Error('A set cannot switch between folders and a disk image. Create a new set instead.')
    // The disk of an image set is fixed when the set is created (its runs form one chain).
    const image = input.kind === 'image' ? (prev?.image ?? (await imageSpec(input.image))) : undefined
    const set = validateSet({ ...input, id: prev?.id ?? newSetId(), ...(image ? { image, sources: [], excludes: [] } : {}) })
    // Folders must come from the folder dialog, or already be part of the saved set.
    const known = (p: string, old: string[]) => picked.has(p) || old.some((o) => o.toLowerCase() === p.toLowerCase())
    for (const s of set.sources) if (!known(s, prev?.sources ?? [])) throw new Error(`Choose the source folder ${s} with DriveKit's folder dialog`)
    if (!known(set.destination, prev ? [prev.destination] : [])) throw new Error("Choose the destination with DriveKit's folder dialog")
    if (busy.has(set.id)) throw new Error('Wait for the running operation on this set to finish')
    // Creates the set folder and header (salt, key check) or checks the password/encryption choice.
    await ensureSetDir(set, pw)
    await saveSets(ctx.dataDir, prev ? sets.map((s) => (s.id === set.id ? set : s)) : [...sets, set])
    try {
      if (set.schedule) await applySchedule(set, pw)
      else if (prev?.schedule) await removeSchedule(set.id)
    } catch (e) {
      throw new Error(`The set was saved, but the schedule could not be updated: ${(e as Error).message}`)
    }
    return set
  })

  ctx.handle('backup:delete-set', async (id: unknown) => {
    const set = await setById(id)
    if (busy.has(set.id)) throw new Error('Wait for the running operation on this set to finish')
    // Remove the task first: a task left behind would keep failing on a set that no longer exists.
    await removeSchedule(set.id)
    await saveSets(
      ctx.dataDir,
      (await loadSets(ctx.dataDir)).filter((s) => s.id !== set.id)
    )
    return { removed: set.id, dataKeptAt: set.destination }
  })

  ctx.handle('backup:pick-folders', async (opts: unknown) => {
    const o = (opts ?? {}) as { multi?: boolean; title?: string }
    const win = ctx.window()
    const props: ('openDirectory' | 'multiSelections' | 'createDirectory')[] = ['openDirectory', 'createDirectory']
    if (o.multi) props.push('multiSelections')
    const options = { title: typeof o.title === 'string' ? o.title : 'Choose a folder', properties: props }
    const r = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    if (r.canceled) return []
    picked.add(...r.filePaths)
    return r.filePaths
  })

  ctx.handle('backup:run', async (id: unknown, mode: unknown, password: unknown) => {
    const set = await setById(id)
    const m = (mode ?? set.mode) as BackupMode
    if (!BACKUP_MODES.includes(m)) throw new Error(`Unknown backup mode ${String(mode)}`)
    const pw = optPassword(password)
    return exclusive(set.id, 'backing up', async (onProgress, signal) => {
      const result =
        set.kind === 'image'
          ? await runImageSource(set, (c) => openImageSource(c, sourceDeps()), { mode: m, password: pw, onProgress, signal })
          : await runBackup(set, { mode: m, password: pw, onProgress, signal })
      const prune = set.retention > 0 ? await pruneSet(await setDirOf(set), set.retention, { password: pw, onProgress }) : null
      return { result, prune }
    })
  })

  ctx.handle('backup:cancel', async (id: unknown) => {
    const cur = busy.get(str(id, 'Set id'))
    if (!cur) return false
    cur.ac.abort()
    return true
  })

  ctx.handle('backup:list-runs', async (id: unknown) => {
    const set = await setById(id)
    const dir = await findSetDir(set.destination, set.id)
    if (!dir) return []
    return (await listRuns(dir, set.encryption)).reverse()
  })

  ctx.handle('backup:list-files', async (id: unknown, runId: unknown, filter: unknown, limit: unknown, password: unknown) => {
    const set = await setById(id)
    refuseImage(set)
    const dir = await setDirOf(set)
    // File names of an encrypted set are sealed in the manifest, so browsing needs the password.
    const header = await openSet(dir, set.encryption)
    const m = await readManifest(dir, str(runId, 'Run'), header, await resolveKey(header, { password: optPassword(password) }))
    const text = typeof filter === 'string' ? filter.trim().toLowerCase().replace(/\\/g, '/') : ''
    const max = typeof limit === 'number' && limit > 0 ? Math.min(limit, 2000) : 300
    const hits = text ? m.files.filter((f) => f.path.toLowerCase().includes(text)) : m.files
    return { total: hits.length, files: hits.slice(0, max).map((f) => ({ path: f.path, size: f.size, mtime: f.mtime })) }
  })

  ctx.handle('backup:restore', async (id: unknown, runId: unknown, opts: unknown) => {
    const set = await setById(id)
    refuseImage(set)
    const o = (opts ?? {}) as { target?: unknown; conflict?: unknown; paths?: unknown; password?: unknown }
    if (!CONFLICTS.includes(o.conflict as ConflictPolicy)) throw new Error('Choose what to do when a file already exists')
    const paths = Array.isArray(o.paths) ? o.paths.filter((p): p is string => typeof p === 'string' && p.trim() !== '') : []
    const target =
      o.target === 'original'
        ? ({ kind: 'original', allowedRoots: set.sources } as const)
        : ({ kind: 'folder', path: picked.assert(o.target, 'restore folder') } as const)
    const dir = await setDirOf(set)
    // Encrypted or not is decided by sets.json; a set.json in the destination that disagrees is refused.
    const header = await openSet(dir, set.encryption)
    const key = await resolveKey(header, { password: optPassword(o.password) })
    if (paths.length) {
      const m = await readManifest(dir, str(runId, 'Run'), header, key)
      const norm = paths.map((p) => p.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase())
      if (!m.files.some((f) => matchesFilter(f.path, norm))) throw new Error('No files in this backup match the path filter')
    }
    const res = await exclusive(set.id, 'restoring', (onProgress, signal) =>
      restoreRun(dir, str(runId, 'Run'), { target, conflict: o.conflict as ConflictPolicy, expectEncrypted: set.encryption, paths, key, onProgress, signal })
    )
    if (res.folder) restoredFolders.add(res.folder)
    return res
  })

  ctx.handle('backup:verify', async (id: unknown, runId: unknown, password: unknown) => {
    const set = await setById(id)
    const dir = await setDirOf(set)
    const opts = { expectEncrypted: set.encryption, password: optPassword(password) }
    if (set.kind === 'image') return exclusive(set.id, 'verifying', (onProgress, signal) => verifyImageSet(dir, { ...opts, runIds: [str(runId, 'Run')], onProgress, signal }))
    return exclusive(set.id, 'verifying', (onProgress, signal) => verifyRun(dir, str(runId, 'Run'), { ...opts, onProgress, signal }))
  })

  // Re-hashes every stored block of every run of a disk image set.
  ctx.handle('backup:verify-set', async (id: unknown, password: unknown) => {
    const set = await imageSetById(id)
    const dir = await setDirOf(set)
    return exclusive(set.id, 'verifying', (onProgress, signal) => verifyImageSet(dir, { expectEncrypted: set.encryption, password: optPassword(password), onProgress, signal }))
  })

  ctx.handle('backup:disks', () => listDisks())

  ctx.handle('backup:pick-image-file', async (suggested: unknown) => {
    const win = ctx.window()
    const name = typeof suggested === 'string' && /^[\w .()-]{1,80}$/.test(suggested) ? suggested : 'restored.img'
    const opts = { title: 'Save the restored disk image as', defaultPath: name, filters: [{ name: 'Disk images', extensions: ['img'] }] }
    const r = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts)
    if (r.canceled || !r.filePath) return null
    // The save dialog already asked before replacing a file.
    picked.add(r.filePath)
    return { path: r.filePath, overwrite: existsSync(r.filePath) }
  })

  // Rebuilds the full image of a run into an .img file (plus Clone's .json description), verified.
  ctx.handle('backup:image-export', async (id: unknown, runId: unknown, path: unknown, password: unknown) => {
    const set = await imageSetById(id)
    const file = picked.assert(path, 'image file')
    const dir = await setDirOf(set)
    const res = await exclusive(set.id, 'restoring', (onProgress, signal) =>
      exportImageRun(dir, str(runId, 'Run'), file, { expectEncrypted: set.encryption, password: optPassword(password), overwrite: existsSync(file), onProgress, signal })
    )
    // Clone & Migrate may now write this verified image to a disk (after its own plan and confirmations).
    allowImageSource(res.path)
    restoredFolders.add(dirname(res.path))
    return res
  })

  ctx.handle('backup:prune', async (id: unknown, password: unknown) => {
    const set = await setById(id)
    if (set.retention < 1) throw new Error('Set "keep last N full backups" first (0 keeps everything)')
    const dir = await setDirOf(set)
    const pw = optPassword(password)
    return exclusive(set.id, 'pruning', (onProgress) => pruneSet(dir, set.retention, { password: pw, onProgress }))
  })

  ctx.handle('backup:schedule-set', async (id: unknown, schedule: unknown, password: unknown) => {
    const set = await setById(id)
    const next = validateSet({ ...set, schedule: schedule as Schedule })
    if (!next.schedule) throw new Error('Choose a schedule')
    await applySchedule(next, optPassword(password))
    await saveSets(
      ctx.dataDir,
      (await loadSets(ctx.dataDir)).map((s) => (s.id === next.id ? next : s))
    )
    return next
  })

  ctx.handle('backup:schedule-clear', async (id: unknown) => {
    const set = await setById(id)
    await removeSchedule(set.id)
    const next = { ...set, schedule: null }
    await saveSets(
      ctx.dataDir,
      (await loadSets(ctx.dataDir)).map((s) => (s.id === next.id ? next : s))
    )
    return next
  })

  ctx.handle('backup:schedule-status', async (id: unknown) => {
    const set = await setById(id)
    const task = await queryTask(set.id)
    return { schedule: set.schedule, task, keySaved: set.encryption ? await hasKey(ctx.dataDir, set.id) : null }
  })

  ctx.handle('backup:open-folder', async (path: unknown) => {
    // shell.openPath would also run programs and shortcuts: only open folders DriveKit handed out.
    const allowed = [...(await loadSets(ctx.dataDir)).map((s) => s.destination), ...restoredFolders]
    const err = await shell.openPath(await openableFolder(path, allowed))
    if (err) throw new Error(err)
  })
}
