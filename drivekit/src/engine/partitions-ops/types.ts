// Data model for the partition planner. Pure types, shared by main and (type-only) the renderer.

export const FILE_SYSTEMS = ['NTFS', 'exFAT', 'FAT32'] as const
export type FileSystemName = (typeof FILE_SYSTEMS)[number]

export interface PartState {
  number: number
  offset: number
  size: number
  /** GPT partition GUID ("{...}"); null on MBR and for partitions only planned so far. */
  guid: string | null
  letter: string | null
  label: string | null
  fileSystem: string | null
  /** Get-Partition Type: Basic, System, Reserved, Recovery, IFS, FAT32, Extended, Logical, Unknown, ... */
  type: string | null
  gptType: string | null
  mbrType: number | null
  isSystem: boolean
  isBoot: boolean
  isActive: boolean
  /** Bytes used on the volume, when Windows reports it. */
  usedBytes: number | null
  /** Get-PartitionSupportedSize limits; null when unknown (needs admin, or stale after a queued change). */
  sizeMin: number | null
  sizeMax: number | null
  /** True for partitions that only exist in the predicted layout. */
  pending?: boolean
}

export interface DiskState {
  number: number
  name: string
  size: number
  /** Get-Disk UniqueId: stable across reboots and re-plugging, unlike the disk number. Null if Windows reports none. */
  uniqueId: string | null
  /** GPT disk GUID ("{...}"), null on MBR/RAW. */
  guid: string | null
  /** MBR disk signature, null on GPT/RAW. */
  signature: number | null
  serialNumber: string | null
  partitionStyle: string
  sectorSize: number
  isSystem: boolean
  isBoot: boolean
  isOffline: boolean
  isReadOnly: boolean
  partitions: PartState[]
  /** Set once a queued op makes the predicted layout of this disk uncertain (e.g. a style conversion). */
  locked?: string
  /** A partition move on this disk that was interrupted and must be resumed before anything else. */
  interruptedMove?: InterruptedMove
}

/** What the move journal (in %ProgramData%\DriveKit\moves) says about an interrupted move. */
export type InterruptedMove =
  | {
      /** The journal's start record is complete: the move may have written to the disk. */
      kind: 'started'
      partGuid: string | null
      from: number
      to: number
      length: number
      /** Last stage that was recorded: 'start' when no chunk was begun yet. */
      stage: 'start' | 'copy' | 'table' | 'done'
      chunksDone: number
      chunks: number
      startedAt: string
    }
  /** The run stopped while writing the journal's first record, before anything was written to the disk. */
  | { kind: 'not-started' }
  /** The journal could not be read; DriveKit cannot tell how far the move got. */
  | { kind: 'unreadable'; error: string }

export interface LayoutState {
  disks: DiskState[]
  /** Drive letter of the running Windows (normally C). */
  systemLetter: string
  /** Letters used by things that are not partitions here (network drives, optical drives, subst). */
  reservedLetters: string[]
}

export type Op =
  | { kind: 'create'; disk: number; offset: number; size: number; fileSystem: FileSystemName; label: string; letter: string | null }
  | { kind: 'delete'; disk: number; partition: number }
  | { kind: 'format'; disk: number; partition: number; fileSystem: FileSystemName; label: string }
  | { kind: 'resize'; disk: number; partition: number; size: number }
  | { kind: 'letter'; disk: number; partition: number; letter: string | null }
  | { kind: 'label'; disk: number; partition: number; label: string }
  | { kind: 'split'; disk: number; partition: number; size: number; fileSystem: FileSystemName; label: string; letter: string | null }
  | { kind: 'merge'; disk: number; partition: number; confirmDataLoss: boolean }
  | { kind: 'convertDisk'; disk: number; to: 'GPT' | 'MBR' }
  | { kind: 'convertNtfs'; disk: number; partition: number }
  | { kind: 'setActive'; disk: number; partition: number }
  | { kind: 'setOnline'; disk: number; online: boolean }
  | { kind: 'move'; disk: number; partition: number; offset: number }
  | { kind: 'resumeMove'; disk: number }

export type OpKind = Op['kind']

/** Which disk a step targets, as checked again inside the elevated script. */
export interface DiskIdentity {
  number: number
  size: number
  uniqueId: string
  guid: string | null
  signature: number | null
  serialNumber: string | null
}

/** Which partition a step targets: GPT GUID (null on MBR or for partitions planned in the same queue) plus offset and size. */
export interface PartIdentity {
  disk: string
  guid: string | null
  offset: number
  size: number
}

export interface Step {
  description: string
  /** Exact PowerShell lines for this step (uses the helper functions from buildScript). */
  script: string
  destructive: boolean
  /** Set on steps that copy a partition's data to a new place: interrupting them can corrupt it. */
  moves?: boolean
  disk: number
  /** Identity of the disk and partition (if any) this step touches. */
  target: { disk: DiskIdentity; partition: PartIdentity | null }
}

export type Segment = { kind: 'partition'; part: PartState } | { kind: 'free'; offset: number; size: number }

export interface DiskLayout {
  disk: DiskState
  segments: Segment[]
}

export interface Plan {
  steps: Step[]
  warnings: string[]
  destructive: boolean
  /** Disks with destructive steps: the user must type each number to confirm. */
  destructiveDisks: number[]
  /** Predicted state after all steps. */
  state: LayoutState
}

export class PlanError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PlanError'
  }
}
