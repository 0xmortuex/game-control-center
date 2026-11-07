// Starts the clone writer worker and connects to it, following src/main/launcher.ts: a random
// pipe name, a random 256-bit token the worker must present, and a normal UAC prompt. After the
// worker's { auth: token, nonce } the app answers { authOk: HMAC(token, nonce) } so the worker knows
// it is talking to a pipe server that knows the token (see authProof in protocol.ts).

import { execFile, spawn } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type Server, type Socket } from 'node:net'
import { encodeFrame, FrameDecoder } from '../../../shared/frames'
import { UAC_DECLINED } from '../../elevated'
import { psQuote, TOKEN_RE, winQuote } from '../../launcher'
import { authProof, HEX64_RE } from './protocol'
import { WORKER_FLAG } from './worker'

export interface WorkerSpec {
  exe: string
  /** Arguments before the worker flags (the app path when running unpackaged). */
  baseArgs: string[]
  /** Show a UAC prompt (false when DriveKit already runs as administrator). */
  prompt: boolean
  timeoutMs?: number
}

/**
 * PowerShell that starts the worker elevated. A declined UAC prompt is detected by its Win32 error
 * code (ERROR_CANCELLED, 1223), not by message text, which is translated on non-English Windows.
 */
export function buildWorkerLauncher(exe: string, args: string[]): string {
  return [
    `try {`,
    `  Start-Process -FilePath ${psQuote(exe)} -ArgumentList ${psQuote(args.map(winQuote).join(' '))} -Verb RunAs -WindowStyle Hidden | Out-Null`,
    `} catch {`,
    `  $e = $_.Exception`,
    `  while ($e) { if ($e -is [ComponentModel.Win32Exception] -and $e.NativeErrorCode -eq ${UAC_DECLINED}) { exit ${UAC_DECLINED} }; $e = $e.InnerException }`,
    `  [Console]::Error.WriteLine($_.Exception.Message)`,
    `  exit 1`,
    `}`,
    `exit 0`
  ].join('\r\n')
}

function startElevated(exe: string, args: string[]): Promise<void> {
  const encoded = Buffer.from(buildWorkerLauncher(exe, args), 'utf16le').toString('base64')
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { windowsHide: true, timeout: 300000 }, (err, _out, stderr) => {
      if (!err) return resolve()
      // execFile puts the child's exit code on err.code (a number) when the process exits non-zero.
      if ((err as { code?: unknown }).code === UAC_DECLINED) reject(new Error('Administrator permission was declined, so DriveKit cannot write to this disk.'))
      else reject(new Error(`Could not start the clone worker as administrator: ${stderr.trim() || err.message}`))
    })
  })
}

/** Checks the worker's first frame; returns the authOk answer to send, or null to drop the connection. */
export function answerWorkerAuth(msg: Record<string, unknown>, token: Buffer): string | null {
  const auth = msg.auth
  const given = typeof auth === 'string' && TOKEN_RE.test(auth) ? Buffer.from(auth, 'hex') : Buffer.alloc(0)
  if (given.length !== token.length || !timingSafeEqual(given, token)) return null
  if (typeof msg.nonce !== 'string' || !HEX64_RE.test(msg.nonce)) return null
  return authProof(token.toString('hex'), msg.nonce)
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
        const proof = answerWorkerAuth(frames[0]!.msg, token)
        if (proof === null) {
          sock.destroy()
          return
        }
        clearTimeout(timer)
        others.delete(sock)
        dropOthers()
        sock.write(encodeFrame({ authOk: proof }))
        // The worker sends nothing more until it gets its job, so no bytes are lost here.
        resolve(sock)
      }
      sock.on('data', onData)
      sock.on('error', () => sock.destroy())
    })
  })
}

/** Launches the worker and resolves once it has connected and both sides have authenticated. */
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
