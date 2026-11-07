// Starts the clone writer worker and connects to it, following src/main/launcher.ts: a random
// pipe name, a random 256-bit token the worker must present, and a normal UAC prompt.

import { execFile, spawn } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type Server, type Socket } from 'node:net'
import { FrameDecoder } from '../../../shared/frames'
import { psQuote, TOKEN_RE, winQuote } from '../../launcher'
import { WORKER_FLAG } from './worker'

export interface WorkerSpec {
  exe: string
  /** Arguments before the worker flags (the app path when running unpackaged). */
  baseArgs: string[]
  /** Show a UAC prompt (false when DriveKit already runs as administrator). */
  prompt: boolean
  timeoutMs?: number
}

function startElevated(exe: string, args: string[]): Promise<void> {
  const cmd = `Start-Process -FilePath ${psQuote(exe)} -ArgumentList ${psQuote(args.map(winQuote).join(' '))} -Verb RunAs -WindowStyle Hidden`
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { windowsHide: true, timeout: 300000 }, (err, _out, stderr) => {
      if (!err) return resolve()
      if (/cancel/i.test(stderr)) reject(new Error('Administrator permission was declined, so DriveKit cannot write to this disk.'))
      else reject(new Error(`Could not start the clone worker as administrator: ${stderr.trim() || err.message}`))
    })
  })
}

function waitForWorker(server: Server, token: Buffer, timeoutMs: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const others = new Set<Socket>()
    const dropOthers = () => {
      for (const s of others) s.destroy()
      others.clear()
    }
    const timer = setTimeout(() => {
      dropOthers()
      reject(new Error('The clone worker did not connect in time.'))
    }, timeoutMs)
    server.on('connection', (sock) => {
      others.add(sock)
      sock.once('close', () => others.delete(sock))
      const decoder = new FrameDecoder()
      const onData = (chunk: Buffer) => {
        let frames
        try {
          frames = decoder.push(chunk)
        } catch {
          sock.destroy()
          return
        }
        if (!frames.length) return
        sock.off('data', onData)
        const auth = frames[0]!.msg.auth
        const given = typeof auth === 'string' && TOKEN_RE.test(auth) ? Buffer.from(auth, 'hex') : Buffer.alloc(0)
        if (given.length !== token.length || !timingSafeEqual(given, token)) {
          sock.destroy()
          return
        }
        clearTimeout(timer)
        others.delete(sock)
        dropOthers()
        // The worker sends nothing more until it gets its job, so no bytes are lost here.
        resolve(sock)
      }
      sock.on('data', onData)
      sock.on('error', () => sock.destroy())
    })
  })
}

/** Launches the worker and resolves once it has connected and authenticated. */
export async function launchCloneWorker(spec: WorkerSpec): Promise<Socket> {
  const pipe = `\\\\.\\pipe\\drivekit-${randomBytes(12).toString('hex')}`
  const token = randomBytes(32)
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(pipe, () => resolve())
  })
  try {
    const connected = waitForWorker(server, token, spec.timeoutMs ?? (spec.prompt ? 180000 : 30000))
    const args = [...spec.baseArgs, WORKER_FLAG, pipe, token.toString('hex')]
    if (spec.prompt) {
      await startElevated(spec.exe, args)
      return await connected
    }
    const child = spawn(spec.exe, args, { stdio: 'ignore', windowsHide: true })
    const exited = new Promise<never>((_, reject) => {
      child.once('error', (e) => reject(new Error(`Could not start the clone worker: ${e.message}`)))
      child.once('exit', (code) => reject(new Error(`The clone worker exited early (code ${code}).`)))
    })
    return await Promise.race([connected, exited])
  } finally {
    server.close()
  }
}
