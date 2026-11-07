// Entry point of the repair worker thread: one worker runs one job (see runner.ts) and exits.
// electron-vite bundles this file as its own chunk because worker-path.ts imports it with `?modulePath`.

import { parentPort, workerData } from 'node:worker_threads'
import { runJob, type Job, type JobMessage } from './jobs'

const port = parentPort
if (!port) throw new Error('worker.ts must be started as a worker thread')

const post = (m: JobMessage) => port.postMessage(m)

runJob(workerData as Job, (progress) => post({ type: 'progress', progress })).then(
  (value) => post({ type: 'done', value }),
  (e: unknown) => post({ type: 'error', message: e instanceof Error ? e.message : String(e) })
)
