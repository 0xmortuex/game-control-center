// Pure partition planner: validates queued operations against a disk state, predicts the
// resulting layout and emits the exact PowerShell for each step. Nothing here runs anything.
//
// Safety rules:
// - Every value that reaches a script is validated first (integers, /^[D-Z]$/ letters,
//   restricted labels, allowlisted file systems). No free text is ever pasted into a script.
// - Runtime steps find the disk by its UniqueId and check its number, size and GPT GUID / MBR
//   signature (Get-DkDisk); partitions by GPT partition GUID (or offset on MBR) plus expected offset
//   and size (Get-DkPart). A disk that was swapped or a layout that changed since planning makes the
//   step fail instead of touching the wrong disk or partition.
// - Native tools (diskpart, convert.exe, mbr2gpt) run through Invoke-DkNative, which throws on a
//   non-zero exit code.
// - Destructive ops refuse the Windows, EFI/system, MSR and recovery partitions.
// - Moving a partition is the one thing Windows' tools cannot do: its step runs DriveKit's own mover
//   (src/engine/partitions-ops/move.ts) from the same elevated script, and never on the Windows disk.

import { FILE_SYSTEMS, PlanError, type DiskIdentity, type DiskLayout, type DiskState, type FileSystemName, type LayoutState, type Op, type PartIdentity, type PartState, type Plan, type Segment, type Step } from './types'

export const MiB = 1024 * 1024
export const GiB = 1024 * MiB
/** Smallest partition DriveKit will create or shrink to. */
export const MIN_PART = 16 * MiB
/** Gaps smaller than this are alignment slack, not usable free space. */
export const MIN_FREE = 16 * MiB
/** Windows' own formatter refuses FAT32 above 32 GB. */
export const FAT32_MAX = 32 * GiB
export const MAX_QUEUE = 64

export const GUID_ESP = '{c12a7328-f81f-11d2-ba4b-00a0c93ec93b}'
export const GUID_MSR = '{e3c9e316-0b5c-4db8-817d-f92df00215ae}'
export const GUID_RECOVERY = '{de94bba4-06d1-4d40-a16a-bfd50179d6ac}'
export const GUID_BASIC = '{ebd0a0a2-b9e5-4433-87c0-68b6b72699c7}'

/** Windows dynamic disk (LDM) metadata and data partitions, and Storage Spaces pool members. */
export const GUID_LDM_METADATA = '{5808c8aa-7e8f-42e0-85d2-e1e90434cfb3}'
export const GUID_LDM_DATA = '{af9b60a0-1431-4f62-bc68-3311714a69ad}'
export const GUID_SPACES = '{e75caf8f-f680-4cee-afa3-b001e56efc2d}'

/** Said wherever a move is planned or confirmed. */
export const MOVE_RISK =
  'Moving a partition copies every sector of it to the new place and then rewrites the partition table. If the move is interrupted (power cut, crash, disk unplugged), the partition can be left corrupted. DriveKit keeps a journal so the move can be resumed, but that is not guaranteed to save it. Back up the partition before moving it.'

const LABEL_RE = /^[A-Za-z0-9 _-]{0,32}$/
const LETTER_RE = /^[D-Z]$/
const LABEL_MAX: Record<FileSystemName, number> = { NTFS: 32, exFAT: 15, FAT32: 11 }
const RESIZABLE_FS = ['NTFS', 'REFS']
/** File systems Windows reports for volumes it can read; a BitLocker-locked or unformatted partition reports none. */
const MOVABLE_FS = ['NTFS', 'REFS', 'EXFAT', 'FAT32', 'FAT']
const KINDS: readonly string[] = ['create', 'delete', 'format', 'resize', 'letter', 'label', 'split', 'merge', 'convertDisk', 'convertNtfs', 'setActive', 'setOnline', 'move', 'resumeMove']

function fail(msg: string): never {
  throw new PlanError(msg)
}

const alignUp = (n: number, a: number) => Math.ceil(n / a) * a
const alignDown = (n: number, a: number) => Math.floor(n / a) * a

export function formatSize(n: number): string {
  if (n >= GiB) return `${(n / GiB).toFixed(n >= 100 * GiB ? 0 : 1)} GB`
  return `${Math.round(n / MiB)} MB`
}

// ------------------------------------------------------------------ argument validation

function intArg(v: unknown, name: string): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) fail(`${name} must be a whole number, got ${JSON.stringify(v) ?? String(v)}.`)
  return v
}

function fsArg(v: unknown): FileSystemName {
  if (typeof v !== 'string' || !(FILE_SYSTEMS as readonly string[]).includes(v)) fail(`File system must be one of ${FILE_SYSTEMS.join(', ')}.`)
  return v as FileSystemName
}

function labelArg(v: unknown, fs: FileSystemName | null): string {
  if (typeof v !== 'string' || !LABEL_RE.test(v)) fail('Labels may only use letters, digits, spaces, "_" and "-" (at most 32 characters).')
  if (fs && v.length > LABEL_MAX[fs]) fail(`${fs} labels can be at most ${LABEL_MAX[fs]} characters.`)
  return v
}

function letterArg(v: unknown, state: LayoutState, allowNull: boolean): string | null {
  if (v === null && allowNull) return null
  if (typeof v !== 'string' || !LETTER_RE.test(v)) fail('Drive letters must be a single capital letter from D to Z.')
  if (lettersInUse(state).has(v)) fail(`Drive letter ${v}: is already in use.`)
  return v
}

