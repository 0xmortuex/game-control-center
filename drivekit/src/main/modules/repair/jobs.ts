// File Repair work that runs inside the repair worker thread (worker.ts): reading files, checking
// them and writing repaired copies. No Electron imports: this code runs off the main process, so a
// hostile file can only stall or crash its own worker, never the app.
//
// Paths reaching here were already checked by the main side (picked in DriveKit's file dialogs).

import { readFile, stat } from 'node:fs/promises'
import { basename, extname, resolve } from 'node:path'
import { analyzeAs, checkReference, detect, repairAs, writeUnique } from '../../../engine/repair'
import type { FileReport, RunProgress, RunResult } from './protocol'

/** Node reads at most 2^31 - 1 bytes into one buffer, so a file of exactly 2 GiB cannot be read either. */
export const MAX_FILE = 2 ** 31 - 1

export type Job =
  | { op: 'analyze'; files: string[]; reference: string | null }
  | { op: 'run'; files: string[]; reference: string | null; outDir: string }

/** Messages from the worker to the main side. */
export type JobMessage = { type: 'progress'; progress: RunProgress } | { type: 'done'; value: FileReport[] | RunResult[] } | { type: 'error'; message: string }

const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** Checks that `p` names an existing regular file small enough to read. */
export async function checkFile(p: string): Promise<{ path: string; size: number }> {
  const path = resolve(p)
  let st
  try {
    st = await stat(path)
  } catch (e) {
    throw new Error(`Cannot open ${path}: ${message(e)}`)
  }
  if (!st.isFile()) throw new Error(`${path} is not a regular file`)
  if (st.size > MAX_FILE) throw new Error(`${basename(path)} is 2 GB or larger (${st.size} bytes); DriveKit repairs files up to ${MAX_FILE} bytes`)
  return { path, size: st.size }
}

async function loadReference(p: string | null): Promise<Buffer | undefined> {
  if (!p) return undefined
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
    // `buf` is not used after this, so repairers may patch it in place (MP4 does, to avoid a second 2 GB copy).
    const fixed = repairAs(t.kind, buf, { reference })
    r.output = await writeUnique(outDir, basename(f.path), fixed.data)
    r.actions = fixed.actions
    r.status = 'repaired'
  } catch (e) {
    r.error = message(e)
  }
  return r
}

/** Runs one analyze or repair job, file by file, reporting progress before each file and at the end. */
export async function runJob(job: Job, onProgress: (p: RunProgress) => void): Promise<FileReport[] | RunResult[]> {
  const ref = await loadReference(job.reference)
  const total = job.files.length
  if (job.op === 'analyze') {
    const out: FileReport[] = []
    for (let i = 0; i < total; i++) {
      onProgress({ done: i, total, name: basename(job.files[i]!) })
      out.push(await analyzeFile(job.files[i]!, ref))
    }
    onProgress({ done: total, total, name: '' })
    return out
  }
  const out: RunResult[] = []
  for (let i = 0; i < total; i++) {
    onProgress({ done: i, total, name: basename(job.files[i]!) })
    out.push(await repairFile(job.files[i]!, job.outDir, ref))
  }
  onProgress({ done: total, total, name: '' })
  return out
}
