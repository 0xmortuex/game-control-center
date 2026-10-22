/**
 * Types shared by the Tools page (disk cleaner, space viewer, memory, launcher
 * cards). Plain data only: the preload and the renderer import this file, so no
 * zod and no Node here. The main process validates every IPC argument itself
 * (src/main/tools/ipc-schemas.ts).
 */

/** The junk locations the cleaner knows. Nothing outside these is ever scanned or deleted. */
export const CLEAN_CATEGORY_IDS = [
  'user-temp-old',
  'user-temp-recent',
  'windows-temp',
  'inet-cache',
  'thumbnails',
  'wer-user',
  'wer-system',
  'crash-dumps',
  'shader-d3d',
  'shader-nvidia',
  'shader-amd',
  'browser-chrome',
  'browser-edge',
  'browser-firefox',
  'windows-update'
] as const
export type CleanCategoryId = (typeof CLEAN_CATEGORY_IDS)[number]

/**
 * How a clean-up removes files. 'delete' removes them for good (fast); 'recycle' moves them to the
 * Recycle Bin (slow, can be undone). Temp files and caches are regenerable, so 'delete' is the default
 * for them; a category that is not clearly regenerable junk recommends 'recycle'.
 */
export const CLEAN_MODES = ['delete', 'recycle'] as const
export type CleanMode = (typeof CLEAN_MODES)[number]

/** The message of the refusal when a clean-up is started (or a scan is asked for) while one is running. The page recognises it and shows the running state instead of an error. */
export const CLEAN_ALREADY_RUNNING = 'A clean-up is already running.'

export interface CleanCategory {
  id: CleanCategoryId
  label: string
  description: string
  /** An honest extra line, e.g. "rebuilt when games start" or "close the browser first". */
  note: string | null
  /** 'needs-admin': listed read-only; this page cannot delete it. */
  access: 'user' | 'needs-admin'
  selectedByDefault: boolean
  /** What the confirmation dialog preselects for this category. */
  recommendedMode: CleanMode
  fileCount: number
  bytes: number
  /** Files of 2 GB or more among them: these are deleted for good, not sent to the Recycle Bin. */
  permanentCount: number
  permanentBytes: number
  /** Folders inside the location that Windows would not let us read. */
  unreadable: number
  /** Files beyond the per-category list limit: counted in neither fileCount nor bytes, never deleted. */
  notListed: number
  /** The folders this category covers (after resolving the real location). */
  roots: string[]
  /** Set when the location was refused or could not be read; the category is then empty and says why. */
  problem: string | null
}

export type RecycleBinInfo = { ok: true; bytes: number; items: number } | { ok: false; error: string }

export interface CleanScanResult {
  scanId: string
  at: number
  categories: CleanCategory[]
  recycleBin: RecycleBinInfo
  /** Files from the own data folder of this app are never offered. */
  excludedOwnFolder: string | null
}

export interface CleanFileRow {
  path: string
  size: number
  mtimeMs: number
}

export interface CleanFileList {
  categoryId: CleanCategoryId
  total: number
  /** The largest files first; `total` says how many exist. */
  files: CleanFileRow[]
}

export interface CleanSkipped {
  path: string
  reason: string
}

export interface CleanResult {
  at: number
  /** What the run was asked to do with the files. */
  mode: CleanMode
  /** The run was stopped by the person: files not looked at yet were left alone. */
  cancelled: boolean
  /** Files of the list that were not looked at because the run was stopped (0 when it ran to the end). */
  leftCount: number
  removedCount: number
  removedBytes: number
  /** Files moved to the Recycle Bin. */
  trashedCount: number
  /** Files of 2 GB or more (or when Windows would not trash them), deleted for good. */
  permanentCount: number
  /** Part of permanentCount: smaller files Windows would not move to the Recycle Bin, deleted for good instead. */
  fallbackCount: number
  skippedCount: number
  /** Safe mode with a fixture folder: files were deleted directly, nothing went to the real Recycle Bin. */
  directInSafeMode: boolean
  /** The first skipped files, with the reason (in use, no permission ...). */
  skipped: CleanSkipped[]
}

export interface CleanLogEntry {
  at: number
  categories: CleanCategoryId[]
  removedCount: number
  removedBytes: number
  trashedCount: number
  permanentCount: number
  skippedCount: number
}