function boolArg(v: unknown, name: string): boolean {
  if (typeof v !== 'boolean') fail(`${name} must be true or false.`)
  return v
}

export function lettersInUse(state: LayoutState): Set<string> {
  const s = new Set<string>([state.systemLetter.toUpperCase(), ...state.reservedLetters.map((l) => l.toUpperCase())])
  for (const d of state.disks) for (const p of d.partitions) if (p.letter) s.add(p.letter.toUpperCase())
  return s
}

function findDisk(state: LayoutState, v: unknown): DiskState {
  const n = intArg(v, 'Disk number')
  return state.disks.find((d) => d.number === n) ?? fail(`Disk ${n} does not exist.`)
}

function findPart(disk: DiskState, v: unknown): PartState {
  const n = intArg(v, 'Partition number')
  return disk.partitions.find((p) => p.number === n) ?? fail(`Disk ${disk.number} has no partition ${n}.`)
}

// ------------------------------------------------------------------ protection rules

export interface Protection {
  kind: 'boot' | 'esp' | 'msr' | 'recovery' | 'active-system'
  reason: string
}

export function isSystemDisk(disk: DiskState, state: LayoutState): boolean {
  return disk.isSystem || disk.isBoot || disk.partitions.some((p) => p.isBoot || p.letter === state.systemLetter)
}

/** Why a partition must never be deleted/formatted/merged, or null when it is a plain data partition. */
export function protection(disk: DiskState, p: PartState, state: LayoutState): Protection | null {
  const gpt = (p.gptType ?? '').toLowerCase()
  if (p.isBoot || (p.letter !== null && p.letter === state.systemLetter)) return { kind: 'boot', reason: `it holds the running Windows${p.letter ? ` (${p.letter}:)` : ''}` }
  if (p.isSystem || p.type === 'System' || gpt === GUID_ESP || p.mbrType === 0xef) return { kind: 'esp', reason: 'it is the EFI/system partition with the boot files' }
  if (p.type === 'Reserved' || gpt === GUID_MSR) return { kind: 'msr', reason: 'it is the Microsoft Reserved partition' }
  if (p.type === 'Recovery' || gpt === GUID_RECOVERY || p.mbrType === 0x27) return { kind: 'recovery', reason: 'it is a recovery partition' }
  if (p.isActive && isSystemDisk(disk, state)) return { kind: 'active-system', reason: 'it is the active boot partition of the system disk' }
  return null
}

function refuseProtected(disk: DiskState, p: PartState, state: LayoutState, action: string, allowBoot = false): void {
  const pr = protection(disk, p, state)
  if (pr && !(allowBoot && pr.kind === 'boot')) fail(`Refusing to ${action} partition ${p.number} on disk ${disk.number}: ${pr.reason}.`)
}

function requireUsable(disk: DiskState, layout: boolean): void {
  if (disk.isOffline) fail(`Disk ${disk.number} is offline. Bring it online first.`)
  if (disk.isReadOnly) fail(`Disk ${disk.number} is read-only.`)
  if (disk.locked) fail(`Disk ${disk.number} cannot take more queued changes: ${disk.locked}`)
  if (layout && disk.partitionStyle !== 'MBR' && disk.partitionStyle !== 'GPT') fail(`Disk ${disk.number} is not initialized. Convert it to GPT or MBR first.`)
  if (layout && disk.partitions.some((p) => p.type === 'Extended' || p.type === 'Logical'))
    fail(`Disk ${disk.number} uses an MBR extended partition; DriveKit does not change the layout of such disks.`)
}

// ------------------------------------------------------------------ layout

export function usableRange(disk: DiskState): { start: number; end: number } {
  // GPT keeps a backup header in the last 33 sectors; MBR cannot address past 2^32 sectors.
  const end =
    disk.partitionStyle === 'GPT' ? disk.size - 33 * disk.sectorSize : disk.partitionStyle === 'MBR' ? Math.min(disk.size, 2 ** 32 * disk.sectorSize) : disk.size
  return { start: MiB, end }
}

/** Partitions and usable free gaps in disk order. Free gaps are 1 MiB aligned. */
export function segments(disk: DiskState): Segment[] {
  const out: Segment[] = []
  const { start, end } = usableRange(disk)
  const parts = [...disk.partitions].sort((a, b) => a.offset - b.offset)
  let cursor = start
  const gap = (to: number) => {
    const s = alignUp(cursor, MiB)
    const e = alignDown(to, MiB)
    if (e - s >= MIN_FREE) out.push({ kind: 'free', offset: s, size: e - s })
  }
  for (const p of parts) {
    // Logical partitions sit inside their extended container: no gap before them.
    if (p.type !== 'Logical') gap(p.offset)
    out.push({ kind: 'partition', part: p })
    cursor = Math.max(cursor, p.offset + p.size)
  }
  if (disk.partitionStyle === 'MBR' || disk.partitionStyle === 'GPT') gap(end)
  return out
}

export function layoutOf(state: LayoutState): DiskLayout[] {
  return state.disks.map((disk) => ({ disk, segments: segments(disk) }))
}

/** End of the space a partition may grow into: the next partition or the usable end. */
function growLimit(disk: DiskState, p: PartState): number {
  const next = disk.partitions.filter((x) => x.offset > p.offset).reduce((m, x) => Math.min(m, x.offset), Infinity)
  return Math.min(next, usableRange(disk).end)
}

