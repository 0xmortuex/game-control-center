// Starts the scan helper as a separate process and connects to it over a named pipe.
//
// The pipe has a random name and the helper must present a random 256-bit token before the app
// accepts it. For raw disks the helper is started elevated with a normal UAC prompt; the app
// itself never runs as administrator.

import { execFile, spawn } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type Server, type Socket } from 'node:net'
import { HelperClient } from '../shared/client'
import { FrameDecoder } from '../shared/frames'

export interface LaunchSpec {
  exe: string
  /** Arguments placed before the helper flags (the app path when running unpackaged). */
  baseArgs: string[]
  elevated: boolean
  timeoutMs?: number
}

export const PIPE_RE = /^\\\\\.\\pipe\\drivekit-[0-9a-f]{24}$/
export const TOKEN_RE = /^[0-9a-f]{64}$/

/** Quotes one argument for a Windows command line (CommandLineToArgvW rules). */
export function winQuote(a: string): string {
  if (a && !/[\s"]/.test(a)) return a
  return '"' + a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"'
}

export function psQuote(s: string): string {
  return `'${s.replace(/'/g, "''")}'`
}

function startElevated(exe: string, args: string[]): Promise<void> {
  const cmd = `Start-Process -FilePath ${psQuote(exe)} -ArgumentList ${psQuote(args.map(winQuote).join(' '))} -Verb RunAs -WindowStyle Hidden`
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { windowsHide: true, timeout: 300000 }, (err, _out, stderr) => {
      if (!err) return resolve()
      if (/cancel/i.test(stderr)) reject(new Error('Administrator permission was declined, so DriveKit cannot read this disk.'))
      else reject(new Error(`Could not start the scan helper as administrator: ${stderr.trim() || err.message}`))
    })
  })
}

function waitForHelper(server: Server, token: Buffer, timeoutMs: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const others = new Set<Socket>()
    const dropOthers = () => {
      for (const s of others) s.destroy()
      others.clear()
    }
    const timer = setTimeout(() => {
      dropOthers()
      reject(new Error('The scan helper did not connect in time.'))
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
        resolve(sock)
      }
      sock.on('data', onData)
      sock.on('error', () => sock.destroy())
    })
  })
}

export async function launchHelper(spec: LaunchSpec): Promise<HelperClient> {
  const pipe = `\\\\.\\pipe\\drivekit-${randomBytes(12).toString('hex')}`
  const token = randomBytes(32)
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(pipe, () => resolve())
  })
  try {
    const connected = waitForHelper(server, token, spec.timeoutMs ?? (spec.elevated ? 180000 : 30000))
    const args = [...spec.baseArgs, '--drivekit-helper', pipe, token.toString('hex'), ...(spec.elevated ? ['--raw-only'] : [])]
    if (spec.elevated) {
      await startElevated(spec.exe, args)
      return new HelperClient(await connected)
    }
    const child = spawn(spec.exe, args, { stdio: 'ignore', windowsHide: true })
    const exited = new Promise<never>((_, reject) => {
      child.once('error', (e) => reject(new Error(`Could not start the scan helper: ${e.message}`)))
      child.once('exit', (code) => reject(new Error(`The scan helper exited early (code ${code}).`)))
    })
    return new HelperClient(await Promise.race([connected, exited]))
  } finally {
    server.close()
  }
}
