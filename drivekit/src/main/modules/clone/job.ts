// Runs one clone job: safety checks, preparing the target disk, the copy, and putting the disk
// back. Used inside the elevated writer worker (raw disk targets) and in the app itself for jobs
// that only write files.

import { openDevice, SliceDevice, type BlockDevice } from '../../../engine/device'
import { cloneDevice, type CloneProgress, type CloneResult } from '../../../engine/clone/clone'
import { finishImage, readSidecar, restoreFrom } from '../../../engine/clone/image'
import { OverlayDevice, type Overlay } from '../../../engine/clone/overlay'
import { assertPartitionAt } from '../../../engine/clone/partcheck'
import { openWritable, WritableSlice, type WritableDevice } from '../../../engine/clone/writable'
import { JobError, sameIdentity, validateJob, type CloneJob, type CloneTask } from './protocol'
import type { DiskInfo, JobDeps, Snapshot, TargetState } from './winops'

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

/**
 * Checks that need Windows: disk identity (unique ID, GUID/signature, serial, size, sector size),
 * system/boot disk, images stored on the disk being overwritten. Resolves with the target disk as
 * it is now (null for a file target).
 */
export async function checkJobDisks(job: CloneJob, deps: JobDeps): Promise<DiskInfo | null> {
  const { source, target } = job
  let ti: DiskInfo | null = null
  if (target.type === 'disk') {
    ti = await deps.diskInfo(target.disk)
    if (ti.isSystem || ti.isBoot) throw new JobError(`Disk ${target.disk} is the system or boot disk; DriveKit never writes to it`)
    if (ti.size !== target.size || ti.sectorSize !== target.sectorSize || !sameIdentity(ti.identity, target.id)) {
      throw new JobError(`Disk ${target.disk} is not the disk that was planned (its ID, size or sector size changed); plan the job again`)
    }
  }
  if (source.type === 'disk') {
    const si = await deps.diskInfo(source.disk)
    if (si.size !== source.size || si.sectorSize !== source.sectorSize || !sameIdentity(si.identity, source.id)) {
      throw new JobError(`Disk ${source.disk} is not the disk that was planned; plan the job again`)
    }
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
  return ti
}

/** The result of a job stopped before anything was copied. */
export function cancelledResult(job: CloneJob): JobResult {
  return {
    task: job.task,
    cancelled: true,
    mode: job.mode,
    scheme: '',
    sourceSize: 0,
    targetSize: 0,
    bytesCopied: 0,
    bytesSkipped: 0,
    verify: null,
    gpt: null,
    sha256: null,
    sidecarPath: null,
    imageCheck: null,
    targetOffline: false
  }
}

/** How a finished job counts: a copy that does not verify, or an image that fails its hash, is a failure. */
export function judgeResult(r: JobResult): { state: 'done' | 'cancelled' | 'failed'; error: string | null } {
  if (r.cancelled) return { state: 'cancelled', error: null }
  const bad = r.verify?.mismatches.length ?? 0
  if (bad) return { state: 'failed', error: `Verification failed: ${bad} chunk(s) on the target differ from what was written. Do not rely on this copy.` }
  if (r.imageCheck === 'mismatch') return { state: 'failed', error: 'The image did not match its recorded SHA-256: it changed or was damaged after it was made. Do not rely on the restored disk.' }
  return { state: 'done', error: null }
}

class Stopped extends Error {}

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

/**
 * Validates and runs one job. Throws on failure; a cancelled job resolves with cancelled: true.
 * `worker: true` when running in the elevated writer worker (disk targets only).
 */
export async function runJob(input: unknown, deps: JobDeps, ctl: JobControl, opts: { worker?: boolean } = {}): Promise<JobResult> {
  const job = validateJob(input, { worker: opts.worker })
  const before = await checkJobDisks(job, deps)
  // A cancel that arrived with (or right after) the job: stop before anything is opened or changed.
  if (ctl.signal.aborted) return cancelledResult(job)
  const { source, target } = job
  const stopIfCancelled = () => {
    if (ctl.signal.aborted) throw new Stopped()
  }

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
      stopIfCancelled()
      ctl.log(target.range ? `Taking disk ${target.disk} offline` : `Clearing disk ${target.disk} and taking it offline`)
      // Mark first: a half-done prepare (cleared but still online) must still be released. Until
      // prepare reports the disk's original state, use the state read just before.
      prepared = true
      let original: TargetState = { readOnly: before!.isReadOnly, offline: before!.isOffline }
      steps.push([
        `bringing disk ${target.disk} back`,
        () => deps.releaseTarget(target.disk, { online: !job.keepOffline && !original.offline, readOnly: original.readOnly, uniqueId: target.id.uniqueId })
      ])
      original = await deps.prepareTarget(target.disk, {
        clear: !target.range,
        expect: { identity: target.id, size: target.size, sectorSize: target.sectorSize, ...(target.range ? { range: target.range } : {}), ...(target.partGuid ? { partGuid: target.partGuid } : {}) }
      })
      tgt = await deps.openDiskWritable(target.disk, target.size, target.sectorSize)
      if (target.range) {
        const w = tgt
        // The disk is offline now: its table cannot change under us. Check it before writing.
        await assertPartitionAt(w, target.range, target.sectorSize, target.partGuid).catch(async (e: unknown) => {
          await w.close()
          throw e
        })
      }
    } else if ('create' in target && target.create) {
      tgt = await openWritable(target.path, { create: { size: src.size, overwrite: target.create.overwrite } })
    } else {
      tgt = await openWritable(target.path)
    }
    const whole = tgt
    steps.unshift(['closing the target', () => whole.close()])
    if (target.range) tgt = new WritableSlice(tgt, target.range.offset, target.range.length)

    stopIfCancelled()
    const opts = { verify: job.verify, fixGpt: job.fixGpt, signal: ctl.signal, onProgress: ctl.progress, sourceSectorSize: source.type === 'disk' ? source.sectorSize : undefined }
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
    if (e instanceof Stopped) result = cancelledResult(job)
    else failure = e
  }
  if (prepared) ctl.log(job.keepOffline ? `Leaving disk ${target.type === 'disk' ? target.disk : ''} offline` : 'Putting the target disk back as it was (online unless it was offline before)')
  await cleanup(steps, failure)
  return result!
}