function layoutChanged(disk: DiskState): void {
  // Windows' max-size answers were computed for the old layout.
  for (const p of disk.partitions) p.sizeMax = null
}

function nextNumber(disk: DiskState): number {
  return disk.partitions.reduce((m, p) => Math.max(m, p.number), 0) + 1
}

function primaryCount(disk: DiskState): number {
  return disk.partitions.filter((p) => p.type !== 'Logical').length
}

// ------------------------------------------------------------------ script fragments

const q = (s: string) => `'${s.replace(/'/g, "''")}'`

// Identity strings come from Windows, not the user, but still only reach a script when they are
// printable ASCII (PowerShell also treats typographic quotes as quotes) or exact GUIDs.
const UNIQUE_ID_RE = /^[\x20-\x7e]{1,512}$/
const GUID_RE = /^\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}$/

export function diskIdentity(disk: DiskState): DiskIdentity {
  if (!disk.uniqueId || !UNIQUE_ID_RE.test(disk.uniqueId))
    fail(`Disk ${disk.number} has no usable unique id from Windows, so DriveKit cannot make sure it changes the right disk.`)
  if (disk.guid !== null && !GUID_RE.test(disk.guid)) fail(`Disk ${disk.number} reports an unexpected GUID ${JSON.stringify(disk.guid)}.`)
  if (disk.signature !== null && (!Number.isSafeInteger(disk.signature) || disk.signature < 0)) fail(`Disk ${disk.number} reports an unexpected signature.`)
  return { number: disk.number, size: disk.size, uniqueId: disk.uniqueId, guid: disk.guid, signature: disk.signature, serialNumber: disk.serialNumber }
}

export function partIdentity(disk: DiskState, p: PartState): PartIdentity {
  const id = diskIdentity(disk)
  if (p.guid !== null && !GUID_RE.test(p.guid)) fail(`Partition ${p.number} on disk ${disk.number} reports an unexpected GUID ${JSON.stringify(p.guid)}.`)
  // Partitions created earlier in the same queue get their GUID only when the queue runs.
  if (disk.partitionStyle === 'GPT' && p.guid === null && !p.pending)
    fail(`Partition ${p.number} on disk ${disk.number} has no GPT partition GUID from Windows, so DriveKit cannot make sure it changes the right partition.`)
  return { disk: id.uniqueId, guid: p.guid, offset: p.offset, size: p.size }
}

const sigText = (id: DiskIdentity) => (id.signature === null ? '' : String(id.signature))
const diskRef = (disk: DiskState) => {
  const d = diskIdentity(disk)
  return `$d = Get-DkDisk -UniqueId ${q(d.uniqueId)} -Number ${d.number} -Size ${d.size} -Guid ${q(d.guid ?? '')} -Signature ${q(sigText(d))}`
}
const partRef = (disk: DiskState, p: PartState) => {
  const d = diskIdentity(disk)
  const id = partIdentity(disk, p)
  return `Get-DkPart -DiskId ${q(d.uniqueId)} -Disk ${d.number} -DiskSize ${d.size} -DiskGuid ${q(d.guid ?? '')} -DiskSignature ${q(sigText(d))} -Guid ${q(id.guid ?? '')} -Offset ${id.offset} -Size ${id.size}`
}
const partName = (disk: DiskState, p: PartState) => `partition ${p.number}${p.letter ? ` (${p.letter}:)` : ''} on disk ${disk.number}`

/** Invoke-DkMove (script.ts HELPERS) for a new move, or with -Resume for an interrupted one. */
function moveCall(disk: DiskState, m: { guid: string | null; from: number; to: number; size: number }, resume: boolean): string {
  const d = diskIdentity(disk)
  if (m.guid !== null && !GUID_RE.test(m.guid)) fail(`Unexpected partition GUID ${JSON.stringify(m.guid)}.`)
  const from = intArg(m.from, 'Offset')
  const to = intArg(m.to, 'Offset')
  const size = intArg(m.size, 'Size')
  const ss = intArg(disk.sectorSize, 'Sector size')
  return `Invoke-DkMove${resume ? ' -Resume' : ''} -DiskId ${q(d.uniqueId)} -Disk ${d.number} -DiskSize ${d.size} -DiskGuid ${q(d.guid ?? '')} -DiskSignature ${q(sigText(d))} -SectorSize ${ss} -Style ${disk.partitionStyle === 'GPT' ? 'GPT' : 'MBR'} -Guid ${q(m.guid ?? '')} -From ${from} -To ${to} -Size ${size}`
}

/** Dynamic disks and Storage Spaces pool members keep their own metadata; their partitions are not moved. */
function refusePooled(disk: DiskState): void {
  for (const p of disk.partitions) {
    const g = (p.gptType ?? '').toLowerCase()
    if (g === GUID_LDM_METADATA || g === GUID_LDM_DATA || p.mbrType === 0x42) fail(`Disk ${disk.number} is a dynamic disk. DriveKit does not move partitions on it.`)
    if (g === GUID_SPACES) fail(`Disk ${disk.number} is part of a Storage Spaces pool. DriveKit does not move partitions on it.`)
  }
}

interface Ctx {
  state: LayoutState
  steps: Step[]
  warnings: string[]
}

