// Turns what the user picked into a CloneJob plus a plain-language plan: what is copied, what is
// erased (exactly), and what blocks the job. Pure: the disk list and image facts are passed in.

import { alignmentReport, type AlignInput, type AlignReport } from '../../../engine/clone/align'
import type { ClonePlan, CloneMode } from '../../../engine/clone/plan'
import { resizePartitionCommand } from '../../../engine/clone/resize'
import type { WinDisk, WinPartition } from '../../windisks'
import { filePath, JobError, TASKS, type CloneJob, type CloneTask, type DiskEndpoint, type Endpoint, type TargetEndpoint } from './protocol'

export type SourcePick = { kind: 'disk'; disk: number } | { kind: 'partition'; disk: number; partition: number } | { kind: 'image'; path: string }
export type TargetPick = { kind: 'disk'; disk: number } | { kind: 'partition'; disk: number; partition: number } | { kind: 'file'; path: string; overwrite: boolean }

export interface PlanRequest {
  task: CloneTask
  source: SourcePick
  target: TargetPick
  mode: CloneMode
  verify: boolean
}

/** Facts about an image source, read in the app (images need no admin rights). */
export interface ImageFacts {
  path: string
  size: number
  plan: ClonePlan
  sidecar: { description: string; sha256: string } | null
}

export interface PlanView {
  job: CloneJob
  /** Raw disks are read or written, so Windows will ask for administrator permission. */
  needsAdmin: boolean
  /** Runs in the elevated writer worker (writes a raw disk). */
  usesWriter: boolean
  /** The user must type this exactly to start (the target disk number), or null. */
  confirmText: string | null
  sourceTitle: string
  targetTitle: string
  /** What will be destroyed. Shown in red. Null when nothing existing is overwritten. */
  erase: { title: string; items: string[] } | null
  copy: string[]
  sourceSize: number
  targetSize: number
  requiredSize: number
  /** True when requiredSize is an estimate from Windows' partition list (the table is read when the job runs). */
  estimate: boolean
  warnings: string[]
  blockers: string[]
  alignment: AlignReport | null
  resizeCommand: string | null
}

const GiB = 1024 ** 3

function size(n: number): string {
  if (n >= 1024 ** 4) return `${(n / 1024 ** 4).toFixed(2)} TB`
  if (n >= GiB) return `${(n / GiB).toFixed(1)} GB`
  return `${(n / 1024 ** 2).toFixed(1)} MB`
}

function partName(p: WinPartition): string {
  const bits = [`Partition ${p.number}`]
  if (p.letter) bits.push(`${p.letter}:`)
  if (p.label) bits.push(`"${p.label}"`)
  bits.push(p.fileSystem ?? p.type ?? 'unknown')
  bits.push(size(p.size))
  return bits.join(' · ')
}

function diskTitle(d: WinDisk): string {
  return `Disk ${d.number}: ${d.name} (${size(d.size)}, ${d.partitionStyle})`
}

function findDisk(disks: WinDisk[], n: number): WinDisk {
  const d = disks.find((x) => x.number === n)
  if (!d) throw new JobError(`Disk ${n} is not connected`)
  return d
}

function findPart(d: WinDisk, n: number): WinPartition {
  const p = d.partitions.find((x) => x.number === n)
  if (!p) throw new JobError(`Disk ${d.number} has no partition ${n}`)
  return p
}

function diskEp(d: WinDisk, range?: { offset: number; length: number }): DiskEndpoint {
  return { type: 'disk', disk: d.number, size: d.size, sectorSize: d.sectorSize, ...(range ? { range } : {}) }
}

/** Space a used-space copy of a Windows disk needs, from Windows' partition list. */
function estimateUsed(d: WinDisk): number {
  if (!d.partitions.length || d.partitionStyle === 'RAW') return d.size
  const end = d.partitions.reduce((m, p) => Math.max(m, p.offset + p.size), 0)
  // GPT keeps a backup entry array and header after the last partition.
  return d.partitionStyle === 'GPT' ? Math.min(d.size, end + 16384 + 2 * d.sectorSize) : end
}

