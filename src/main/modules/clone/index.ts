// Clone & Migrate: IPC handlers. Plans jobs, runs file-only jobs in the app, and hands every job
// that writes a raw disk to the elevated writer worker (worker.ts) over an authenticated pipe.
//
// Channels: clone:disks, clone:pick-image, clone:plan, clone:start, clone:cancel, clone:status
// Event:    clone-progress  (JobStatus, on every progress step and when the job ends)

import { app, dialog } from 'electron'
import { existsSync } from 'node:fs'
import type { Socket } from 'node:net'
import { openDevice } from '../../../engine/device'
import { readSidecar } from '../../../engine/clone/image'
import { planClone } from '../../../engine/clone/plan'
import type { CloneProgress } from '../../../engine/clone/clone'
import { encodeFrame, FrameDecoder } from '../../../shared/frames'
import { launchHelper } from '../../launcher'
import { listDisks, type WinDisk } from '../../windisks'
import type { ModuleContext } from '../types'
import { runJob, type JobResult } from './job'
import { launchCloneWorker } from './launcher'
import { buildPlan, confirmJob, SpeedMeter, type ImageFacts, type PlanRequest, type PlanView, type SourcePick, type TargetPick } from './planner'
import { filePath, JobError, needsWriter, TASKS, type CloneJob, type CloneTask } from './protocol'
import { openRemoteDisk } from './remote'
import { physicalDrivePath, windowsDeps, type JobDeps } from './winops'

export interface JobStatus {
  jobId: number
  task: CloneTask
  state: 'starting' | 'running' | 'done' | 'failed' | 'cancelled'
  phase: string
  done: number
  total: number
  bytesPerSec: number
  etaSec: number | null
  log: string[]
  result: JobResult | null
  error: string | null
  startedAt: number
  usesWriter: boolean
  resizeCommand: string | null
}

function obj(v: unknown, name: string): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new JobError(`${name} must be an object`)
  return v as Record<string, unknown>
}

function int(v: unknown, name: string): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0 || v > 999) throw new JobError(`${name} must be a small non-negative integer`)
  return v
}

/** Shape check for what the UI sends; buildPlan checks the meaning. */
export function parsePlanRequest(v: unknown): PlanRequest {
  const r = obj(v, 'request')
  if (typeof r.task !== 'string' || !TASKS.includes(r.task as CloneTask)) throw new JobError('Unknown task')
  if (r.mode !== 'sector' && r.mode !== 'used') throw new JobError('Unknown copy mode')
  if (typeof r.verify !== 'boolean') throw new JobError('verify must be true or false')
  const s = obj(r.source, 'source')
  const t = obj(r.target, 'target')
  let source: SourcePick
  if (s.kind === 'disk') source = { kind: 'disk', disk: int(s.disk, 'source.disk') }
  else if (s.kind === 'partition') source = { kind: 'partition', disk: int(s.disk, 'source.disk'), partition: int(s.partition, 'source.partition') }
  else if (s.kind === 'image') source = { kind: 'image', path: filePath(s.path, 'source.path') }
  else throw new JobError('Unknown source kind')
  let target: TargetPick
  if (t.kind === 'disk') target = { kind: 'disk', disk: int(t.disk, 'target.disk') }
  else if (t.kind === 'partition') target = { kind: 'partition', disk: int(t.disk, 'target.disk'), partition: int(t.partition, 'target.partition') }
  else if (t.kind === 'file') {
    if (typeof t.overwrite !== 'boolean') throw new JobError('target.overwrite must be true or false')
    target = { kind: 'file', path: filePath(t.path, 'target.path'), overwrite: t.overwrite }
  } else throw new JobError('Unknown target kind')
  return { task: r.task as CloneTask, source, target, mode: r.mode, verify: r.verify }
}

async function imageFacts(path: string, mode: PlanRequest['mode'], targetSize: number | null): Promise<ImageFacts> {
  const dev = await openDevice(path)
  try {
    // Plan against the real target size so a GPT backup is planned for relocation when sizes differ.
    const plan = await planClone(dev, mode, targetSize ?? dev.size)
    const sc = await readSidecar(path)
    return { path, size: dev.size, plan, sidecar: sc && { description: sc.source.description, sha256: sc.sha256 } }
  } finally {
    await dev.close()
  }
}