/** `part` is the existing partition the step selects (as it was before the step changes it), if any. */
function step(ctx: Ctx, disk: DiskState, description: string, lines: string[], destructive = false, part: PartState | null = null): void {
  ctx.steps.push({ description, script: lines.join('\n'), destructive, disk: disk.number, target: { disk: diskIdentity(disk), partition: part ? partIdentity(disk, part) : null } })
}

// ------------------------------------------------------------------ operations

function createAt(ctx: Ctx, disk: DiskState, offset: number, size: number, fs: FileSystemName, label: string, letter: string | null): PartState {
  if (offset % MiB !== 0) fail('New partitions must start on a 1 MB boundary.')
  if (size < MIN_PART || size % MiB !== 0) fail(`Partition size must be a multiple of 1 MB and at least ${formatSize(MIN_PART)}.`)
  const free = segments(disk).find((s) => s.kind === 'free' && offset >= s.offset && offset + size <= s.offset + s.size)
  if (!free) fail(`There is no free space for ${formatSize(size)} at that position on disk ${disk.number}.`)
  if (disk.partitionStyle === 'MBR' && primaryCount(disk) >= 4) fail(`Disk ${disk.number} already has 4 partitions, the most an MBR disk can hold.`)
  if (fs === 'FAT32' && size > FAT32_MAX) fail('Windows can only format FAT32 partitions up to 32 GB. Use exFAT or NTFS for larger ones.')
  const part: PartState = {
    number: nextNumber(disk),
    offset,
    size,
    guid: null,
    letter,
    label: label || null,
    fileSystem: fs,
    type: disk.partitionStyle === 'GPT' ? 'Basic' : fs === 'FAT32' ? 'FAT32' : 'IFS',
    gptType: disk.partitionStyle === 'GPT' ? GUID_BASIC : null,
    mbrType: disk.partitionStyle === 'MBR' ? (fs === 'FAT32' ? 0x0c : 0x07) : null,
    isSystem: false,
    isBoot: false,
    isActive: false,
    usedBytes: null,
    sizeMin: null,
    sizeMax: null,
    pending: true
  }
  const typeArg = disk.partitionStyle === 'GPT' ? `-GptType ${q(GUID_BASIC)}` : `-MbrType ${fs === 'FAT32' ? 'FAT32' : 'IFS'}`
  step(
    ctx,
    disk,
    `Create a ${formatSize(size)} ${fs} partition${letter ? ` as ${letter}:` : ''}${label ? ` labelled "${label}"` : ''} on disk ${disk.number}`,
    [
      diskRef(disk),
      `$n = $d | New-Partition -Offset ${offset} -Size ${size} ${typeArg}${letter ? ` -DriveLetter ${letter}` : ''}`,
      `$n | Format-Volume -FileSystem ${fs} -NewFileSystemLabel ${q(label)} -Confirm:$false | Out-Null`
    ]
  )
  disk.partitions.push(part)
  disk.partitions.sort((a, b) => a.offset - b.offset)
  layoutChanged(disk)
  return part
}

function checkResize(ctx: Ctx, disk: DiskState, p: PartState, size: number): void {
  refuseProtected(disk, p, ctx.state, 'resize', true)
  if (!RESIZABLE_FS.includes((p.fileSystem ?? '').toUpperCase()))
    fail(`Windows can only resize NTFS (and ReFS) volumes; ${partName(disk, p)} is ${p.fileSystem || 'not formatted'}.`)
  if (size % disk.sectorSize !== 0) fail(`The new size must be a multiple of the ${disk.sectorSize}-byte sector size.`)
  if (size === p.size) fail(`${partName(disk, p)} is already ${formatSize(size)}.`)
  if (size < p.size) {
    const lower = Math.max(p.sizeMin ?? 0, p.usedBytes ?? 0, MIN_PART)
    if (size < lower) fail(`${partName(disk, p)} cannot shrink below ${formatSize(lower)} (${p.sizeMin !== null && p.sizeMin === lower ? 'Windows limit' : 'space in use'}).`)
    if (p.sizeMin === null) ctx.warnings.push(`The exact shrink limit for ${partName(disk, p)} is not known yet; Windows checks it when the queue runs.`)
    if (protection(disk, p, ctx.state)?.kind === 'boot')
      ctx.warnings.push('Windows may refuse to shrink the Windows partition past unmovable files (page file, hibernation file, restore points).')
  } else {
    const limit = growLimit(disk, p) - p.offset
    if (size > limit) fail(`${partName(disk, p)} can grow to at most ${formatSize(limit)}: only free space directly after it can be used.`)
    if (p.sizeMax !== null && size > p.sizeMax) fail(`Windows allows ${partName(disk, p)} to grow to at most ${formatSize(p.sizeMax)}.`)
    if (p.sizeMax === null) ctx.warnings.push(`The exact growth limit for ${partName(disk, p)} is not known yet; Windows checks it when the queue runs.`)
  }
}

function resizeStep(ctx: Ctx, disk: DiskState, p: PartState, size: number): void {
  const verb = size < p.size ? 'Shrink' : 'Extend'
  step(ctx, disk, `${verb} ${partName(disk, p)} from ${formatSize(p.size)} to ${formatSize(size)}`, [
    `$p = ${partRef(disk, p)}`,
    `Assert-DkSize -Part $p -Size ${size}`,
    `$p | Resize-Partition -Size ${size}`
  ], false, p)
  p.size = size
  layoutChanged(disk)
}

