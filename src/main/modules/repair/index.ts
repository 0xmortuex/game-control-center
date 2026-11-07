// File Repair: IPC handlers. Originals are only ever read; repaired copies go to a folder the
// user picks, under a name that never replaces an existing file.
//
// The window is untrusted: files to check, the reference photo and the output folder must be ones
// the user chose in this module's dialogs. The work itself runs in a worker thread (runner.ts), so
// a hostile file cannot freeze the app; cancelling or closing the window stops it.

import { app, dialog, shell } from 'electron'
import { readFile, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { PickedPaths } from '../../picked'
import type { ModuleContext } from '../types'
import { checkFile, type Job } from './jobs'
import type { FileReport, RunRequest, RunResult } from './protocol'
import { startJob, type RunningJob } from './runner'

const MAX_FILES = 500
const MAX_PREVIEW = 64 * 1024 * 1024

const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

function pathList(v: unknown): string[] {
  if (!Array.isArray(v) || !v.length) throw new Error('Expected a list of files')
  if (v.length > MAX_FILES) throw new Error(`At most ${MAX_FILES} files at a time`)
  for (const p of v) if (typeof p !== 'string') throw new Error('Expected a list of file paths')
  return v as string[]
}

export function register(ctx: ModuleContext): void {
  // Files chosen in "Add files" or "Choose reference photo": the only inputs analyze and run accept.
  const inputs = new PickedPaths()
  // Folders chosen in "Choose folder": the only places repaired copies are written to.
  const folders = new PickedPaths()
  // Only files the user picked or DriveKit wrote may be read back for previews.
  const readable = new PickedPaths()
  // Folders DriveKit wrote repaired copies into (the only ones "Open folder" opens).
  const outFolders = new Set<string>()
  const active = new Set<RunningJob<unknown>>()

  const cancelAll = () => {
    for (const j of active) j.cancel()
  }
  // Workers would otherwise keep running (and holding files) while the app shuts down.
  app.on('window-all-closed', cancelAll)
  app.on('before-quit', cancelAll)

  const inputList = (v: unknown) => pathList(v).map((p) => inputs.assert(p, 'file'))
  const referenceOf = (v: unknown): string | null => (v === undefined || v === null || v === '' ? null : inputs.assert(v, 'reference photo'))

  const run = async <T>(job: Job, onProgress: Parameters<typeof startJob>[1]): Promise<T> => {
    const j = startJob<T>(job, onProgress)
    active.add(j)
    try {
      return await j.result
    } finally {
      active.delete(j)
    }
  }

  const pick = async (title: string, multi: boolean): Promise<string[]> => {
    const win = ctx.window()
    const opts: Electron.OpenDialogOptions = {
      title,
      properties: multi ? ['openFile', 'multiSelections'] : ['openFile'],
      filters: [
        { name: 'Supported files', extensions: ['jpg', 'jpeg', 'jpe', 'png', 'zip', 'docx', 'xlsx', 'pptx', 'odt', 'epub', 'pdf', 'mp4', 'm4v', 'mov'] },
        { name: 'All files', extensions: ['*'] }
      ]
    }
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    if (r.canceled) return []
    inputs.add(...r.filePaths)
    readable.add(...r.filePaths)
    return r.filePaths
  }

  ctx.handle('repair:pick-files', () => pick('Choose damaged files to repair', true))
  ctx.handle('repair:pick-reference', async () => (await pick('Choose a healthy photo from the same camera', false))[0] ?? null)
  ctx.handle('repair:pick-folder', async () => {
    const win = ctx.window()
    const opts: Electron.OpenDialogOptions = { title: 'Choose where to save repaired copies', properties: ['openDirectory', 'createDirectory'] }
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    const dir = r.canceled ? null : (r.filePaths[0] ?? null)
    if (dir) folders.add(dir)
    return dir
  })

  ctx.handle('repair:analyze', async (paths, reference) => {
    const files = inputList(paths)
    const ref = referenceOf(reference)
    return run<FileReport[]>({ op: 'analyze', files, reference: ref }, () => {})
  })

  ctx.handle('repair:run', async (req) => {
    const r = (req ?? {}) as Partial<RunRequest>
    const files = inputList(r.files)
    const outDir = resolve(folders.assert(r.outDir, 'output folder'))
    let st
    try {
      st = await stat(outDir)
    } catch (e) {
      throw new Error(`Cannot use the output folder: ${message(e)}`)
    }
    if (!st.isDirectory()) throw new Error(`${outDir} is not a folder`)
    const ref = referenceOf(r.reference)
    const results = await run<RunResult[]>({ op: 'run', files, reference: ref, outDir }, (p) => ctx.send('repair-progress', p))
    for (const res of results) {
      if (!res.output) continue
      readable.add(res.output)
      outFolders.add(outDir)
    }
    return results
  })

  ctx.handle('repair:cancel', () => {
    cancelAll()
  })

  ctx.handle('repair:read-file', async (p) => {
    if (typeof p !== 'string' || !readable.has(p)) throw new Error('Only picked or repaired files can be previewed')
    const f = await checkFile(p)
    if (f.size > MAX_PREVIEW) throw new Error('The file is too large to preview')
    return new Uint8Array(await readFile(f.path))
  })

  ctx.handle('repair:open-folder', async (dir) => {
    if (typeof dir !== 'string' || !outFolders.has(resolve(dir))) throw new Error('Not a folder DriveKit saved repaired files into')
    const err = await shell.openPath(dir)
    if (err) throw new Error(err)
  })
}