function lastPartition(d: WinDisk): WinPartition | null {
  return d.partitions.reduce<WinPartition | null>((m, p) => (!m || p.offset > m.offset ? p : m), null)
}

function erasedDisk(d: WinDisk): { title: string; items: string[] } {
  return {
    title: `Everything on Disk ${d.number} (${d.name}, ${size(d.size)}) will be erased`,
    items: d.partitions.length ? d.partitions.map(partName) : ['The disk has no partitions, but any data on it is overwritten']
  }
}

/** Builds the job and the plan. Throws JobError for picks that make no sense (unknown disk, wrong kind). */
export function buildPlan(req: PlanRequest, disks: WinDisk[], image: ImageFacts | null, systemLetter = 'C'): PlanView {
  if (!TASKS.includes(req.task)) throw new JobError('Unknown task')
  if (req.mode !== 'sector' && req.mode !== 'used') throw new JobError('Unknown copy mode')
  const warnings: string[] = []
  const blockers: string[] = []
  const copy: string[] = []
  let source: Endpoint
  let sourceTitle: string
  let sourceSize: number
  let requiredSize: number
  let estimate = false
  let alignInputs: AlignInput[] = []
  let lastSourcePart: number | null = null
  let sourceDisk: WinDisk | null = null
  let mode = req.mode

  // ---------------------------------------------------------------- source
  if (req.task === 'migrate-os') {
    if (req.source.kind !== 'disk') throw new JobError('Migration copies a whole disk')
    sourceDisk = findDisk(disks, req.source.disk)
    if (!sourceDisk.isSystem && !sourceDisk.isBoot) warnings.push(`Disk ${sourceDisk.number} is not the Windows disk; this is a plain used-space clone`)
    mode = 'used'
  }
  if (req.source.kind === 'image') {
    if (!image) throw new JobError('The image has not been read')
    const p = filePath(req.source.path, 'Image path')
    source = { type: 'file', path: p }
    sourceTitle = `Image ${p} (${size(image.size)})`
    sourceSize = image.size
    // Restoring an image writes it back sector by sector.
    if (req.task === 'restore-image') mode = 'sector'
    requiredSize = mode === 'sector' ? image.size : image.plan.requiredSize
    alignInputs = image.plan.layout.partitions.map((x) => ({ index: x.index, offset: x.offset, size: x.size }))
    const last = image.plan.layout.partitions.reduce<{ index: number; offset: number } | null>((m, x) => (!m || x.offset > m.offset ? x : m), null)
    lastSourcePart = last?.index ?? null
    if (image.sidecar) copy.push(`Image description: ${image.sidecar.description || 'none'} (SHA-256 is checked while restoring)`)
    else warnings.push('This image has no .json description, so its integrity cannot be checked against a recorded hash')
  } else if (req.source.kind === 'partition') {
    const d = findDisk(disks, req.source.disk)
    const p = findPart(d, req.source.partition)
    sourceDisk = d
    source = diskEp(d, { offset: p.offset, length: p.size })
    sourceTitle = `${diskTitle(d)} → ${partName(p)}`
    sourceSize = p.size
    requiredSize = p.size
    // A partition has no table of its own: it is copied whole.
    mode = 'sector'
    alignInputs = [{ index: p.number, offset: p.offset, size: p.size }]
  } else {
    const d = sourceDisk ?? findDisk(disks, req.source.disk)
    sourceDisk = d
    source = diskEp(d)
    sourceTitle = diskTitle(d)
    sourceSize = d.size
    requiredSize = mode === 'sector' ? d.size : estimateUsed(d)
    estimate = mode === 'used'
    alignInputs = d.partitions.map((p) => ({ index: p.number, offset: p.offset, size: p.size, label: p.letter ? `${p.letter}:` : undefined }))
    lastSourcePart = lastPartition(d)?.number ?? null
  }

  // ---------------------------------------------------------------- target
  let target: TargetEndpoint
  let targetTitle: string
  let targetSize: number
  let erase: PlanView['erase'] = null
  let targetDisk: WinDisk | null = null
  if (req.target.kind === 'file') {
    if (req.task !== 'create-image') throw new JobError('Only "Create image" writes to a file')
    const p = filePath(req.target.path, 'Image path')
    target = { type: 'file', path: p, create: { overwrite: req.target.overwrite } }
    targetTitle = `New image file ${p}`
    targetSize = sourceSize
    if (req.target.overwrite) erase = { title: `The existing file ${p} will be replaced`, items: [] }
  } else {
    if (req.task === 'create-image') throw new JobError('"Create image" writes to an image file')
    const d = findDisk(disks, req.target.disk)
    targetDisk = d
    if (req.target.kind === 'partition') {
      if (req.task !== 'clone-partition') throw new JobError('Only "Clone partition" writes into a partition')
      const p = findPart(d, req.target.partition)
      target = diskEp(d, { offset: p.offset, length: p.size })
      targetTitle = `${diskTitle(d)} → ${partName(p)}`
      targetSize = p.size
      erase = { title: `Everything in this partition on Disk ${d.number} will be erased`, items: [partName(p)] }
    } else {
      if (req.task === 'clone-partition') throw new JobError('"Clone partition" needs a target partition')
      target = diskEp(d)
      targetTitle = diskTitle(d)
      targetSize = d.size
      erase = erasedDisk(d)
    }
    if (d.isSystem || d.isBoot) blockers.push(`Disk ${d.number} is the disk Windows is running from. DriveKit never writes to it.`)
  }

  // ---------------------------------------------------------------- rules
  if (sourceDisk && targetDisk && sourceDisk.number === targetDisk.number) blockers.push('The source and the target are the same disk.')
  if (targetSize < requiredSize) {
    blockers.push(`The target is too small: it has ${size(targetSize)}, the copy needs ${size(requiredSize)}${estimate ? ' (estimated)' : ''}.`)
  }
  if (sourceDisk && targetDisk && req.source.kind === 'disk' && sourceDisk.sectorSize !== targetDisk.sectorSize) {
    blockers.push(`The disks use different sector sizes (${sourceDisk.sectorSize} and ${targetDisk.sectorSize} bytes); a whole-disk clone would not work.`)
  }
  if (sourceDisk && (sourceDisk.isSystem || sourceDisk.isBoot) && req.task !== 'migrate-os') {
    warnings.push('The source is the running Windows disk. Files change while it is copied; use "Migrate OS to SSD", which reads Windows volumes from a snapshot.')
  }
  if (targetDisk && req.target.kind === 'disk' && req.task === 'clone-disk') {
    warnings.push('The copy has the same disk ID as the original. When both are connected, Windows may give the copy a new ID as it comes online, which can stop the copy from booting. To boot from the copy, disconnect the original first.')
  }
  if (targetDisk && req.target.kind === 'disk' && targetSize < sourceSize && mode === 'sector') {
    // Already a blocker via requiredSize; keep a hint on how to fix it.
    warnings.push('Use "used space" mode to copy to a smaller disk when the partitions fit.')
  }

  const job: CloneJob = { task: req.task, source, target, mode, verify: req.verify, fixGpt: true }
  if (target.type === 'file') {
    job.sidecar = { description: sourceTitle, kind: req.source.kind === 'partition' ? 'partition' : req.source.kind === 'image' ? 'image' : 'disk' }
  }

  let snapshotVolumes: string[] = []
  if (req.task === 'migrate-os' && sourceDisk) {
    job.keepOffline = true
    job.snapshot = sourceDisk.partitions
      .filter((p) => p.letter && p.fileSystem && /^(NTFS|ReFS)$/i.test(p.fileSystem))
      .map((p) => ({ letter: p.letter!, offset: p.offset, size: p.size }))
    snapshotVolumes = job.snapshot.map((v) => `${v.letter}:`)
    warnings.push('After the copy the new disk stays offline. Shut down, swap the disks (or choose the new one as the boot disk in the firmware), then start Windows from it.')
    warnings.push('BitLocker: suspend it before migrating, or the copy fails on purpose.')
  }

  // ---------------------------------------------------------------- summary
  copy.unshift(
    mode === 'sector' ? `Every byte is copied (${size(sourceSize)}).` : `Only partition tables, boot areas and partitions are copied (about ${size(requiredSize)}); free gaps are skipped.`
  )
  if (snapshotVolumes.length) copy.push(`Windows volumes ${snapshotVolumes.join(', ')} are read from a Volume Shadow Copy snapshot so they stay consistent.`)
  if (req.verify) copy.push('Afterwards every chunk is read back from the target and compared (SHA-256).')
  if (target.type === 'disk' && !target.range) copy.push(`Disk ${target.disk} is cleared and taken offline first, then ${job.keepOffline ? 'left offline' : 'brought back online'}.`)
  if (target.type === 'disk' && target.range) copy.push(`Disk ${target.disk} is taken offline during the copy and brought back online afterwards.`)
  if (target.type === 'file') copy.push('A .json description with the image SHA-256 is saved next to the image.')

  let resizeCommand: string | null = null
  if (target.type === 'disk' && !target.range && targetSize > sourceSize) {
    copy.push('The backup GPT is moved to the end of the bigger disk (MBR disks need nothing moved).')
    if (req.task === 'migrate-os') resizeCommand = resizePartitionCommand({ driveLetter: systemLetter })
    else if (lastSourcePart !== null) resizeCommand = resizePartitionCommand({ diskNumber: target.disk, partitionNumber: lastSourcePart })
  }

  const alignment = alignInputs.length ? alignmentReport(alignInputs) : null
  if (alignment && !alignment.allAligned) {
    warnings.push(`${alignment.misaligned.length} partition(s) do not start on a 1 MiB boundary. They are copied as they are; on an SSD that costs speed. Fix alignment with the Partition Manager after cloning.`)
  }

  return {
    job,
    needsAdmin: source.type === 'disk' || target.type === 'disk',
    usesWriter: target.type === 'disk',
    confirmText: target.type === 'disk' ? String(target.disk) : null,
    sourceTitle,
    targetTitle,
    erase,
    copy,
    sourceSize,
    targetSize,
    requiredSize,
    estimate,
    warnings,
    blockers,
    alignment,
    resizeCommand
  }
}

