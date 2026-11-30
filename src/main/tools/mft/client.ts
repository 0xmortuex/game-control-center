/**
 * The app's side of the disk-index scan: asks the elevated helper for one drive's per-folder
 * totals (helper command `space.mft`), collects the events it streams back, and hands over the
 * whole of it. Nothing here reads a disk; the helper does that (helper/handlers.ts).
 */
import type { HelperCommand, HelperEvent, HelperResults } from '../../helper/protocol'
import { t } from '../../i18n'
import type { MftBigFile, MftData, MftDir } from '../../../shared/space-mft'
import { ScanCancelledError } from '../walk'

export interface DiskIndexHelper {
  ensure(): Promise<{ request(command: HelperCommand, timeoutMs?: number): Promise<unknown> }>
  on(event: 'event', listener: (e: HelperEvent) => void): unknown
  off(event: 'event', listener: (e: HelperEvent) => void): unknown
}

export interface DiskIndexOptions {
  signal?: AbortSignal
  onProgress?: (p: { records: number; total: number; files: number }) => void
  /** Called when asking the helper to stop failed (it is already ending, or gone). */
  log?: (line: string) => void
}

export interface DiskIndexResult {
  data: MftData
  /** Records of the file table that were read. */
  records: number
  /** Time the helper spent reading and totalling, without the transfer. */
  helperMs: number
}

/** A whole drive of 4 TB can take minutes on a slow disk; the helper's reply comes when the last event has been sent. */
const REPLY_TIMEOUT_MS = 60 * 60 * 1000

let nextJob = 1

/** Reads one NTFS drive through the helper. Rejects with ScanCancelledError when `signal` aborts, and with the helper's own words when it refuses (no helper set up, not NTFS, ...). */
export async function readDiskIndex(helper: DiskIndexHelper, drive: string, opts: DiskIndexOptions = {}): Promise<DiskIndexResult> {
  const job = nextJob++
  const dirs: MftDir[] = []
  const bigFiles: MftBigFile[] = []
  const onEvent = (e: HelperEvent): void => {
    if (!('job' in e) || e.job !== job) return
    if (e.type === 'space.dirs') for (const d of e.dirs) dirs.push(d)
    else if (e.type === 'space.files') for (const f of e.files) bigFiles.push(f)
    else if (e.type === 'space.progress') opts.onProgress?.({ records: e.records, total: e.total, files: e.files })
  }
  if (opts.signal?.aborted) throw new ScanCancelledError()
  const client = await helper.ensure()
  // Starting the helper can take seconds; a scan that was cancelled meanwhile is not started at all.
  if (opts.signal?.aborted) throw new ScanCancelledError()
  helper.on('event', onEvent)
  const onAbort = (): void => {
    client.request({ type: 'space.cancel', job }, 5000).catch((err: unknown) => opts.log?.(`disk index: the helper could not be told to stop: ${(err as Error).message}`))
  }
  opts.signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const result = (await client.request({ type: 'space.mft', job, drive }, REPLY_TIMEOUT_MS)) as HelperResults['space.mft']
    if (opts.signal?.aborted) throw new ScanCancelledError()
    if (dirs.length !== result.dirs) throw new Error(t('space.indexIncomplete', { got: dirs.length, total: result.dirs }))
    return { data: { dirs, bigFiles }, records: result.records, helperMs: result.elapsedMs }
  } catch (err) {
    if (opts.signal?.aborted) throw new ScanCancelledError()
    throw err
  } finally {
    helper.off('event', onEvent)
    opts.signal?.removeEventListener('abort', onAbort)
  }
}
