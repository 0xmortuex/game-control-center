/**
 * The app's end of the helper pipe. The (non-elevated) app creates the named
 * pipe with a random name and waits for the elevated helper to connect. A pipe
 * created by an elevated process cannot be opened by the normal app (EPERM),
 * which is why the roles are this way round.
 *
 * Rules:
 *  - the helper must send {kind:"auth", token} first; the token is compared
 *    in constant time and any other first message or a wrong token drops
 *    that connection (the pipe keeps waiting for the real helper);
 *  - exactly ONE helper is accepted: on success the server stops listening
 *    and every other pending connection is dropped;
 *  - unauthenticated connections have a short time limit and a small cap.
 */
import net from 'node:net'
import crypto from 'node:crypto'
import { HelperClient } from './client'
import { encodeMessage, helperMessageSchema, LineSplitter } from './protocol'

export interface HelperListenerOptions {
  pipePath: string
  token: string
  authTimeoutMs?: number
  /** Most unauthenticated connections held at once. */
  maxPending?: number
  log?: (line: string) => void
}

export interface HelperListener {
  /** Resolves with the authenticated helper (the only one ever accepted); rejects if closed first. */
  helper: Promise<HelperClient>
  /** Stop listening and drop anything not yet authenticated. Does not close an accepted helper. */
  close(): Promise<void>
}

export function tokensEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb)
}

/** Resolves once the pipe exists, so the task can be started after it. */
export function listenForHelper(opts: HelperListenerOptions): Promise<HelperListener> {
  const log = opts.log ?? ((): void => undefined)
  const pendingSockets = new Set<net.Socket>()
  let accepted = false
  let closed = false
  let rejectHelper: (err: Error) => void = () => undefined
  let resolveHelper: (c: HelperClient) => void = () => undefined
  const helper = new Promise<HelperClient>((resolve, reject) => {
    resolveHelper = resolve
    rejectHelper = reject
  })
  helper.catch(() => undefined) // the caller may never look (e.g. closed after a timeout)

  /**
   * Stop accepting new connections. The listening handle is closed at once; the
   * close callback of net.Server only fires after every accepted connection has
   * ended, so it is deliberately not awaited.
   */
  const stopListening = (): void => {
    if (server.listening) server.close()
  }

  const server = net.createServer((socket) => {
    socket.setEncoding('utf8')
    if (accepted || closed || pendingSockets.size >= (opts.maxPending ?? 4)) {
      log('refused an extra connection to the helper pipe')
      socket.destroy()
      return
    }
    pendingSockets.add(socket)
    const splitter = new LineSplitter()
    let client: HelperClient | null = null
    const authTimer = setTimeout(() => {
      if (!client) {
        log('dropped a connection that did not authenticate in time')
        socket.destroy()
      }
    }, opts.authTimeoutMs ?? 5000)

    socket.on('data', (chunk: string) => {
      let lines: string[]
      try {
        lines = splitter.feed(chunk)
      } catch {
        log('dropped a connection: message too long')
        socket.destroy()
        return
      }
      for (const line of lines) {
        let json: unknown
        try {
          json = JSON.parse(line)
        } catch {
          log('dropped a connection: not JSON')
          socket.destroy()
          return
        }
        const parsed = helperMessageSchema.safeParse(json)
        if (!parsed.success) {
          log('dropped a connection: unexpected message')
          socket.destroy()
          return
        }
        const msg = parsed.data
        if (!client) {
          if (msg.kind !== 'auth' || accepted || !tokensEqual(msg.token, opts.token)) {
            log('dropped a connection: first message was not the right token')
            socket.destroy()
            return
          }
          accepted = true
          clearTimeout(authTimer)
          client = new HelperClient(socket)
          log('helper connected and authenticated; no longer listening')
          socket.write(encodeMessage({ kind: 'auth-ok' }))
          for (const other of pendingSockets) if (other !== socket) other.destroy()
          pendingSockets.clear()
          stopListening()
          resolveHelper(client)
          continue
        }
        if (msg.kind === 'auth') {
          socket.destroy()
          return
        }
        client.receive(msg)
      }
    })
    socket.on('close', () => {
      clearTimeout(authTimer)
      pendingSockets.delete(socket)
    })
    socket.on('error', () => socket.destroy())
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(opts.pipePath, () => {
      server.off('error', reject)
      server.on('error', (err) => log(`pipe server error: ${err.message}`))
      log('listening for the helper on the app pipe')
      resolve({
        helper,
        close() {
          if (!accepted) {
            closed = true
            for (const s of pendingSockets) s.destroy()
            pendingSockets.clear()
            rejectHelper(new Error('stopped waiting for the helper'))
          }
          stopListening()
          return Promise.resolve()
        }
      })
    })
  })
}
