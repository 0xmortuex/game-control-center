// DriveKit's partition mover: the one Partition Manager step that Windows' own tools cannot do.
//
// It is started only by the move step of the Partition Manager's elevated, hash-checked script
// (Invoke-DkMove in src/engine/partitions-ops/script.ts), after that script has checked the disk
// and partition identity, BitLocker and dynamic disks, and taken the disk offline:
//
//   <exe> [appPath] --drivekit-move-worker <%ProgramData%\DriveKit\run-<id>\move-<guid>.json>
//
// The job file is in the run's work folder, which only Administrators can write. The mover copies
// the data on the raw, offline disk with the journal in %ProgramData%\DriveKit\moves (on another
// disk, checked by the script) and writes <job>.result.json for the script:
//   { ok, touched, moved, error?, warning? }
// `touched` false means nothing on the disk was written, so the script may bring it back online.
// Exit codes: 0 finished, 1 failed (details in the result file), 2 bad arguments.
//
// Why Node and not PowerShell: Windows PowerShell's .NET FileStream refuses \\.\PhysicalDrive
// paths, and the usual way around that (Add-Type with CreateFile) compiles into the user-writable
// %TEMP%. The copy loop and its journal are also the part that must be tested against simulated
// crashes, which the TypeScript engine (src/engine/partitions-ops/move.ts) is.

import { createHash } from 'node:crypto'
import { readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { openDevice } from '../../../engine/device'
import { openWritable, type WritableDevice } from '../../../engine/clone/writable'
import { DEFAULT_CHUNK, MoveError, resumeMove, startMove, type MoveProgress, type MoveSpec } from '../../../engine/partitions-ops/move'
import { journalSize, summarizeJournal } from '../../../engine/partitions-ops/move-journal'
import type { InterruptedMove, LayoutState } from '../../../engine/partitions-ops'
import { decodeText } from '../../elevated'
import { physicalDrivePath } from '../clone/winops'

export const MOVE_WORKER_FLAG = '--drivekit-move-worker'

/** The only job paths the mover accepts: a move-<guid>.json directly in a DriveKit run folder, no "." or ".." parts. */
export const MOVE_JOB_RE = /^(?!.*\\\.{1,2}\\)[A-Za-z]:\\(?:[^\\/:*?"<>|\x00-\x1f]+\\)*DriveKit\\run-[0-9a-f]{16}\\move-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/i

const GUID_RE = /^\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}$/

export interface MoveJob {
  mode: 'start' | 'resume'
  disk: { number: number; uniqueId: string; size: number; sectorSize: number }
  /** The confirmed move; null only when resuming a journal whose start record was never completed. */
  spec: MoveSpec | null
}

export interface MoveWorkerResult {
  ok: boolean
  touched: boolean
  moved: boolean
  error?: string
  warning?: string
}

const bad = (msg: string): never => {
  throw new MoveError(`The move job is invalid: ${msg}`, false)
}

function num(v: unknown, what: string): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) bad(`${what} must be a whole number.`)
  return v as number
}

/** Parses the job Invoke-DkMove wrote. Strict: anything unexpected refuses the job. */
export function parseMoveJob(text: string): MoveJob {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    bad('it is not JSON.')
  }
  const j = raw as Record<string, unknown>
  if (!j || typeof j !== 'object' || j.version !== 1) bad('unknown version.')
  if (j.mode !== 'start' && j.mode !== 'resume') bad('unknown mode.')
  const d = j.disk as Record<string, unknown>
  if (!d || typeof d !== 'object') bad('no disk.')
  const number = num(d.number, 'Disk number')
  if (number > 999) bad('disk number out of range.')
  if (typeof d.uniqueId !== 'string' || !/^[\x20-\x7e]{1,512}$/.test(d.uniqueId)) bad('no disk unique id.')
  const size = num(d.size, 'Disk size')
  const sectorSize = num(d.sectorSize, 'Sector size')
  const style = j.style
  if (style !== 'GPT' && style !== 'MBR') bad('unknown partition style.')
  const guid = d.guid === '' ? null : d.guid
  if (guid !== null && (typeof guid !== 'string' || !GUID_RE.test(guid))) bad('bad disk GUID.')
  const sig = d.signature === '' ? null : d.signature
  if (sig !== null && (typeof sig !== 'string' || !/^\d{1,10}$/.test(sig) || Number(sig) > 0xffffffff)) bad('bad disk signature.')
  const partGuid = j.partGuid === '' ? null : j.partGuid
  if (partGuid !== null && (typeof partGuid !== 'string' || !GUID_RE.test(partGuid))) bad('bad partition GUID.')
  const from = num(j.from, 'From')
  const to = num(j.to, 'To')
  const length = num(j.length, 'Length')
  const disk = { number, uniqueId: d.uniqueId as string, size, sectorSize }
  const none = from === 0 && to === 0 && length === 0
  if (none) {
    if (j.mode !== 'resume') bad('a new move needs offsets.')
    return { mode: 'resume', disk, spec: null }
  }
  const spec: MoveSpec = {
    style: style as 'GPT' | 'MBR',
    diskSize: size,
    sectorSize,
    diskGuid: style === 'GPT' ? (guid as string | null) : null,
    signature: style === 'MBR' && sig !== null ? Number(sig) : null,
    partGuid: style === 'GPT' ? (partGuid as string | null) : null,
    from,
    to,
    length
  }
  return { mode: j.mode as 'start' | 'resume', disk, spec }
}

