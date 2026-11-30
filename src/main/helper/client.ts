/**
 * App side of an authenticated helper connection. The app owns the pipe
 * (see host.ts); once the helper has proved itself with the token, the socket
 * is wrapped in this class, which sends typed requests and receives results
 * and events. Everything the helper sends is schema-checked first.
 */
import type net from 'node:net'
import { EventEmitter } from 'node:events'
import { encodeMessage, type HelperCommand, type HelperEvent, type HelperMessage, type HelperResults } from './protocol'
import { t } from '../i18n'

interface Pending {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

export class HelperClient extends EventEmitter<{ event: [HelperEvent]; close: [] }> {
  private nextId = 1
  private pending = new Map<number, Pending>()
  private closed = false

  constructor(private readonly socket: net.Socket) {
    super()
    socket.on('close', () => this.onClose())
  }

  isOpen(): boolean {
    return !this.closed
  }

  request<C extends HelperCommand>(command: C, timeoutMs = 20000): Promise<HelperResults[C['type']]> {
    if (this.closed) return Promise.reject(new Error(t('main.helper.closed')))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(t('main.helper.noAnswer', { command: command.type })))
      }, timeoutMs)
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer })
      this.socket.write(encodeMessage({ kind: 'request', id, command }))
    })
  }

  /** Tell the helper to stop what it started and exit, then drop the connection. */
  close(): void {
    if (!this.socket.destroyed) {
      this.socket.end(encodeMessage({ kind: 'bye' }))
      setTimeout(() => this.socket.destroy(), 500).unref()
    }
  }

  /** Called by the host for every message after authentication. */
  receive(msg: HelperMessage): void {
    if (msg.kind === 'event') {
      this.emit('event', msg.event)
      return
    }
    if (msg.kind !== 'response') return
    const p = this.pending.get(msg.id)
    if (!p) return
    this.pending.delete(msg.id)
    clearTimeout(p.timer)
    if (msg.ok) p.resolve(msg.result ?? {})
    else p.reject(new Error(`helper: ${msg.error ?? 'failed'}`))
  }

  private onClose(): void {
    if (this.closed) return
    this.closed = true
    for (const p of this.pending.values()) {
      clearTimeout(p.timer)
      p.reject(new Error(t('main.helper.closedNow')))
    }
    this.pending.clear()
    this.emit('close')
  }
}