function targetSizeOf(req: PlanRequest, disks: WinDisk[]): number | null {
  const t = req.target
  if (t.kind === 'file') return null
  const d = disks.find((x) => x.number === t.disk)
  if (!d) return null
  if (t.kind === 'partition') return d.partitions.find((p) => p.number === t.partition)?.size ?? null
  return d.size
}

export async function makePlan(raw: unknown): Promise<PlanView> {
  const req = parsePlanRequest(raw)
  const disks = await listDisks()
  let image: ImageFacts | null = null
  if (req.source.kind === 'image') {
    image = await imageFacts(req.source.path, req.task === 'restore-image' ? 'sector' : req.mode, targetSizeOf(req, disks))
  }
  const letter = (process.env.SystemDrive ?? 'C:').slice(0, 1)
  return buildPlan(req, disks, image, /^[A-Za-z]$/.test(letter) ? letter : 'C')
}

const launchSpec = () => ({ exe: process.execPath, baseArgs: app.isPackaged ? [] : [app.getAppPath()] })

/** Operations for jobs the app runs itself: they read disks through the read-only helper and write only files. */
function appDeps(elevated: boolean): JobDeps {
  const win = windowsDeps()
  const writerOnly = async (): Promise<never> => {
    throw new Error('This step runs only in the clone writer worker')
  }
  return {
    async diskInfo(n) {
      const d = (await listDisks()).find((x) => x.number === n)
      if (!d) throw new JobError(`Disk ${n} is not connected`)
      return { number: d.number, name: d.name, size: d.size, sectorSize: d.sectorSize, isSystem: d.isSystem, isBoot: d.isBoot, isOffline: false, partitionStyle: d.partitionStyle }
    },
    diskOfPath: (p) => win.diskOfPath(p),
    prepareTarget: writerOnly,
    releaseTarget: writerOnly,
    openDiskWritable: writerOnly,
    createSnapshot: writerOnly,
    deleteSnapshot: writerOnly,
    openSnapshot: writerOnly,
    async openDisk(n, size, sectorSize) {
      const path = physicalDrivePath(n)
      if (elevated) return openDevice(path, { size, sectorSize })
      const client = await launchHelper({ ...launchSpec(), elevated: true })
      try {
        return await openRemoteDisk(client, path, size, sectorSize, true)
      } catch (e) {
        client.close()
        throw e
      }
    }
  }
}

