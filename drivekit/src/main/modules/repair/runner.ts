// Runs one repair job in its own worker thread, so a hostile file can freeze or exhaust only that
// worker. The worker's JS heap is capped; it is terminated when the job is cancelled.

import { Worker } from 'node:worker_threads'
import type { Job, JobMessage } from './jobs'
import type { RunProgress } from './protocol'
import workerPath from './worker-path'

/** JS heap limit of one repair worker (file buffers live outside it; the PDF text and parsing state inside). */
export const WORKER_HEAP_MB = 1536

export interface RunningJob<T> {
  result: Promise<T>
  /** Stops the worker; `result` then rejects with "Cancelled". */
  cancel(): void
}

export function startJob<T>(job: Job, onProgress: (p: RunProgress) => void): RunningJob<T> {
  const worker = new Worker(workerPath, { workerData: job, resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB } })
  let settled = false
  let cancelled = false
  const result = new Promise<T>((resolve, reject) => {
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      fn()
    }
    worker.on('message', (m: JobMessage) => {
      if (settled) return
      if (m.type === 'progress') onProgress(m.progress)
      else if (m.type === 'done') finish(() => resolve(m.value as T))
      else finish(() => reject(new Error(m.message)))
    })
    worker.on('error', (e: NodeJS.ErrnoException) => {
      finish(() =>
        reject(
          new Error(
            e.code === 'ERR_WORKER_OUT_OF_MEMORY'
              ? 'Checking the file needed more memory than DriveKit allows (the file may be damaged in a way that makes it look enormous)'
              : `The repair worker failed: ${e.message}`
          )
        )
      )
    })
    worker.on('exit', (code) => {
      finish(() => reject(new Error(cancelled ? 'Cancelled' : `The repair worker stopped unexpectedly (exit code ${code})`)))
    })
  })
  return {
    result,
    cancel: () => {
      cancelled = true
      void worker.terminate()
    }
  }
}