export type FileTypeId = 'video' | 'audio' | 'image' | 'archive' | 'document' | 'code' | 'program' | 'disc' | 'other'
export const FILE_TYPE_IDS: readonly FileTypeId[] = ['video', 'audio', 'image', 'archive', 'document', 'code', 'program', 'disc', 'other']
export const FILE_TYPE_LABELS: Record<FileTypeId, string> = {
  video: 'Video',
  audio: 'Audio',
  image: 'Images',
  archive: 'Archives',
  document: 'Documents',
  code: 'Code and data',
  program: 'Programs and libraries',
  disc: 'Disc images and virtual disks',
  other: 'Other'
}

export interface SpaceDrive {
  path: string
  totalBytes: number
  freeBytes: number
}

/** What the viewer is told about one folder or file. */
export interface SpaceNode {
  id: number
  name: string
  path: string
  kind: 'dir' | 'file' | 'small-files' | 'unreadable'
  size: number
  files: number
  /** Share of the parent's size, 0..100. */
  percent: number
  type: FileTypeId
  /** How many entries this folder lists (for the drill-down arrow). */
  childCount: number
}

export interface SpaceSummary {
  rootId: number
  root: SpaceNode
  scannedFiles: number
  scannedDirs: number
  /** Junctions and symbolic links, not followed. */
  skippedLinks: number
  /** Folders Windows would not let us read (counted, never fatal). */
  unreadableDirs: number
  unreadableSample: string[]
  elapsedMs: number
  /** `disk-index`: read from the disk's own file table (the admin helper), which also counts what Windows hides from a folder walk. */
  method: 'walk' | 'disk-index'
  /** Why the disk index was not used (shown with the walk's result), or null. */
  diskIndexNote: string | null
}

export interface SpaceView {
  node: SpaceNode
  /** From the scanned folder down to this one. */
  trail: { id: number; name: string }[]
  children: SpaceNode[]
  /** Bytes per file type inside this folder. */
  typeBytes: Record<FileTypeId, number>
}

export interface LargestFile {
  id: number
  name: string
  path: string
  size: number
  type: FileTypeId
}

export interface MemoryProcess {
  pid: number
  name: string
  /** null when Windows will not let a normal user read it. */
  workingSetBytes: number | null
  /** Private bytes (commit charge of the process), null when Windows will not tell. */
  privateBytes: number | null
  /** Why this process cannot be trimmed from here; null means it can be selected. */
  protectedReason: string | null
}

export interface MemorySnapshot {
  at: number
  totalBytes: number
  availableBytes: number
  committedBytes: number
  commitLimitBytes: number
  /** System file cache (standby and modified pages Windows keeps for reuse). */
  cacheBytes: number
  processCount: number
  /** The biggest processes by working set; `processCount` says how many exist. */
  processes: MemoryProcess[]
}

export interface TrimRequestItem {
  pid: number
  name: string
}

export interface TrimItemResult {
  pid: number
  name: string
  ok: boolean
  beforeBytes: number
  afterBytes: number
  error: string | null
}

export interface TrimResult {
  at: number
  freedBytes: number
  items: TrimItemResult[]
}

export const LAUNCHER_IDS = ['wise-disk-cleaner', 'wiztree', 'wise-memory-optimizer'] as const
export type LauncherId = (typeof LAUNCHER_IDS)[number]

export interface LauncherInfo {
  id: LauncherId
  name: string
  vendor: string
  what: string
  installed: boolean
  path: string | null
  /** Where the exe was found. */
  source: 'fixed-path' | 'registry' | 'start-menu' | null
}

export interface ToolsProgress {
  job: 'clean-scan' | 'clean-run' | 'space-scan'
  done: number
  bytes: number
  label: string
  /** clean-run only: how many files the run will go through, and their size, known from the scan. */
  total?: number
  totalBytes?: number
  /** clean-run only: when the run started (ms since the epoch). */
  startedAt?: number
}

/** What a page that was opened (or re-opened) mid-run needs to show the running state. */
export interface CleanState {
  running: boolean
  /** Cancel was pressed; the run stops after the files in flight. */
  cancelling: boolean
  startedAt: number
  done: number
  bytes: number
  total: number
  totalBytes: number
  /** The folder being worked on. */
  label: string
  mode: CleanMode | null
  /** The result of the last run since the app started (so a page that was away still sees how it ended). */
  result: CleanResult | null
}

/** Rows used by the treemap. Pure geometry, shared so both the tests and the renderer use one algorithm. */
export interface TreemapInput {
  id: number
  value: number
}
export interface TreemapRect {
  id: number
  x: number
  y: number
  w: number
  h: number
}
