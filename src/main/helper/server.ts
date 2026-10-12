/**
 * Helper side of the pipe. One client, authenticated by the per-session
 * token, may send commands from the fixed list. Command handling is injected
 * (real handlers in handlers.ts, fakes in tests).
 */
import net from 'node:net'
import crypto from 'node:crypto'
import {
  clientMessageSchema,
  encodeMessage,
  helperCommandSchema,
  LineSplitter,
  type HelperCommand,
  type HelperEvent,
  type ServerMessage
} from './protocol'

export interface HelperServerOptions {
  pipePath: string
  token: string
  handle: (command: HelperCommand) => Promise<unknown>
  /** Called when the authenticated client disconnects. */
  onClientGone: () => void
  authTimeoutMs?: number
}

export interface HelperServer {
  server: net.Server
  /** Send an event to the authenticated client (dropped if none is connected). */
  emit(event: HelperEvent): void
  close(): Promise<void>
}

export function tokensEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb)
}

export function startHelperServer(opts: HelperServerOptions): Promise<HelperServer> {
  let client: net.Socket | null = null
  let hadClient = false

  const send = (socket: net.Socket, msg: ServerMessage): void => {
    if (!socket.destroyed) socket.write(encodeMessage(msg))
  }

  const server = net.createServer((socket) => {
    socket.setEncoding('utf8')
    let authed = false
    const splitter = new LineSplitter()
    const authTimer = setTimeout(() => {
      if (!authed) socket.destroy()
    }, opts.authTimeoutMs ?? 5000)

    socket.on('data', (chunk: string) => {
      let lines: string[]
      try {
        lines = splitter.feed(chunk)
      } catch {
        socket.destroy()
        return
      }
      for (const line of lines) {
        let parsedJson: unknown
        try {
          parsedJson = JSON.parse(line)
        } catch {
          socket.destroy()
          return
        }
        const msg = clientMessageSchema.safeParse(parsedJson)
        if (!msg.success) {
          socket.destroy()
          return
        }
        if (!authed) {
          if (msg.data.kind !== 'auth' || client !== null || hadClient || !tokensEqual(msg.data.token, opts.token)) {
            socket.destroy()
            return
          }
          authed = true
          hadClient = true
          client = socket
          clearTimeout(authTimer)
          send(socket, { kind: 'auth-ok' })
          continue
        }
        if (msg.data.kind !== 'request') {
          socket.destroy()
          return
        }
        const { id } = msg.data
        const command = helperCommandSchema.safeParse(msg.data.command)
        if (!command.success) {
          send(socket, { kind: 'response', id, ok: false, error: `rejected command: ${command.error.issues[0]?.message ?? 'invalid'}` })
          continue
        }
        opts.handle(command.data).then(
          (result) => send(socket, { kind: 'response', id, ok: true, result: result ?? {} }),
          (err: unknown) => send(socket, { kind: 'response', id, ok: false, error: err instanceof Error ? err.message : String(err) })
        )
      }
    })

    socket.on('close', () => {
      clearTimeout(authTimer)
      if (client === socket) {
        client = null
        opts.onClientGone()
      }
    })
    socket.on('error', () => socket.destroy())
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(opts.pipePath, () => {
      server.off('error', reject)
      resolve({
        server,
        emit(event) {
          if (client) send(client, { kind: 'event', event })
        },
        close() {
          return new Promise((res) => {
            client?.destroy()
            server.close(() => res())
          })
        }
      })
    })
  })
}
