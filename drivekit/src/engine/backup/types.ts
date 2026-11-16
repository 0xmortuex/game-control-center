// Shared types for the backup engine. Pure data, no Node or Electron imports.

export type BackupMode = 'full' | 'incremental' | 'differential'
export const BACKUP_MODES: readonly BackupMode[] = ['full', 'incremental', 'differential']

export type Weekday = 'MON' | 'TUE' | 'WED' | 'THU' | 'FRI' | 'SAT' | 'SUN'
export const WEEKDAYS: readonly Weekday[] = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN']

export type Schedule =
  | { kind: 'daily'; time: string; mode?: BackupMode }
  | { kind: 'weekly'; days: Weekday[]; time: string; mode?: BackupMode }
  | { kind: 'onlogon'; mode?: BackupMode }

/** What a disk image set backs up: a whole disk or one partition of it. */
export interface ImageSourceSpec {
  disk: number
  /** Partition number on the disk, or null for the whole disk. */
  partition: number | null
  /** Get-Disk UniqueId when the set was created: a run refuses a disk with another ID. */
  uniqueId: string
  /** Shown in the UI, e.g. "Disk 1: Samsung SSD (500 GB) - Partition 2, D:". */
  description: string
}

/** A backup set as stored in dataDir/sets.json. The password is never part of it. */
export interface BackupSetConfig {
  id: string
  name: string
  /** "image": a block-level image of a disk or partition (sources and excludes are empty). Absent: folders. */
  kind?: 'image'
  image?: ImageSourceSpec
  sources: string[]
  destination: string
  mode: BackupMode
  compression: boolean
  encryption: boolean
  excludes: string[]
  /** Keep the last N full backups and the runs that depend on them. 0 keeps everything. */
  retention: number
  schedule: Schedule | null
}

/**
 * Stored as <dest>/<setName>-<id>/set.json. Format 2 is written for new sets; format 1 is still
 * read for unencrypted sets only (format 1 encryption did not authenticate the manifest).
 */
export interface SetHeader {
  format: 1 | 2
  id: string
  name: string
  created: number
  encryption: null | { cipher: 'aes-256-gcm'; kdf: 'scrypt'; N: number; r: number; p: number; salt: string; check: string }
}

export interface ManifestEntry {
  /** "<source key>/<path inside the source>", forward slashes. */
  path: string
  size: number
  mtime: number
  /** sha256 of the original file bytes. */
  sha256: string
  /** Run folder that stores the bytes. */
  run: string
  /** Blob file name inside <run>/blobs/. */
  blob: string
  gz: boolean
  /** sha256 of the stored blob bytes, so blobs can be checked without the password. */
  blobSha256: string
  blobSize: number
}

/** A run's manifest as used in memory. On disk, encrypted sets store it sealed (see store.ts). */
export interface Manifest {
  format: 1 | 2
  setId: string
  runId: string
  mode: BackupMode
  /** The run this one was compared against, or null for a full backup. */
  base: string | null
  startedAt: number
  finishedAt: number
  encrypted: boolean
  sources: { key: string; path: string }[]
  files: ManifestEntry[]
  errors: { path: string; error: string }[]
  skipped: { path: string; reason: string }[]
  notes: string[]
}

export interface RunInfo {
  id: string
  mode: BackupMode
  complete: boolean
  startedAt: number
  finishedAt: number
  base: string | null
  files: number
  totalBytes: number
  stored: number
  storedBytes: number
  errors: number
  /** Set when the run folder has a manifest that could not be read; such a run is not usable. */
  problem: string | null
}

export interface Progress {
  phase: 'scanning' | 'backing up' | 'restoring' | 'verifying' | 'pruning'
  done: number
  total: number
  bytes: number
  current?: string
}

export type ProgressFn = (p: Progress) => void

export interface RunResult {
  runId: string
  mode: BackupMode
  files: number
  totalBytes: number
  stored: number
  storedBytes: number
  errors: { path: string; error: string }[]
  skipped: { path: string; reason: string }[]
  notes: string[]
}

export type ConflictPolicy = 'skip' | 'overwrite' | 'rename'

export interface RestoreResult {
  restored: number
  skipped: number
  renamed: number
  bytes: number
  failed: { path: string; error: string }[]
  folder: string | null
}

export interface VerifyResult {
  runId: string
  checked: number
  /** True when blobs were fully decoded and their content hashes compared. */
  deep: boolean
  damaged: { path: string; run: string; blob: string; problem: string }[]
}

export interface PruneResult {
  deletedRuns: string[]
  keptBlobHolders: string[]
  removedIncomplete: string[]
}
