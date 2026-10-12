/**
 * Helper side of the pipe: the elevated helper is the CLIENT. The app created
 * the pipe; the helper connects (retrying briefly), sends the token first,
 * waits for the app's "auth-ok", then answers requests from the fixed list.
 * It ends when the app says "bye" or the connection drops.
 */
import net from 'node:net'
import {
  appMessageSchema,
  encodeMessage,
  helperCommandSchema,
  LineSplitter,
  type HelperCommand,
  type HelperEvent,
  type HelperMessage
} from '../main/helper/protocol'

export interface AppLinkOptions {
  pipePath: string
  token: string
  handle: (command: HelperCommand) => Promise<unknown>
  log: (line: string) => void
  /** Give up connecting after this long (the app waits longer than this). */
  connectTimeoutMs?: number
  retryDelayMs?: number
  /** How long to wait for "auth-ok" after sending the token. */
  authTimeoutMs?: number
}

export interface AppLink {
  emit(event: HelperEvent): void
  /** Resolves with the reason once the connection has ended. */
  closed: Promise<string>
  close(): void
}

function attempt(pipePath: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(pipePath)
    socket.once('connect', () => {
      socket.off('error', reject)
      resolve(socket)
    })
    socket.once('error', reject)
  })
}

/** Connect to the app's pipe and authenticate. Rejects after connectTimeoutMs without a working connection. */
export async function connectToApp(opts: AppLinkOptions): Promise<AppLink> {
  const deadline = Date.now() + (opts.connectTimeoutMs ?? 15000)
  const retryDelay = opts.retryDelayMs ?? 200
  let tries = 0
  for (;;) {
    tries++
    try {
      const socket = await attempt(opts.pipePath)
      opts.log(`pipe connect attempt ${tries}: connected`)
      const link = await authenticate(socket, opts)
      opts.log('authenticated with the app')
      return link
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? (err as Error).message
      opts.log(`pipe connect attempt ${tries}: failed (${code}): ${(err as Error).message}`)
      if (Date.now() >= deadline) {
        throw new Error(`could not connect to the app's pipe after ${tries} attempts (last error: ${code})`, { cause: err })
      }
      await new Promise((r) => setTimeout(r, retryDelay))
    }
  }
}

function authenticate(socket: net.Socket, opts: AppLinkOptions): Promise<AppLink> {
  socket.setEncoding('utf8')
  const splitter = new LineSplitter()
  let authed = false
  let resolveClosed: (reason: string) => void = () => undefined
  const closed = new Promise<string>((r) => {
    resolveClosed = r
  })
  let endReason = 'connection closed by the app'
  const send = (msg: HelperMessage): void => {
    if (!socket.destroyed) socket.write(encodeMessage(msg))
  }
  const link: AppLink = {
    emit: (event) => send({ kind: 'event', event }),
    closed,
    close: () => socket.destroy()
  }

  return new Promise<AppLink>((resolve, reject) => {
    const authTimer = setTimeout(() => {
      if (!authed) {
        socket.destroy()
        reject(new Error('the app did not confirm the token in time'))
      }
    }, opts.authTimeoutMs ?? 5000)

    send({ kind: 'auth', token: opts.token })

    socket.on('data', (chunk: string) => {
      let lines: string[]
      try {
        lines = splitter.feed(chunk)
      } catch {
        endReason = 'message from the app was too long'
        socket.destroy()
        return
      }
      for (const line of lines) {
        let json: unknown
        try {
          json = JSON.parse(line)
        } catch {
          endReason = 'message from the app was not JSON'
          socket.destroy()
          return
        }
        const msg = appMessageSchema.safeParse(json)
        if (!msg.success) {
          endReason = 'unexpected message from the app'
          socket.destroy()
          return
        }
        if (!authed) {
          if (msg.data.kind !== 'auth-ok') {
            socket.destroy()
            return
          }
          authed = true
          clearTimeout(authTimer)
          resolve(link)
          continue
        }
        if (msg.data.kind === 'bye') {
          endReason = 'the app asked the helper to exit'
          socket.destroy()
          return
        }
        if (msg.data.kind !== 'request') {
          endReason = 'unexpected message from the app'
          socket.destroy()
          return
        }
        const { id } = msg.data
        const command = helperCommandSchema.safeParse(msg.data.command)
        if (!command.success) {
          opts.log('rejected a command outside the allow-list')
          send({ kind: 'response', id, ok: false, error: `rejected command: ${command.error.issues[0]?.message ?? 'invalid'}` })
          continue
        }
        const name = command.data.type
        opts.handle(command.data).then(
          (result) => {
            opts.log(`command ${name}: ok`)
            send({ kind: 'response', id, ok: true, result: result ?? {} })
          },
          (err: unknown) => {
            const text = err instanceof Error ? err.message : String(err)
            opts.log(`command ${name}: failed: ${text}`)
            send({ kind: 'response', id, ok: false, error: text })
          }
        )
      }
    })
    socket.on('error', (err) => {
      endReason = `pipe error (${(err as NodeJS.ErrnoException).code ?? err.message})`
      socket.destroy()
    })
    socket.on('close', () => {
      clearTimeout(authTimer)
      if (!authed) {
        reject(new Error('the app closed the connection (token refused or another helper was accepted first)'))
        return
      }
      resolveClosed(endReason)
    })
  })
}