function deleteStep(ctx: Ctx, disk: DiskState, p: PartState): void {
  step(
    ctx,
    disk,
    `Delete ${partName(disk, p)}${p.label ? ` "${p.label}"` : ''} (${formatSize(p.size)}); its files are lost`,
    [`${partRef(disk, p)} | Remove-Partition -Confirm:$false`],
    true,
    p
  )
  disk.partitions = disk.partitions.filter((x) => x !== p)
  layoutChanged(disk)
}

function apply(ctx: Ctx, op: Record<string, unknown>): void {
  const { state, warnings } = ctx
  const kind = op.kind
  if (typeof kind !== 'string' || !KINDS.includes(kind)) fail(`Unknown operation ${JSON.stringify(kind) ?? String(kind)}.`)
  const disk = findDisk(state, op.disk)
  // A half-moved partition must not be mounted, resized or deleted: only the resume may touch the disk.
  if (disk.interruptedMove && kind !== 'resumeMove')
    fail(`Disk ${disk.number} has an interrupted partition move. Resume it first: nothing else may change this disk until the move is finished.`)

  switch (kind as Op['kind']) {
    case 'create': {
      requireUsable(disk, true)
      const offset = intArg(op.offset, 'Offset')
      const size = intArg(op.size, 'Size')
      const fs = fsArg(op.fileSystem)
      const label = labelArg(op.label, fs)
      const letter = letterArg(op.letter, state, true)
      createAt(ctx, disk, offset, size, fs, label, letter)
      return
    }
    case 'delete': {
      requireUsable(disk, true)
      const p = findPart(disk, op.partition)
      refuseProtected(disk, p, state, 'delete')
      if (isSystemDisk(disk, state)) warnings.push(`Disk ${disk.number} is the Windows disk; double-check that ${partName(disk, p)} is not needed.`)
      deleteStep(ctx, disk, p)
      return
    }
    case 'format': {
      requireUsable(disk, false)
      const p = findPart(disk, op.partition)
      refuseProtected(disk, p, state, 'format')
      if (p.type === 'Extended') fail('An extended partition is a container and cannot be formatted.')
      const fs = fsArg(op.fileSystem)
      const label = labelArg(op.label, fs)
      if (fs === 'FAT32' && p.size > FAT32_MAX) fail('Windows can only format FAT32 partitions up to 32 GB. Use exFAT or NTFS for larger ones.')
      step(
        ctx,
        disk,
        `Format ${partName(disk, p)} as ${fs}${label ? ` labelled "${label}"` : ''}; its files are lost`,
        [`${partRef(disk, p)} | Format-Volume -FileSystem ${fs} -NewFileSystemLabel ${q(label)} -Confirm:$false | Out-Null`],
        true,
        p
      )
      p.fileSystem = fs
      p.label = label || null
      p.usedBytes = null
      p.sizeMin = null
      return
    }
    case 'resize': {
      requireUsable(disk, true)
      const p = findPart(disk, op.partition)
      const size = intArg(op.size, 'Size')
      checkResize(ctx, disk, p, size)
      resizeStep(ctx, disk, p, size)
      return
    }
    case 'split': {
      requireUsable(disk, true)
      const p = findPart(disk, op.partition)
      const size = intArg(op.size, 'Size')
      const fs = fsArg(op.fileSystem)
      const label = labelArg(op.label, fs)
      const letter = letterArg(op.letter, state, true)
      if (size >= p.size) fail('To split, the first part must be smaller than the partition.')
      checkResize(ctx, disk, p, size)
      if (disk.partitionStyle === 'MBR' && primaryCount(disk) >= 4) fail(`Disk ${disk.number} already has 4 partitions, the most an MBR disk can hold.`)
      const end = p.offset + p.size
      const newOffset = alignUp(p.offset + size, MiB)
      const newSize = alignDown(end - newOffset, MiB)
      if (newSize < MIN_PART) fail(`The freed space would be ${formatSize(Math.max(0, newSize))}; the new partition needs at least ${formatSize(MIN_PART)}.`)
      resizeStep(ctx, disk, p, size)
      createAt(ctx, disk, newOffset, newSize, fs, label, letter)
      return
    }
    case 'merge': {
      requireUsable(disk, true)
      const p = findPart(disk, op.partition)
      const confirm = boolArg(op.confirmDataLoss, 'confirmDataLoss')
      const second = [...disk.partitions].sort((a, b) => a.offset - b.offset).find((x) => x.offset > p.offset)
      if (!second) fail(`${partName(disk, p)} has no partition after it to merge with.`)
      refuseProtected(disk, p, state, 'merge')
      refuseProtected(disk, second, state, 'merge')
      if (!RESIZABLE_FS.includes((p.fileSystem ?? '').toUpperCase()))
        fail(`Windows can only extend NTFS (and ReFS) volumes; ${partName(disk, p)} is ${p.fileSystem || 'not formatted'}.`)
      // Only a partition created by this same queue is known to be empty.
      if (!second.pending && !confirm)
        fail(`Merging deletes ${partName(disk, second)} and everything on it. Confirm that its data will be destroyed, or move the files first.`)
      const newSize = second.offset + second.size - p.offset
      warnings.push(`Windows checks the exact growth limit for ${partName(disk, p)} when the queue runs.`)
      deleteStep(ctx, disk, second)
      resizeStep(ctx, disk, p, newSize)
      return
    }
    case 'letter': {
      requireUsable(disk, false)
      const p = findPart(disk, op.partition)
      refuseProtected(disk, p, state, 'change the drive letter of')
      if (p.type === 'Extended') fail('An extended partition cannot have a drive letter.')
      const letter = letterArg(op.letter, state, true)
      if (letter === null) {
        if (!p.letter) fail(`${partName(disk, p)} has no drive letter to remove.`)
        if (!/^[A-Z]$/.test(p.letter)) fail(`Unexpected drive letter ${JSON.stringify(p.letter)}.`)
        step(ctx, disk, `Remove drive letter ${p.letter}: from partition ${p.number} on disk ${disk.number}`, [
          `${partRef(disk, p)} | Remove-PartitionAccessPath -AccessPath ${q(`${p.letter}:\\`)}`
        ], false, p)
        warnings.push(`Programs and shortcuts that use ${p.letter}: will stop finding their files.`)
      } else {
        step(ctx, disk, `Change ${partName(disk, p)} to ${letter}:`, [`${partRef(disk, p)} | Set-Partition -NewDriveLetter ${letter}`], false, p)
        if (p.letter) warnings.push(`Programs and shortcuts that use ${p.letter}: will stop finding their files.`)
      }
      p.letter = letter
      return
    }
    case 'label': {
      requireUsable(disk, false)
      const p = findPart(disk, op.partition)
      refuseProtected(disk, p, state, 'relabel', true)
      if (!p.fileSystem) fail(`${partName(disk, p)} has no file system to label.`)
      const fs = (FILE_SYSTEMS as readonly string[]).find((f) => f.toUpperCase() === (p.fileSystem ?? '').toUpperCase()) as FileSystemName | undefined
      const label = labelArg(op.label, fs ?? null)
      step(ctx, disk, `Set the label of ${partName(disk, p)} to "${label}"`, [`${partRef(disk, p)} | Get-Volume | Set-Volume -NewFileSystemLabel ${q(label)}`], false, p)
      p.label = label || null
      return
    }
    case 'convertNtfs': {
      requireUsable(disk, false)
      const p = findPart(disk, op.partition)
      refuseProtected(disk, p, state, 'convert')
      if (!['FAT32', 'FAT', 'FAT16'].includes((p.fileSystem ?? '').toUpperCase()))
        fail(`Only FAT/FAT32 volumes can be converted to NTFS; ${partName(disk, p)} is ${p.fileSystem || 'not formatted'}.`)
      if (!p.letter || !LETTER_RE.test(p.letter)) fail(`${partName(disk, p)} needs a drive letter (D to Z) for convert.exe.`)
      step(ctx, disk, `Convert ${p.letter}: from ${p.fileSystem} to NTFS, keeping its files (convert.exe)`, [
        `$v = ${partRef(disk, p)} | Get-Volume`,
        `if ([string]$v.DriveLetter -ne ${q(p.letter)}) { throw 'The partition is no longer ${p.letter}:; refresh and plan again.' }`,
        // convert.exe asks for the current volume label on stdin before converting.
        `Invoke-DkNative -File 'convert.exe' -ArgList @('${p.letter}:', '/FS:NTFS', '/X', '/NoSecurity') -InputText ([string]$v.FileSystemLabel)`,
        `if ([string](Get-Volume -DriveLetter ${p.letter}).FileSystem -ne 'NTFS') { throw 'convert.exe finished, but ${p.letter}: is not NTFS.' }`
      ], false, p)
      warnings.push(`Converting ${p.letter}: to NTFS cannot be undone without reformatting. Files get open permissions (/NoSecurity), like on FAT32.`)
      p.fileSystem = 'NTFS'
      p.sizeMin = null
      return
    }
    case 'convertDisk': {
      requireUsable(disk, false)
      const to = op.to
      if (to !== 'GPT' && to !== 'MBR') fail('Disks can only be converted to GPT or MBR.')
      if (disk.partitionStyle === to) fail(`Disk ${disk.number} is already ${to}.`)
      if (isSystemDisk(disk, state)) {
        if (!(disk.partitionStyle === 'MBR' && to === 'GPT'))
          fail(`Refusing to convert disk ${disk.number}: it is the Windows disk. Only MBR to GPT (with mbr2gpt) is supported there.`)
        if (disk.partitions.some((p) => p.type === 'Extended' || p.type === 'Logical')) fail('mbr2gpt cannot convert disks with an extended partition.')
        if (primaryCount(disk) > 3) fail('mbr2gpt needs at most 3 primary partitions so it can add the EFI partition.')
        step(
          ctx,
          disk,
          `Check that Windows can convert disk ${disk.number} to GPT (mbr2gpt /validate)`,
          [diskRef(disk), `Invoke-DkNative -File 'mbr2gpt.exe' -ArgList @('/validate', '/disk:${disk.number}', '/allowFullOS')`],
          true
        )
        step(
          ctx,
          disk,
          `Convert the Windows disk ${disk.number} from MBR to GPT in place (mbr2gpt /convert)`,
          [diskRef(disk), `Invoke-DkNative -File 'mbr2gpt.exe' -ArgList @('/convert', '/disk:${disk.number}', '/allowFullOS')`, `Assert-DkStyle -Number ${disk.number} -Style GPT`],
          true
        )
        warnings.push('After converting the Windows disk to GPT you must switch the PC firmware from Legacy/CSM to UEFI boot, or Windows will not start.')
        warnings.push('Suspend BitLocker on the Windows disk before converting, and keep a backup.')
      } else if (disk.partitionStyle !== 'MBR' && disk.partitionStyle !== 'GPT') {
        step(ctx, disk, `Initialize disk ${disk.number} as ${to}`, [diskRef(disk), `$d | Initialize-Disk -PartitionStyle ${to}`], true)
        warnings.push(`Initializing disk ${disk.number} writes a new partition table; anything on it that Windows did not recognize is lost.`)
      } else {
        if (disk.partitions.length > 0)
          fail(`Disk ${disk.number} still has partitions. Windows can only convert a data disk that is empty: queue Delete for every partition first (their data is lost).`)
        if (to === 'MBR' && disk.size > 2 ** 32 * disk.sectorSize) warnings.push(`MBR can only use the first ${formatSize(2 ** 32 * disk.sectorSize)} of disk ${disk.number}.`)
        step(
          ctx,
          disk,
          `Convert empty disk ${disk.number} to ${to} (diskpart)`,
          [
            diskRef(disk),
            `if (@(Get-Partition | Where-Object { $_.DiskNumber -eq $d.Number }).Count -ne 0) { throw 'Disk ${disk.number} is not empty; refusing to convert it.' }`,
            `Invoke-DkDiskpart -Lines @('select disk ${disk.number}', 'convert ${to.toLowerCase()}')`,
            `Assert-DkStyle -Number ${disk.number} -Style ${to}`
          ],
          true
        )
      }
      disk.partitionStyle = to
      // Windows may add EFI/MSR partitions during conversion, so later offsets cannot be predicted.
      disk.locked = 'its layout after the conversion is only known after Apply and a refresh.'
      return
    }
    case 'setActive': {
      requireUsable(disk, false)
      const p = findPart(disk, op.partition)
      if (disk.partitionStyle !== 'MBR') fail('Only partitions on MBR disks can be marked active.')
      if (isSystemDisk(disk, state)) fail(`Refusing to change the active partition of disk ${disk.number}: it is the Windows disk and might stop booting.`)
      if (p.type === 'Extended' || p.type === 'Logical') fail('Only primary partitions can be marked active.')
      if (p.isActive) fail(`${partName(disk, p)} is already active.`)
      step(ctx, disk, `Mark ${partName(disk, p)} as active (BIOS boots from it)`, [`${partRef(disk, p)} | Set-Partition -IsActive $true`], false, p)
      for (const x of disk.partitions) x.isActive = x === p
      warnings.push(`A BIOS PC booting from disk ${disk.number} will try to start from ${partName(disk, p)}.`)
      return
    }
    case 'setOnline': {
      const online = boolArg(op.online, 'online')
      if (disk.locked) fail(`Disk ${disk.number} cannot take more queued changes: ${disk.locked}`)
      if (online === !disk.isOffline) fail(`Disk ${disk.number} is already ${online ? 'online' : 'offline'}.`)
      if (!online && isSystemDisk(disk, state)) fail(`Refusing to take disk ${disk.number} offline: it is the Windows disk.`)
      step(ctx, disk, `Take disk ${disk.number} ${online ? 'online' : 'offline'}`, [diskRef(disk), `$d | Set-Disk -IsOffline $${!online}`])
      if (!online) warnings.push(`Drives on disk ${disk.number} disappear from Windows while it is offline.`)
      disk.isOffline = !online
      return
    }
    case 'move': {
      requireUsable(disk, true)
      if (isSystemDisk(disk, state)) fail(`Refusing to move partitions on disk ${disk.number}: it is the disk Windows runs from.`)
      refusePooled(disk)
      const p = findPart(disk, op.partition)
      refuseProtected(disk, p, state, 'move')
      if (p.pending) fail(`${partName(disk, p)} is created by this queue; create it where you want it instead of moving it.`)
      if (!MOVABLE_FS.includes((p.fileSystem ?? '').toUpperCase()))
        fail(
          `Windows reports ${p.fileSystem ? `a ${p.fileSystem} file system` : 'no file system'} on ${partName(disk, p)}. DriveKit only moves NTFS, ReFS, exFAT and FAT volumes that Windows can read (a BitLocker-locked or unformatted partition shows none).`
        )
      if (disk.partitionStyle === 'MBR' && disk.sectorSize !== 512)
        fail(`DriveKit only moves partitions on MBR disks with 512-byte sectors; disk ${disk.number} has ${disk.sectorSize}-byte sectors.`)
      const offset = intArg(op.offset, 'Offset')
      if (offset % MiB !== 0) fail('The new start must be on a 1 MB boundary.')
      if (offset === p.offset) fail(`${partName(disk, p)} already starts there.`)
      if (p.offset % disk.sectorSize !== 0 || p.size % disk.sectorSize !== 0) fail(`${partName(disk, p)} is not aligned to the ${disk.sectorSize}-byte sectors of the disk.`)
      const { start, end } = usableRange(disk)
      if (offset < start || offset + p.size > end)
        fail(`${partName(disk, p)} (${formatSize(p.size)}) does not fit at ${formatSize(offset)}: the usable part of disk ${disk.number} is ${formatSize(start)} to ${formatSize(end)}.`)
      const clash = disk.partitions.find((x) => x !== p && x.offset < offset + p.size && x.offset + x.size > offset)
      if (clash) fail(`At ${formatSize(offset)}, ${partName(disk, p)} would overlap ${partName(disk, clash)}. It can only move within the free space next to it.`)
      ctx.steps.push({
        description: `Move ${partName(disk, p)} (${formatSize(p.size)}) to start at ${formatSize(offset)} instead of ${formatSize(p.offset)}: DriveKit copies every sector and rewrites the partition table`,
        script: moveCall(disk, { guid: p.guid, from: p.offset, to: offset, size: p.size }, false),
        destructive: true,
        moves: true,
        disk: disk.number,
        target: { disk: diskIdentity(disk), partition: partIdentity(disk, p) }
      })
      warnings.push(MOVE_RISK)
      warnings.push(`Moving copies all ${formatSize(p.size)} of ${partName(disk, p)}, not only the used space, and can take a long time.`)
      warnings.push(`Disk ${disk.number} is taken offline while a partition moves: all its drives disappear until the move finishes, and programs using them lose their open files.`)
      if (disk.partitionStyle === 'MBR' && p.letter)
        warnings.push(`On MBR disks Windows recognizes a volume by where it starts, so ${p.letter}: may get a different drive letter after the move. Set it back with Drive letter if it does.`)
      p.offset = offset
      disk.partitions.sort((a, b) => a.offset - b.offset)
      layoutChanged(disk)
      return
    }
    case 'resumeMove': {
      const m = disk.interruptedMove
      if (!m) fail(`Disk ${disk.number} has no interrupted partition move to resume.`)
      if (disk.locked) fail(`Disk ${disk.number} cannot take more queued changes: ${disk.locked}`)
      if (isSystemDisk(disk, state)) fail(`Refusing to move partitions on disk ${disk.number}: it is the disk Windows runs from.`)
      if (disk.isReadOnly) fail(`Disk ${disk.number} is read-only; make it writable to resume the move.`)
      if (m.kind === 'unreadable')
        fail(
          `The move journal for disk ${disk.number} could not be read (${m.error}). DriveKit cannot tell how far the move got, so it will not resume it. Leave the disk offline, restore the partition from your backup, then delete the journal in %ProgramData%\\DriveKit\\moves as administrator.`
        )
      if (m.kind === 'started') {
        if (disk.partitionStyle === 'GPT' && m.partGuid === null) fail(`The move journal for disk ${disk.number} names no partition GUID.`)
        ctx.steps.push({
          description: `Resume moving the ${formatSize(m.length)} partition on disk ${disk.number} from ${formatSize(m.from)} to ${formatSize(m.to)} (${m.chunksDone} of ${m.chunks} chunks were done)`,
          script: moveCall(disk, { guid: m.partGuid, from: m.from, to: m.to, size: m.length }, true),
          destructive: true,
          moves: true,
          disk: disk.number,
          target: { disk: diskIdentity(disk), partition: null }
        })
        warnings.push(MOVE_RISK)
      } else {
        ctx.steps.push({
          description: `Clear the interrupted move on disk ${disk.number}: it stopped before writing to the disk, so only its journal is removed and the disk brought back online`,
          script: moveCall(disk, { guid: null, from: 0, to: 0, size: 0 }, true),
          destructive: true,
          moves: true,
          disk: disk.number,
          target: { disk: diskIdentity(disk), partition: null }
        })
      }
      if (!disk.isOffline)
        warnings.push(
          `Disk ${disk.number} was brought online after the move was interrupted. If Windows wrote to the half-moved partition meanwhile, the resumed move cannot be guaranteed to be correct.`
        )
      delete disk.interruptedMove
      disk.isOffline = false
      disk.locked = 'its layout after the resumed move is only known after Apply and a refresh.'
      return
    }
  }
}

