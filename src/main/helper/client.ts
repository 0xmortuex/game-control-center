/** App side of the helper pipe. */
import net from 'node:net'
import { EventEmitter } from 'node:events'
import { encodeMessage, LineSplitter, type HelperCommand, type HelperEvent, type HelperResults, type ServerMessage } from './protocol'

interface Pending {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

export class HelperClient extends EventEmitter<{ event: [HelperEvent]; close: [] }> {
  private nextId = 1
  private pending = new Map<number, Pending>()
  private closed = false

  private constructor(private readonly socket: net.Socket) {
    super()
  }

  /** Connect and authenticate. Rejects if the pipe is missing, the token is refused or it takes too long. */
  static connect(pipePath: string, token: string, timeoutMs = 3000): Promise<HelperClient> {
    return new Promise((resolve, reject) => {
      const socket = net.connect(pipePath)
      socket.setEncoding('utf8')
      const splitter = new LineSplitter()
      let client: HelperClient | null = null
      const timer = setTimeout(() => {
        socket.destroy()
        reject(new Error('helper did not answer in time'))
      }, timeoutMs)

      socket.on('connect', () => socket.write(encodeMessage({ kind: 'auth', token })))
      socket.on('data', (chunk: string) => {
        let lines: string[]
        try {
          lines = splitter.feed(chunk)
        } catch (err) {
          socket.destroy(err as Error)
          return
        }
        for (const line of lines) {
          const msg = JSON.parse(line) as ServerMessage
          if (!client) {
            if (msg.kind !== 'auth-ok') {
              socket.destroy()
              clearTimeout(timer)
              reject(new Error('helper refused the connection'))
              return
            }
            clearTimeout(timer)
            client = new HelperClient(socket)
            resolve(client)
            continue
          }
          client.onMessage(msg)
        }
      })
      socket.on('error', (err) => {
        clearTimeout(timer)
        if (!client) reject(err)
      })
      socket.on('close', () => {
        clearTimeout(timer)
        if (!client) {
          reject(new Error('helper closed the connection (token refused or helper busy)'))
          return
        }
        client.onClose()
      })
    })
  }

  isOpen(): boolean {
    return !this.closed
  }

  request<C extends HelperCommand>(command: C, timeoutMs = 20000): Promise<HelperResults[C['type']]> {
    if (this.closed) return Promise.reject(new Error('helper connection is closed'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`helper did not answer "${command.type}" in time`))
      }, timeoutMs)
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer })
      this.socket.write(encodeMessage({ kind: 'request', id, command }))
    })
  }

  close(): void {
    this.socket.end()
    this.socket.destroy()
  }

  private onMessage(msg: ServerMessage): void {
    if (msg.kind === 'event') {
      this.emit('event', msg.event)
      return
    }
    if (msg.kind !== 'response') return
    const p = this.pending.get(msg.id)
    if (!p) return
    this.pending.delete(msg.id)
    clearTimeout(p.timer)
    if (msg.ok) p.resolve(msg.result)
    else p.reject(new Error(`helper: ${msg.error}`))
  }

  private onClose(): void {
    if (this.closed) return
    this.closed = true
    for (const p of this.pending.values()) {
      clearTimeout(p.timer)
      p.reject(new Error('helper connection closed'))
    }
    this.pending.clear()
    this.emit('close')
  }
}
