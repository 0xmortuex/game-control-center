// Turns what the user picked into a CloneJob plus a plain-language plan: what is copied, what is
// erased (exactly), and what blocks the job. Pure: the disk list and image facts are passed in.

import { createHash } from 'node:crypto'
import { alignmentReport, type AlignInput, type AlignReport } from '../../../engine/clone/align'
import type { ClonePlan, CloneMode } from '../../../engine/clone/plan'
import { resizePartitionCommand } from '../../../engine/clone/resize'
import type { DestructiveSummary } from '../../confirm'
import type { WinDisk, WinPartition } from '../../windisks'
import { filePath, JobError, TASKS, type CloneJob, type CloneTask, type DiskEndpoint, type DiskFacts, type DiskIdentity, type Endpoint, type TargetEndpoint } from './protocol'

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
  /** SHA-256 of the canonical job (disk identities and ranges included) and what it erases. clone:start must send it back. */
  planId: string
  /** What the main process asks the user to confirm in a native dialog, or null when nothing existing is overwritten. */
  destructive: DestructiveSummary | null
}

/** JSON with object keys sorted at every level, so equal plans always hash the same. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(',')}}`
  }
  return JSON.stringify(v)
}

export function planIdOf(job: CloneJob, erase: PlanView['erase']): string {
  return createHash('sha256').update(canonicalJson({ job, erase })).digest('hex')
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

function lettersOf(d: WinDisk): string {
  const l = d.partitions.filter((p) => p.letter).map((p) => `${p.letter}:`)
  return l.length ? l.join(' ') : 'no drive letters'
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
export function buildPlan(req: PlanRequest, disks: WinDisk[], image: ImageFacts | null, opts: { ids: Map<number, DiskFacts>; systemLetter?: string }): PlanView {
  if (!TASKS.includes(req.task)) throw new JobError('Unknown task')
  if (req.mode !== 'sector' && req.mode !== 'used') throw new JobError('Unknown copy mode')
  const systemLetter = opts.systemLetter ?? 'C'
  const warnings: string[] = []
  const blockers: string[] = []
  // Every disk endpoint carries the identity Get-Disk reported; without one the job cannot run.
  const diskEp = (d: WinDisk, part?: WinPartition): DiskEndpoint => {
    const f = opts.ids.get(d.number)
    let id: DiskIdentity = { uniqueId: '', guid: null, signature: null, serial: null }
    if (!f || f.size !== d.size || f.sectorSize !== d.sectorSize) blockers.push(`Could not confirm the identity of disk ${d.number} (the disk list changed while planning). Plan again.`)
    else if (!f.identity.uniqueId) blockers.push(`Windows reports no unique ID for disk ${d.number}, so DriveKit cannot make sure it uses the right disk.`)
    else id = f.identity
    const ep: DiskEndpoint = { type: 'disk', disk: d.number, size: d.size, sectorSize: d.sectorSize, id }
    if (part) {
      ep.range = { offset: part.offset, length: part.size }
      const fp = f?.partitions.find((x) => x.number === part.number)
      if (f && (!fp || fp.offset !== part.offset || fp.size !== part.size)) blockers.push(`Partition ${part.number} on disk ${d.number} changed while planning. Plan again.`)
      if (fp?.guid) ep.partGuid = fp.guid
    }
    return ep
  }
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
    source = diskEp(d, p)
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
      target = diskEp(d, p)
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
  if (mode === 'used' && sourceDisk && req.source.kind === 'disk' && sourceDisk.partitionStyle === 'MBR' && sourceDisk.sectorSize !== 512) {
    blockers.push(`Disk ${sourceDisk.number} is an MBR disk with ${sourceDisk.sectorSize}-byte sectors; used-space copies of such disks are not supported yet. Use sector-by-sector mode.`)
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
  if (target.type === 'disk' && !target.range) copy.push(`Disk ${target.disk} is cleared and taken offline first, then ${job.keepOffline ? 'left offline' : 'brought back online (unless it was offline before)'}.`)
  if (target.type === 'disk' && target.range) copy.push(`Disk ${target.disk} is taken offline during the copy and brought back online afterwards (unless it was offline before).`)
  if (target.type === 'file') copy.push('A .json description with the image SHA-256 is saved next to the image.')

  let resizeCommand: string | null = null
  if (target.type === 'disk' && !target.range && targetSize > sourceSize) {
    copy.push('The backup GPT is moved to the end of the bigger disk (MBR disks need nothing moved).')
    if (req.task === 'migrate-os') resizeCommand = resizePartitionCommand({ driveLetter: systemLetter })
    else if (lastSourcePart !== null) resizeCommand = resizePartitionCommand({ diskNumber: target.disk, partitionNumber: lastSourcePart })
  }

  let destructive: DestructiveSummary | null = null
  if (targetDisk && target.type === 'disk') {
    const what = target.range
      ? `Disk ${targetDisk.number}: ${targetDisk.name}, ${size(targetDisk.size)}, partition ${req.target.kind === 'partition' ? req.target.partition : '?'} (${size(target.range.length)}), ${lettersOf(targetDisk)}`
      : `Disk ${targetDisk.number}: ${targetDisk.name}, ${size(targetDisk.size)}, ${lettersOf(targetDisk)}`
    destructive = {
      action: target.range ? `Erase a partition on disk ${targetDisk.number} and copy ${sourceTitle} into it?` : `Erase disk ${targetDisk.number} and copy ${sourceTitle} onto it?`,
      targets: [what],
      warnings: warnings.slice()
    }
  } else if (target.type === 'file' && req.target.kind === 'file' && req.target.overwrite) {
    destructive = { action: `Replace the existing file ${target.path} with a new image?`, targets: [`Image file ${target.path}`], warnings: [] }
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
    resizeCommand,
    planId: planIdOf(job, erase),
    destructive
  }
}

/**
 * Adds the typed confirmation to a freshly re-planned job. Throws unless the plan has no blockers,
 * `planId` is the id of the plan the user reviewed (same disks, identities and ranges), and the text matches.
 */
export function confirmJob(plan: PlanView, typed: unknown, planId: unknown): CloneJob {
  if (plan.blockers.length) throw new JobError(plan.blockers[0]!)
  if (planId !== plan.planId) throw new JobError('The disks changed since you reviewed the plan. Review the new plan and confirm again.')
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
