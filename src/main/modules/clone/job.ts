// Runs one clone job: safety checks, preparing the target disk, the copy, and putting the disk
// back. Used inside the elevated writer worker (raw disk targets) and in the app itself for jobs
// that only write files.

import { openDevice, SliceDevice, type BlockDevice } from '../../../engine/device'
import { cloneDevice, type CloneProgress, type CloneResult } from '../../../engine/clone/clone'
import { finishImage, readSidecar, restoreFrom } from '../../../engine/clone/image'
import { OverlayDevice, type Overlay } from '../../../engine/clone/overlay'
import { openWritable, WritableSlice, type WritableDevice } from '../../../engine/clone/writable'
import { JobError, validateJob, type CloneJob, type CloneTask } from './protocol'
import type { JobDeps, Snapshot } from './winops'

export interface JobControl {
  signal: AbortSignal
  progress(p: CloneProgress): void
  log(message: string): void
}

export interface JobResult {
  task: CloneTask
  cancelled: boolean
  mode: CloneResult['mode']
  scheme: string
  sourceSize: number
  targetSize: number
  bytesCopied: number
  bytesSkipped: number
  verify: { chunks: number; bytes: number; mismatches: { offset: number; length: number }[] } | null
  gpt: { newBackupLba: number; newLastUsableLba: number; problems: string[] } | null
  sha256: string | null
  sidecarPath: string | null
  imageCheck: 'ok' | 'mismatch' | 'no-sidecar' | null
  /** True when the target disk was left offline on purpose (migration) or because it was not released. */
  targetOffline: boolean
}

/** Runs every cleanup step; reports the first failure without hiding any other. */
async function cleanup(steps: [string, () => Promise<void>][], primary: unknown): Promise<void> {
  const errors: string[] = []
  for (const [what, fn] of steps) {
    try {
      await fn()
    } catch (e) {
      errors.push(`${what}: ${(e as Error).message}`)
    }
  }
  if (primary !== undefined) {
    if (!errors.length) throw primary
    throw new Error(`${(primary as Error).message} (and while cleaning up: ${errors.join('; ')})`)
  }
  if (errors.length) throw new Error(`Cleaning up failed: ${errors.join('; ')}`)
}

/** Checks that need Windows: disk identity, system/boot disk, images stored on the disk being overwritten. */
export async function checkJobDisks(job: CloneJob, deps: JobDeps): Promise<void> {
  const { source, target } = job
  if (target.type === 'disk') {
    const ti = await deps.diskInfo(target.disk)
    if (ti.isSystem || ti.isBoot) throw new JobError(`Disk ${target.disk} is the system or boot disk; DriveKit never writes to it`)
    if (ti.size !== target.size || ti.sectorSize !== target.sectorSize) {
      throw new JobError(`Disk ${target.disk} is not the disk that was planned (size or sector size changed); plan the job again`)
    }
  }
  if (source.type === 'disk') {
    const si = await deps.diskInfo(source.disk)
    if (si.size !== source.size || si.sectorSize !== source.sectorSize) throw new JobError(`Disk ${source.disk} is not the disk that was planned; plan the job again`)
  }
  if (source.type === 'disk' && target.type === 'disk' && !source.range && !target.range && source.sectorSize !== target.sectorSize) {
    // Partition tables count in sectors; a copy between 512- and 4096-byte-sector disks would not boot or mount.
    throw new JobError(`Disk ${source.disk} uses ${source.sectorSize}-byte sectors and disk ${target.disk} uses ${target.sectorSize}; a whole-disk clone needs equal sector sizes`)
  }
  if (source.type === 'file' && target.type === 'disk' && (await deps.diskOfPath(source.path)) === target.disk) {
    throw new JobError(`The image ${source.path} is stored on disk ${target.disk}, the disk that would be overwritten`)
  }
  if (target.type === 'file' && source.type === 'disk' && (await deps.diskOfPath(target.path)) === source.disk) {
    throw new JobError(`Save the image on a different disk than disk ${source.disk}, the one being copied`)
  }
}