/** Adds the typed confirmation to a planned job. Throws unless the plan has no blockers and the text matches. */
export function confirmJob(plan: PlanView, typed: unknown): CloneJob {
  if (plan.blockers.length) throw new JobError(plan.blockers[0]!)
  if (plan.confirmText === null) return plan.job
  if (typeof typed !== 'string' || typed.trim() !== plan.confirmText) throw new JobError(`Type ${plan.confirmText} to confirm which disk is erased`)
  return { ...plan.job, confirm: { targetDisk: Number(plan.confirmText) } }
}

/** Smoothed copy speed and time left. */
export class SpeedMeter {
  private last: { t: number; done: number } | null = null
  private rate = 0

  sample(done: number, total: number, now = Date.now()): { bytesPerSec: number; etaSec: number | null } {
    if (this.last && done < this.last.done) this.last = null
    if (this.last) {
      const dt = (now - this.last.t) / 1000
      if (dt >= 0.2) {
        const r = (done - this.last.done) / dt
        // Exponential smoothing keeps the ETA from jumping around between chunks.
        this.rate = this.rate === 0 ? r : this.rate * 0.7 + r * 0.3
        this.last = { t: now, done }
      }
    } else this.last = { t: now, done }
    const etaSec = this.rate > 0 ? Math.max(0, Math.round((total - done) / this.rate)) : null
    return { bytesPerSec: Math.round(this.rate), etaSec }
  }

  reset(): void {
    this.last = null
    this.rate = 0
  }
}
