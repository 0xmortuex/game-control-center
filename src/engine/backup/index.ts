// Public surface of the backup engine (pure Node, no Electron).

export * from './types'
export { getSet, loadSets, newSetId, saveSets, SET_ID_RE, validateSet } from './config'
export { compileExcludes } from './glob'
export { runBackupHeadless, runImageSource, EXIT, type HeadlessDeps, type OpenedImageSource } from './headless'
export {
  exportImageRun,
  IMAGE_BLOCK_SIZE,
  readImageManifest,
  restoreImageRun,
  runImageBackup,
  verifyImageSet,
  type ImageExportResult,
  type ImageManifest,
  type ImageRestoreOptions,
  type ImageRestoreResult,
  type ImageRunOptions,
  type ImageRunResult,
  type ImageSource,
  type ImageSourceInfo,
  type ImageVerifyResult
} from './image'
export { deleteKey, hasKey, loadKey, saveKey } from './keystore'
export { sanitizeName, sanitizeParts } from './paths'
export { pruneSet } from './prune'
export { matchesFilter, MTIME_MAX, MTIME_MIN, restoreRun, verifyRun, type RestoreOptions, type RestoreTarget } from './restore'
export { runBackup, sourceKeys, type RunOptions } from './run'
export {
  BACKUP_FLAG,
  buildCreateTaskArgs,
  buildDeleteTaskArgs,
  buildQueryArgs,
  createTask,
  deleteTask,
  findTaskInQuery,
  queryTask,
  taskCommand,
  taskName,
  type LaunchCommand,
  type SchtasksRunner,
  type TaskStatus
} from './schedule'
export { ensureSetDir, findSetDir, listRuns, openSet, readHeader, readManifest, readRunIndex, resolveKey, unlock as unlockSet, withLock, type RunIndex } from './store'
