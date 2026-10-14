/**
 * Doctor, backup and diagnostics: the plain data shapes the main process and the
 * Doctor page share. No runtime code except constants, so the renderer bundle stays
 * free of Node modules.
 */

export type CheckStatus = 'pass' | 'warn' | 'fail'
export type CheckGroup = 'helper' | 'audio' | 'bypass' | 'overlay' | 'data' | 'system' | 'game-ready' // extras: 'game-ready'

export const CHECK_GROUP_LABELS: Record<CheckGroup, string> = {
  helper: 'Admin helper',
  audio: 'Microphone and sound',
  bypass: 'Bypass (Zapret)',
  overlay: 'Overlay and hotkeys',
  data: 'Saved data',
  system: 'Windows and disk',
  'game-ready': 'Game readiness' // extras
}

export interface DoctorCheck {
  /** Stable id (used by tests and by the page as a key). */
  id: string
  group: CheckGroup
  title: string
  status: CheckStatus
  /** What was read and what it said, in plain words. */
  detail: string
  /** What to do about it, or null when there is nothing to do. */
  todo: string | null
}

export interface DoctorReport {
  /** ISO time the checks ran. */
  at: string
  appVersion: string
  safeMode: boolean
  checks: DoctorCheck[]
  counts: Record<CheckStatus, number>
  /** A restore is staged and waits for the next start. */
  restoreStaged: boolean
}

// ---- backup / restore --------------------------------------------------------

export const BACKUP_EXTENSION = '.gcc-backup.json'

export interface BackupExportResult {
  path: string
  /** Names of the files written into the backup. */
  files: string[]
  /** Files that did not exist yet (nothing saved on that page) and so are not in the backup. */
  absent: string[]
  bytes: number
}

export type RestoreChange = 'added' | 'replaced' | 'identical'

export interface RestoreFilePreview {
  name: string
  label: string
  change: RestoreChange
  /** What the file in the backup holds (counts), for the "after" side. */
  after: string[]
  /** What the file on this PC holds now; empty when it does not exist or cannot be read. */
  before: string[]
  /** Version number inside the file. */
  version: number
  /** Why the current file is not summarised, when it could not be read. */
  beforeNote: string | null
}

export interface RestorePreview {
  /** Pass this back to apply the restore. Only the latest preview can be applied. */
  id: string
  sourcePath: string
  /** The app version and the time the backup was made. */
  backupAppVersion: string
  backupCreatedAt: string
  files: RestoreFilePreview[]
  /** Files the app has that the backup does not: left exactly as they are. */
  untouched: string[]
  /** Nothing would change (every file is identical). */
  nothingToDo: boolean
}

export interface BackupRestoreResult {
  /** The files that will be replaced at the next start. */
  files: string[]
  /** True when the app restarts by itself now; false when you have to restart it (safe mode). */
  restarting: boolean
  message: string
}

// ---- diagnostics ---------------------------------------------------------------

export interface DiagnosticsResult {
  path: string
  lines: number
  /** Which kinds of text were masked, so the page can say what happened. */
  masked: string[]
}
