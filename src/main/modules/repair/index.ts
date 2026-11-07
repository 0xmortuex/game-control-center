// File Repair: IPC handlers. Originals are only ever read; repaired copies go to a folder the
// user picks, under a name that never replaces an existing file.

import { dialog, shell } from 'electron'
import { readFile, stat } from 'node:fs/promises'
import { basename, extname, resolve } from 'node:path'
import { analyzeAs, checkReference, detect, repairAs, writeUnique } from '../../../engine/repair'
import type { ModuleContext } from '../types'
import type { FileReport, RunProgress, RunRequest, RunResult } from './protocol'

const MAX_FILE = 2 * 1024 * 1024 * 1024
const MAX_FILES = 500
const MAX_PREVIEW = 64 * 1024 * 1024

const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** Validates a path from the UI: a string naming an existing regular file of at most 2 GB. */
export async function checkFile(p: unknown): Promise<{ path: string; size: number }> {
  if (typeof p !== 'string' || !p.trim()) throw new Error('Expected a file path')
  const path = resolve(p)
  let st
  try {
    st = await stat(path)
  } catch (e) {
    throw new Error(`Cannot open ${path}: ${message(e)}`)
  }
  if (!st.isFile()) throw new Error(`${path} is not a regular file`)
  if (st.size > MAX_FILE) throw new Error(`${basename(path)} is larger than 2 GB, which is not supported`)
  return { path, size: st.size }
}

function pathList(v: unknown): string[] {
  if (!Array.isArray(v) || !v.length) throw new Error('Expected a list of files')
  if (v.length > MAX_FILES) throw new Error(`At most ${MAX_FILES} files at a time`)
  for (const p of v) if (typeof p !== 'string') throw new Error('Expected a list of file paths')
  return v as string[]
}

async function loadReference(p: unknown): Promise<Buffer | undefined> {
  if (p === undefined || p === null || p === '') return undefined
  const { path } = await checkFile(p)
  const buf = await readFile(path)
  checkReference(buf)
  return buf
}

export async function analyzeFile(p: string, reference?: Buffer): Promise<FileReport> {
  const r: FileReport = { path: p, name: basename(p), size: 0, label: 'Unknown', kind: null, fromExtension: false, ok: false, problems: [], repairable: false, needsReference: false, error: null }
  try {
    const f = await checkFile(p)
    Object.assign(r, { path: f.path, size: f.size })
    const buf = await readFile(f.path)
    const t = detect(buf, extname(f.path))
    Object.assign(r, { label: t.label, kind: t.kind, fromExtension: t.fromExtension })
    if (!t.kind) throw new Error('This file type is not supported (JPEG, PNG, ZIP/Office/EPUB, PDF and MP4/MOV are)')
    const a = analyzeAs(t.kind, buf, { reference })
    Object.assign(r, { ok: a.ok, problems: a.problems, repairable: a.repairable, needsReference: !!a.needsReference })
    if (t.fromExtension) r.problems.unshift(`The ${t.label} signature at the start of the file is missing; the type was taken from the file name`)
  } catch (e) {
    r.error = message(e)
  }
  return r
}

export async function repairFile(p: string, outDir: string, reference?: Buffer): Promise<RunResult> {
  const r: RunResult = { path: p, name: basename(p), kind: null, status: 'failed', output: null, actions: [], error: null }
  try {
    const f = await checkFile(p)
    r.path = f.path
    const buf = await readFile(f.path)
    const t = detect(buf, extname(f.path))
    r.kind = t.kind
    if (!t.kind) throw new Error('This file type is not supported')
    const a = analyzeAs(t.kind, buf, { reference })
    if (a.ok) {
      r.status = 'healthy'
      r.actions = ['No problems found, so no copy was written']
      return r
    }
    if (!a.repairable) throw new Error(a.problems.join('. '))
    const fixed = repairAs(t.kind, buf, { reference })
    r.output = await writeUnique(outDir, basename(f.path), fixed.data)
    r.actions = fixed.actions
    r.status = 'repaired'
  } catch (e) {
    r.error = message(e)
  }
  return r
}

export function register(ctx: ModuleContext): void {
  // Only files the user picked or DriveKit wrote may be read back for previews.
  const readable = new Set<string>()
  const outFolders = new Set<string>()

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
    for (const p of r.filePaths) readable.add(resolve(p))
    return r.filePaths
  }

  ctx.handle('repair:pick-files', () => pick('Choose damaged files to repair', true))
  ctx.handle('repair:pick-reference', async () => (await pick('Choose a healthy photo from the same camera', false))[0] ?? null)
  ctx.handle('repair:pick-folder', async () => {
    const win = ctx.window()
    const opts: Electron.OpenDialogOptions = { title: 'Choose where to save repaired copies', properties: ['openDirectory', 'createDirectory'] }
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    return r.canceled ? null : (r.filePaths[0] ?? null)
  })

  ctx.handle('repair:analyze', async (paths, reference) => {
    const list = pathList(paths)
    const ref = await loadReference(reference)
    const out: FileReport[] = []
    for (const p of list) out.push(await analyzeFile(p, ref))
    return out
  })

  ctx.handle('repair:run', async (req) => {
    const r = (req ?? {}) as Partial<RunRequest>
    const files = pathList(r.files)
    if (typeof r.outDir !== 'string' || !r.outDir.trim()) throw new Error('Choose an output folder first')
    const outDir = resolve(r.outDir)
    let st
    try {
      st = await stat(outDir)
    } catch (e) {
      throw new Error(`Cannot use the output folder: ${message(e)}`)
    }
    if (!st.isDirectory()) throw new Error(`${outDir} is not a folder`)
    const ref = await loadReference(r.reference)
    const results: RunResult[] = []
    for (let i = 0; i < files.length; i++) {
      ctx.send('repair-progress', { done: i, total: files.length, name: basename(files[i]!) } satisfies RunProgress)
      const res = await repairFile(files[i]!, outDir, ref)
      if (res.output) {
        readable.add(resolve(res.output))
        outFolders.add(outDir)
      }
      results.push(res)
    }
    ctx.send('repair-progress', { done: files.length, total: files.length, name: '' } satisfies RunProgress)
    return results
  })

  ctx.handle('repair:read-file', async (p) => {
    if (typeof p !== 'string' || !readable.has(resolve(p))) throw new Error('Only picked or repaired files can be previewed')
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
