// Entry point of the elevated clone *writer worker*. Unlike the read-only scan helper, this
// process writes to raw disks, so it does exactly one thing: it receives ONE validated, confirmed
// job over a mutually authenticated pipe, runs it, streams progress and exits. It only runs jobs
// whose target is a raw disk or partition; jobs that write files run in the non-elevated app.
//
// Handshake: the worker sends { auth: token, nonce } (fresh random nonce); the app must answer
// { authOk: HMAC-SHA256(token, nonce) } before anything else, or the worker exits without running
// anything. See authProof in protocol.ts for what this does and does not protect against.
//
// argv contract (the integrator adds this branch to src/main/index.ts):
//   <exe> [appPath] --drivekit-clone-worker <pipe> <token>
//     pipe:  \\.\pipe\drivekit-<24 hex>   (matches PIPE_RE in src/main/launcher.ts)
//     token: 64 hex chars                 (matches TOKEN_RE), sent back as the first frame { auth, nonce }
//   in index.ts:
//     if (process.argv.includes('--drivekit-clone-worker')) {
//       app.disableHardwareAcceleration()
//       runCloneWorker(process.argv, (code) => app.exit(code))
//     }
//   Exit codes: 0 job finished (or was cancelled), 1 job failed or pipe error, 2 bad arguments.

import { randomBytes } from 'node:crypto'
import { connect } from 'node:net'
import type { Duplex } from 'node:stream'
import { encodeFrame, FrameDecoder, type Frame } from '../../../shared/frames'
import { PIPE_RE, TOKEN_RE } from '../../launcher'
import { runJob } from './job'
import { checkAuthProof } from './protocol'
import { windowsDeps, type JobDeps } from './winops'

export const WORKER_FLAG = '--drivekit-clone-worker'

/**
 * Serves one job on a stream whose peer has been sent { auth: token, nonce }. The first frame must
 * be the app's { authOk } proof for that nonce; anything else ends the worker (exit 1) with nothing
 * run. Resolves with the process exit code.
 */
export function serveCloneJob(stream: Duplex, deps: JobDeps, auth: { token: string; nonce: string }): Promise<number> {
  return new Promise((resolve) => {
    const decoder = new FrameDecoder()
    const ctrl = new AbortController()
    let authed = false
    let started = false
    let finished = false
    const send = (msg: object) => {
      if (!stream.destroyed && stream.writable) stream.write(encodeFrame(msg))
    }
    const finish = (code: number, msg?: object) => {
      if (finished) return
      finished = true
      if (msg) send(msg)
      if (stream.destroyed || !stream.writable) resolve(code)
      else stream.end(() => resolve(code))
    }
    let lastProgress = 0
    const onFrame = (f: Frame) => {
      if (finished) return
      if (!authed) {
        // Say nothing to an unauthenticated peer: just stop.
        if (checkAuthProof(f.msg.authOk, auth.token, auth.nonce)) authed = true
        else finish(1)
        return
      }
      if (f.msg.cancel === true) {
        ctrl.abort()
        return
      }
      if (!('job' in f.msg)) return send({ event: 'log', message: 'Ignored an unknown message' })
      if (started) return send({ event: 'log', message: 'Ignored a second job: the worker runs one job and exits' })
      started = true
      runJob(
        f.msg.job,
        deps,
        {
          signal: ctrl.signal,
          progress: (p) => {
            const now = Date.now()
            if (now - lastProgress < 200 && p.done < p.total && p.done > 0) return
            lastProgress = now
            send({ event: 'progress', phase: p.phase, done: p.done, total: p.total })
          },
          log: (message) => send({ event: 'log', message })
        },
        { worker: true }
      ).then(
        (result) => finish(0, { event: 'done', ok: true, result }),
        (e: unknown) => finish(1, { event: 'done', ok: false, error: (e as Error).message })
      )
    }
    stream.on('data', (chunk: Buffer) => {
      let frames: Frame[]
      try {
        frames = decoder.push(chunk)
      } catch (e) {
        // A garbled pipe cannot be trusted to carry a cancel: stop the job.
        ctrl.abort()
        send({ event: 'log', message: `Bad frame from the app: ${(e as Error).message}` })
        if (!started) finish(1)
        return
      }
      for (const f of frames) onFrame(f)
    })
    stream.on('error', () => ctrl.abort())
    // The app went away: cancel, and let the job release the disk before we exit.
    stream.on('close', () => {
      ctrl.abort()
      if (!started) finish(1)
    })
  })
}

/** Worker process entry: connects to the app's pipe, authenticates, serves one job, exits. */
export function runCloneWorker(argv: string[], exit: (code: number) => void, deps: JobDeps = windowsDeps()): void {
  const i = argv.indexOf(WORKER_FLAG)
  const pipe = i >= 0 ? (argv[i + 1] ?? '') : ''
  const token = i >= 0 ? (argv[i + 2] ?? '') : ''
  if (!PIPE_RE.test(pipe) || !TOKEN_RE.test(token)) {
    process.stderr.write('drivekit clone worker: invalid pipe or token\n')
    exit(2)
    return
  }
  const sock = connect(pipe)
  let connected = false
  sock.once('error', (e) => {
    if (connected) return
    process.stderr.write(`drivekit clone worker: ${e.message}\n`)
    exit(1)
  })
  sock.once('connect', () => {
    connected = true
    const nonce = randomBytes(32).toString('hex')
    sock.write(encodeFrame({ auth: token, nonce }))
    serveCloneJob(sock, deps, { token, nonce }).then((code) => exit(code))
  })
}