export function register(ctx: ModuleContext): void {
  let current: JobStatus | null = null
  let cancelCurrent: (() => void) | null = null
  let nextId = 1
  const speed = new SpeedMeter()
  let lastSent = 0

  const push = (force: boolean) => {
    if (!current) return
    const now = Date.now()
    if (!force && now - lastSent < 150) return
    lastSent = now
    ctx.send('clone-progress', current)
  }

  const onProgress = (s: JobStatus, p: { phase: string; done: number; total: number }) => {
    if (s.phase !== p.phase) speed.reset()
    s.state = 'running'
    s.phase = p.phase
    s.done = p.done
    s.total = p.total
    const m = speed.sample(p.done, p.total)
    s.bytesPerSec = m.bytesPerSec
    s.etaSec = m.etaSec
    push(p.done >= p.total)
  }

  const log = (s: JobStatus, msg: string) => {
    s.log.push(msg)
    if (s.log.length > 200) s.log.shift()
    push(true)
  }

  const runInWorker = async (job: CloneJob, s: JobStatus): Promise<JobResult> => {
    let sock: Socket | null = null
    let cancelled = false
    cancelCurrent = () => {
      cancelled = true
      if (sock && !sock.destroyed) sock.write(encodeFrame({ cancel: true }))
    }
    log(s, ctx.elevated ? 'Starting the clone worker' : 'Starting the clone worker (Windows asks for administrator permission)')
    sock = await launchCloneWorker({ ...launchSpec(), prompt: !ctx.elevated })
    const conn = sock
    return new Promise<JobResult>((resolve, reject) => {
      const dec = new FrameDecoder()
      let finished = false
      let sockError: Error | null = null
      conn.on('data', (chunk: Buffer) => {
        let frames
        try {
          frames = dec.push(chunk)
        } catch (e) {
          sockError = e as Error
          conn.destroy()
          return
        }
        for (const { msg } of frames) {
          if (msg.event === 'progress') onProgress(s, msg as unknown as CloneProgress)
          else if (msg.event === 'log') log(s, String(msg.message))
          else if (msg.event === 'done') {
            finished = true
            if (msg.ok === true) resolve(msg.result as JobResult)
            else reject(new Error(String(msg.error)))
          }
        }
      })
      conn.on('error', (e) => (sockError = e))
      conn.on('close', () => {
        if (finished) return
        const why = sockError ? `: ${sockError.message}` : ''
        reject(new Error(`The clone worker stopped before finishing${why}. The target disk may be offline or partly written; check it in Disk Management.`))
      })
      conn.write(encodeFrame({ job }))
      // A cancel pressed while the worker was starting goes out right after the job.
      if (cancelled) conn.write(encodeFrame({ cancel: true }))
    })
  }

  const runInApp = (job: CloneJob, s: JobStatus): Promise<JobResult> => {
    const ctrl = new AbortController()
    cancelCurrent = () => ctrl.abort()
    return runJob(job, appDeps(ctx.elevated), { signal: ctrl.signal, progress: (p) => onProgress(s, p), log: (m) => log(s, m) })
  }

  ctx.handle('clone:disks', () => listDisks())

  ctx.handle('clone:pick-image', async (purpose: unknown, suggested: unknown) => {
    const win = ctx.window()
    const filters = [
      { name: 'Disk images', extensions: ['img', 'raw', 'dd', 'bin'] },
      { name: 'All files', extensions: ['*'] }
    ]
    if (purpose === 'open') {
      const r = win
        ? await dialog.showOpenDialog(win, { title: 'Choose a disk image', properties: ['openFile'], filters })
        : await dialog.showOpenDialog({ title: 'Choose a disk image', properties: ['openFile'], filters })
      return r.canceled || !r.filePaths[0] ? null : r.filePaths[0]
    }
    if (purpose === 'save') {
      const name = typeof suggested === 'string' && /^[\w .()-]{1,80}$/.test(suggested) ? suggested : 'disk.img'
      const opts = { title: 'Save the disk image as', defaultPath: name, filters }
      const r = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts)
      if (r.canceled || !r.filePath) return null
      // The save dialog already asked before replacing a file; the plan shows it in red as well.
      return { path: r.filePath, overwrite: existsSync(r.filePath) }
    }
    throw new JobError('purpose must be "open" or "save"')
  })

  ctx.handle('clone:plan', (req: unknown) => makePlan(req))

  ctx.handle('clone:start', async (req: unknown, typed: unknown) => {
    if (current && (current.state === 'starting' || current.state === 'running')) throw new JobError('A clone job is already running')
    // Plan again right before starting so the confirmation always matches the disks as they are now.
    const plan = await makePlan(req)
    const job = confirmJob(plan, typed)
    const s: JobStatus = {
      jobId: nextId++,
      task: job.task,
      state: 'starting',
      phase: 'starting',
      done: 0,
      total: 0,
      bytesPerSec: 0,
      etaSec: null,
      log: [],
      result: null,
      error: null,
      startedAt: Date.now(),
      usesWriter: needsWriter(job),
      resizeCommand: plan.resizeCommand
    }
    current = s
    speed.reset()
    push(true)
    const run = s.usesWriter ? runInWorker(job, s) : runInApp(job, s)
    run.then(
      (result) => {
        s.result = result
        s.state = result.cancelled ? 'cancelled' : 'done'
      },
      (e: unknown) => {
        s.error = (e as Error).message
        s.state = 'failed'
      }
    ).finally(() => {
      cancelCurrent = null
      push(true)
    })
    return { jobId: s.jobId }
  })

  ctx.handle('clone:cancel', (jobId: unknown) => {
    if (!current || current.jobId !== jobId) throw new JobError('No such clone job')
    if (!cancelCurrent) throw new JobError('The job has already finished')
    log(current, 'Cancelling…')
    cancelCurrent()
    return null
  })

  ctx.handle('clone:status', () => current)
}