function describe(op: unknown): string {
  const k = (op as { kind?: unknown }).kind
  return typeof k === 'string' && KINDS.includes(k) ? k : 'unknown'
}

/** Plans a queue of operations, each validated against the layout the previous ones produce. */
export function planQueue(ops: unknown, state: LayoutState): Plan {
  if (!Array.isArray(ops)) fail('The operation queue must be a list.')
  if (ops.length > MAX_QUEUE) fail(`At most ${MAX_QUEUE} operations can be queued.`)
  if (!/^[A-Z]$/.test(state.systemLetter)) fail('Unknown Windows drive letter.')
  const ctx: Ctx = { state: structuredClone(state), steps: [], warnings: [] }
  ops.forEach((op, i) => {
    if (!op || typeof op !== 'object' || Array.isArray(op)) fail(`Operation ${i + 1} is not an object.`)
    try {
      apply(ctx, op as Record<string, unknown>)
    } catch (e) {
      if (e instanceof PlanError) throw new PlanError(`Operation ${i + 1} (${describe(op)}): ${e.message}`)
      throw e
    }
  })
  const destructiveDisks = [...new Set(ctx.steps.filter((s) => s.destructive).map((s) => s.disk))].sort((a, b) => a - b)
  return { steps: ctx.steps, warnings: [...new Set(ctx.warnings)], destructive: destructiveDisks.length > 0, destructiveDisks, state: ctx.state }
}

/** Plans a single operation. */
export function plan(op: unknown, state: LayoutState): Plan {
  return planQueue([op], state)
}