/** Journal file name for a disk: one interrupted move per disk, found again by the disk's UniqueId. */
export function journalKey(uniqueId: string): string {
  return createHash('sha256').update(uniqueId, 'utf8').digest('hex').slice(0, 32)
}

export const JOURNAL_FILE_RE = /^disk-([0-9a-f]{32})\.journal$/

export function journalPath(dir: string, uniqueId: string): string {
  return join(dir, `disk-${journalKey(uniqueId)}.journal`)
}

export interface MoverDeps {
  openDisk(disk: number, size: number, sectorSize: number): Promise<WritableDevice>
}

export function windowsMoverDeps(): MoverDeps {
  // openWritable passes the \\.\PhysicalDriveN path through fsPath().
  return { openDisk: (n, size, sectorSize) => openWritable(physicalDrivePath(n), { size, sectorSize }) }
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e))

async function removeJournal(path: string): Promise<string | undefined> {
  try {
    await rm(path)
    return undefined
  } catch (e) {
    return `The move finished, but its journal ${path} could not be removed (${errText(e)}). Partition Manager will offer to finish the move; that only checks the table and removes the journal.`
  }
}

/**
 * Runs one job. Throws MoveError; `touched` false means the disk was not written. For a resume
 * every failure counts as touched: the disk already holds a half-moved partition.
 */
export async function runMoveJob(job: MoveJob, journalDir: string, deps: MoverDeps, opts: { chunkSize?: number; onProgress?(p: MoveProgress): void } = {}): Promise<{ moved: boolean; warning?: string }> {
  const path = journalPath(journalDir, job.disk.uniqueId)
  const resume = job.mode === 'resume'
  let disk: WritableDevice
  try {
    disk = await deps.openDisk(job.disk.number, job.disk.size, job.disk.sectorSize)
  } catch (e) {
    throw new MoveError(`Could not open disk ${job.disk.number} for writing: ${errText(e)}`, resume)
  }
  try {
    if (!resume) {
      const spec = job.spec!
      const chunkSize = opts.chunkSize ?? DEFAULT_CHUNK
      let journal: WritableDevice
      try {
        // 'wx+': an existing journal is an interrupted move waiting for its resume, never overwritten.
        journal = await openWritable(path, { create: { size: journalSize(chunkSize), overwrite: false } })
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST')
          throw new MoveError(`Disk ${job.disk.number} already has an interrupted partition move (${path}). Resume it before moving anything else on this disk.`, false)
        throw new MoveError(`Could not create the move journal ${path}: ${errText(e)}`, false)
      }
      try {
        await startMove(disk, journal, spec, { chunkSize, onProgress: opts.onProgress })
      } catch (e) {
        await journal.close()
        const err = e instanceof MoveError ? e : new MoveError(errText(e), true)
        if (!err.touched) {
          // Nothing was written to the disk: the journal must not make it look half-moved.
          try {
            await rm(path)
          } catch (r) {
            throw new MoveError(`${err.message} (and the unused journal ${path} could not be removed: ${errText(r)}; delete it as administrator)`, false)
          }
        }
        throw err
      }
      await journal.close()
      const warning = await removeJournal(path)
      return { moved: true, ...(warning ? { warning } : {}) }
    }

    let journal: WritableDevice
    try {
      journal = await openWritable(path)
    } catch (e) {
      throw new MoveError(`Could not open the move journal ${path}: ${errText(e)}`, true)
    }
    let moved: boolean
    try {
      moved = (await resumeMove(disk, journal, job.spec, { onProgress: opts.onProgress })).moved
    } catch (e) {
      throw new MoveError(errText(e), true)
    } finally {
      await journal.close()
    }
    const warning = await removeJournal(path)
    return { moved, ...(warning ? { warning } : {}) }
  } finally {
    await disk.close()
  }
}

