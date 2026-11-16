// App side of a clone job: the one-job-at-a-time gate and the conversation with an authenticated
// writer worker. No Electron imports, so both can be tested with in-process streams.

import type { Duplex } from 'node:stream'
import type { CloneProgress } from '../../../engine/clone/clone'
import { encodeFrame, FrameDecoder } from '../../../shared/frames'
import type { JobResult } from './job'
import { JobError, type CloneJob } from './protocol'

/** Thrown when the user cancelled before the worker received the job: nothing was sent or changed. */
export class CancelledBeforeStart extends Error {
  constructor() {
    super('Cancelled before the job started. Nothing was changed.')
  }
}

/**
 * Lets one clone job run at a time. enter() is synchronous, so a second clone:start that arrives
 * while the first is still planning (awaiting) is refused instead of racing it.
 */
export class JobGate {
  private busy = false

  /** Takes the gate or throws. Call the returned function exactly once, on every path, to free it. */
  enter(): () => void {
    if (this.busy) throw new JobError('A clone job is already running')
    this.busy = true
    let released = false
    return () => {
      if (released) return
      released = true
      this.busy = false
    }
  }

  get isBusy(): boolean {
    return this.busy
  }
}

export interface WorkerHandlers {
  onProgress(p: CloneProgress): void
  onLog(message: string): void
  /** True once the user pressed Cancel. Checked right before the job would be sent. */
  isCancelled(): boolean
}

/**
 * Sends the job to an authenticated worker and waits for its result. If the user already cancelled
 * (for example during the UAC prompt) the job is never sent: the connection is closed, the worker
 * exits without touching any disk, and this rejects with CancelledBeforeStart.
 * Returns the result promise and a cancel() that forwards a cancel to the worker.
 */
export function driveWorker(conn: Duplex, job: CloneJob, h: WorkerHandlers): { done: Promise<JobResult>; cancel(): void } {
  const cancel = () => {
    if (!conn.destroyed && conn.writable) conn.write(encodeFrame({ cancel: true }))
  }
  if (h.isCancelled()) {
    conn.destroy()
    return { done: Promise.reject(new CancelledBeforeStart()), cancel: () => {} }
  }
  const done = new Promise<JobResult>((resolve, reject) => {
    const dec = new FrameDecoder()
    let finished = false
    let sockError: Error | null = null
    conn.on('data', (chunk: Buffer) => {
      let frames
      try {
        frames = dec.push(chunk)
      } catch (e) {
        sockError = e as Error
        conn.destroy()
        return
      }
      for (const { msg } of frames) {
        if (msg.event === 'progress') h.onProgress(msg as unknown as CloneProgress)
        else if (msg.event === 'log') h.onLog(String(msg.message))
        else if (msg.event === 'done') {
          finished = true
          if (msg.ok === true) resolve(msg.result as JobResult)
          else reject(new Error(String(msg.error)))
        }
      }
    })
    conn.on('error', (e) => (sockError = e))
    conn.on('close', () => {
      if (finished) return
      const why = sockError ? `: ${sockError.message}` : ''
      reject(new Error(`The clone worker stopped before finishing${why}. The target disk may be offline or partly written; check it in Disk Management.`))
    })
    conn.write(encodeFrame({ job }))
  })
  return { done, cancel }
}