async function openSnapshots(job: CloneJob, base: BlockDevice, deps: JobDeps, ctl: JobControl, taken: Snapshot[]): Promise<BlockDevice> {
  const ss = job.source.type === 'disk' ? job.source.sectorSize : 512
  const overlays: Overlay[] = []
  try {
    for (const v of job.snapshot ?? []) {
      ctl.log(`Creating a shadow copy of ${v.letter}: so files stay consistent while they are copied`)
      const snap = await deps.createSnapshot(v.letter)
      taken.push(snap)
      const dev = await deps.openSnapshot(snap, v.size, ss)
      overlays.push({ offset: v.offset, dev })
      // A BitLocker volume reads decrypted through the snapshot but encrypted on the disk: mixing them would corrupt it.
      const raw = await base.read(v.offset, 512)
      const shadow = await dev.read(0, 512)
      if (!raw.subarray(3, 11).equals(shadow.subarray(3, 11))) {
        throw new JobError(`Volume ${v.letter}: looks encrypted (BitLocker?); suspend BitLocker or copy without a snapshot`)
      }
    }
  } catch (e) {
    for (const o of overlays) await o.dev.close()
    throw e
  }
  return new OverlayDevice(base, overlays)
}

/** Validates and runs one job. Throws on failure; a cancelled job resolves with cancelled: true. */
export async function runJob(input: unknown, deps: JobDeps, ctl: JobControl): Promise<JobResult> {
  const job = validateJob(input)
  await checkJobDisks(job, deps)
  const { source, target } = job

  const steps: [string, () => Promise<void>][] = []
  const snapshots: Snapshot[] = []
  let prepared = false
  let failure: unknown
  let result: JobResult | undefined
  try {
    const base = source.type === 'disk' ? await deps.openDisk(source.disk, source.size, source.sectorSize) : await openDevice(source.path)
    steps.unshift(['closing the source', () => base.close()])
    let src: BlockDevice = base
    if (job.snapshot?.length) {
      steps.unshift(['deleting shadow copies', async () => { for (const s of snapshots) await deps.deleteSnapshot(s.id) }])
      const ov = await openSnapshots(job, base, deps, ctl, snapshots)
      steps.unshift(['closing shadow copies', () => ov.close()])
      src = ov
    }
    if (source.range) src = new SliceDevice(src, source.range.offset, source.range.length)

    let tgt: WritableDevice
    if (target.type === 'disk') {
      ctl.log(target.range ? `Taking disk ${target.disk} offline` : `Clearing disk ${target.disk} and taking it offline`)
      // Mark first: a half-done prepare (cleared but still online) must still be released.
      prepared = true
      steps.push([`bringing disk ${target.disk} back`, () => deps.releaseTarget(target.disk, { online: !job.keepOffline })])
      await deps.prepareTarget(target.disk, { clear: !target.range })
      tgt = await deps.openDiskWritable(target.disk, target.size, target.sectorSize)
    } else if ('create' in target && target.create) {
      tgt = await openWritable(target.path, { create: { size: src.size, overwrite: target.create.overwrite } })
    } else {
      tgt = await openWritable(target.path)
    }
    const whole = tgt
    steps.unshift(['closing the target', () => whole.close()])
    if (target.range) tgt = new WritableSlice(tgt, target.range.offset, target.range.length)

    const opts = { verify: job.verify, fixGpt: job.fixGpt, signal: ctl.signal, onProgress: ctl.progress }
    let res: CloneResult
    let imageCheck: JobResult['imageCheck'] = null
    const sidecar = source.type === 'file' && !source.range && job.mode === 'sector' ? await readSidecar(source.path) : null
    if (sidecar) {
      const r = await restoreFrom(src, sidecar, tgt, opts)
      res = r
      imageCheck = r.imageCheck
    } else {
      res = await cloneDevice(src, tgt, { ...opts, mode: job.mode, hashWhole: job.sidecar !== undefined })
    }
    const sidecarPath = target.type === 'file' && job.sidecar ? await finishImage(target.path, res, job.sidecar) : null
    if (imageCheck === 'mismatch') ctl.log('The image does not match its recorded SHA-256: it was changed or damaged after it was created')
    result = {
      task: job.task,
      cancelled: res.cancelled,
      mode: res.mode,
      scheme: res.scheme,
      sourceSize: res.sourceSize,
      targetSize: res.targetSize,
      bytesCopied: res.bytesCopied,
      bytesSkipped: res.bytesSkipped,
      verify: res.verify && { chunks: res.verify.chunks, bytes: res.verify.bytes, mismatches: res.verify.mismatches.slice(0, 1000) },
      gpt: res.gpt && { newBackupLba: res.gpt.relocation.newBackupLba, newLastUsableLba: res.gpt.relocation.newLastUsableLba, problems: res.gpt.check.problems },
      sha256: res.sha256,
      sidecarPath,
      imageCheck,
      targetOffline: target.type === 'disk' && job.keepOffline === true
    }
  } catch (e) {
    failure = e
  }
  if (prepared) ctl.log(job.keepOffline ? `Leaving disk ${target.type === 'disk' ? target.disk : ''} offline` : 'Bringing the target disk back online')
  await cleanup(steps, failure)
  return result!
}
