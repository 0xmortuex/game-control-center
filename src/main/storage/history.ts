/**
 * storage-history.json: compact totals per scan, so "what changed since the last scan" can be
 * answered. Own version, validated; at most MAX_HISTORY scans; category and file-type totals only,
 * never a file or folder name.
 */
import {
  createDefaultStorageHistory,
  MAX_HISTORY,
  STORAGE_HISTORY_FILE,
  STORAGE_HISTORY_VERSION,
  storageHistorySchema,
  type HistoryRecord,
  type StorageHistoryFile
} from '../../shared/storage-chat'
import { VersionedStore, type VersionedFileSpec } from '../versioned-store'

export const STORAGE_HISTORY_SPEC: VersionedFileSpec<StorageHistoryFile> = {
  label: STORAGE_HISTORY_FILE,
  version: STORAGE_HISTORY_VERSION,
  schema: storageHistorySchema,
  migrations: {},
  createDefault: createDefaultStorageHistory
}

export class StorageHistory {
  private readonly store: VersionedStore<StorageHistoryFile>

  constructor(filePath: string) {
    this.store = VersionedStore.open(filePath, STORAGE_HISTORY_SPEC)
  }

  /** Why the file cannot be changed (it could not be understood), or null. */
  get loadError(): string | null {
    return this.store.loadError
  }

  all(): readonly HistoryRecord[] {
    return this.store.get().scans
  }

  /** Scans of the same folder or drive, oldest first. */
  forRoot(rootKey: string): HistoryRecord[] {
    return this.store.get().scans.filter((s) => s.rootKey === rootKey)
  }

  /** Adds a scan; the oldest are dropped beyond MAX_HISTORY. Raises when the file is unusable. */
  append(rec: HistoryRecord): void {
    this.store.update((f) => ({ ...f, scans: [...f.scans, rec].slice(-MAX_HISTORY) }))
  }
}