/** Worker process entry: runs the job named on the command line, writes the result file, exits. */
export function runMoveWorker(argv: string[], exit: (code: number) => void, deps: MoverDeps = windowsMoverDeps()): void {
  const i = argv.indexOf(MOVE_WORKER_FLAG)
  const jobPath = i >= 0 ? (argv[i + 1] ?? '') : ''
  // Only the protected %ProgramData%\DriveKit run folders hold jobs (the elevated script wrote it there).
  const root = process.env.ProgramData ? `${join(process.env.ProgramData, 'DriveKit')}\\`.toLowerCase() : null
  if (!MOVE_JOB_RE.test(jobPath) || root === null || !jobPath.toLowerCase().startsWith(root)) {
    process.stderr.write('drivekit move worker: invalid job path\n')
    exit(2)
    return
  }
  void moveWorkerMain(jobPath, deps).then(exit)
}

/** The worker's work, separate from process handling so tests can run it on image files. */
export async function moveWorkerMain(jobPath: string, deps: MoverDeps, opts: { chunkSize?: number } = {}): Promise<number> {
  const base = jobPath.replace(/\.json$/i, '')
  const progressPath = `${base}.progress.json`
  // %ProgramData%\DriveKit\moves, next to the run-<id> folder (Invoke-DkMove created and checked it).
  const journalDir = join(dirname(dirname(jobPath)), 'moves')
  let result: MoveWorkerResult
  let progressError: string | null = null
  let lastWrite = 0
  let writing: Promise<void> = Promise.resolve()
  const onProgress = (p: MoveProgress) => {
    const now = Date.now()
    if (now - lastWrite < 1000 && p.stage === 'copy') return
    lastWrite = now
    writing = writing.then(() =>
      writeFile(progressPath, JSON.stringify(p)).catch((e: unknown) => {
        progressError ??= `Progress could not be reported: ${errText(e)}`
      })
    )
  }
  try {
    const job = parseMoveJob(decodeText(await readFile(jobPath)))
    const r = await runMoveJob(job, journalDir, deps, { ...opts, onProgress })
    await writing
    const warning = [r.warning, progressError].filter(Boolean).join(' ')
    result = { ok: true, touched: true, moved: r.moved, ...(warning ? { warning } : {}) }
  } catch (e) {
    await writing
    result = { ok: false, touched: e instanceof MoveError ? e.touched : true, moved: false, error: errText(e) }
  }
  try {
    await writeFile(`${base}.result.json`, JSON.stringify(result))
  } catch (e) {
    // The script then reports a missing result and leaves the disk offline.
    process.stderr.write(`drivekit move worker: could not write the result: ${errText(e)}\n`)
    return 1
  }
  return result.ok ? 0 : 1
}

// ------------------------------------------------------------------ for the app (not elevated)

/** %ProgramData%\DriveKit\moves: Users can read it, only Administrators write it. */
export function movesDir(): string {
  const pd = process.env.ProgramData
  if (!pd) throw new Error('The ProgramData environment variable is not set.')
  return join(pd, 'DriveKit', 'moves')
}

/** Reads every move journal (read-only), keyed by journal key. A journal that cannot be read is reported as such. */
export async function readInterruptedMoves(dir: string): Promise<Map<string, InterruptedMove>> {
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return new Map()
    throw new Error(`Could not read the partition move journals in ${dir}: ${errText(e)}`)
  }
  const out = new Map<string, InterruptedMove>()
  for (const name of names) {
    const m = JOURNAL_FILE_RE.exec(name)
    if (!m) continue
    let info: InterruptedMove
    try {
      const dev = await openDevice(join(dir, name))
      try {
        const s = await summarizeJournal(dev)
        info =
          s.kind === 'not-started'
            ? { kind: 'not-started' }
            : { kind: 'started', partGuid: s.spec.partGuid, from: s.spec.from, to: s.spec.to, length: s.spec.length, stage: s.stage, chunksDone: s.chunksDone, chunks: s.chunks, startedAt: s.startedAt }
      } finally {
        await dev.close()
      }
    } catch (e) {
      // Shown to the user as an unreadable journal: the disk stays locked until they deal with it.
      info = { kind: 'unreadable', error: errText(e) }
    }
    out.set(m[1]!, info)
  }
  return out
}

/** Marks disks that have an interrupted move; returns notes about journals of disks that are not connected. */
export function attachInterruptedMoves(state: LayoutState, moves: Map<string, InterruptedMove>): string[] {
  const left = new Map(moves)
  const notes: string[] = []
  for (const d of state.disks) {
    if (!d.uniqueId) continue
    const key = journalKey(d.uniqueId)
    const m = left.get(key)
    if (!m) continue
    d.interruptedMove = m
    left.delete(key)
    notes.push(`A partition move on disk ${d.number} was interrupted. Nothing else can change that disk until the move is resumed (Resume move on the disk).`)
  }
  if (left.size)
    notes.push(
      `${left.size === 1 ? 'An interrupted partition move belongs' : `${left.size} interrupted partition moves belong`} to a disk that is not connected. Connect that disk to this PC to resume it, and do not use it elsewhere in the meantime.`
    )
  return notes
}
