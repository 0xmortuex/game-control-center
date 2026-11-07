import { EventEmitter } from 'node:events'
import type { Duplex } from 'node:stream'
import { encodeFrame, FrameDecoder } from './frames'

export interface Reply<T = unknown> {
  result: T
  bin?: Buffer
}

/** App-side end of the helper pipe: request/response plus pushed events ('scan-found', 'scan-progress', 'scan-done'). */
export class HelperClient extends EventEmitter {
  private pending = new Map<number, { resolve(r: Reply): void; reject(e: Error): void }>()
  private next = 1
  private decoder = new FrameDecoder()
  private stream: Duplex
  closed = false

  constructor(stream: Duplex) {
    super()
    this.stream = stream
    stream.on('data', (chunk: Buffer) => {
      let frames
      try {
        frames = this.decoder.push(chunk)
      } catch (e) {
        stream.destroy(e as Error)
        return
      }
      for (const { msg, bin } of frames) {
        if (typeof msg.event === 'string') {
          this.emit(msg.event, msg)
          continue
        }
        const p = this.pending.get(msg.id as number)
        if (!p) continue
        this.pending.delete(msg.id as number)
        if (msg.ok) p.resolve({ result: msg.result, bin })
        else p.reject(new Error(String(msg.error)))
      }
    })
    const fail = (why: string) => {
      if (this.closed) return
      this.closed = true
      for (const p of this.pending.values()) p.reject(new Error(why))
      this.pending.clear()
      this.emit('closed', why)
    }
    stream.on('error', (e) => fail(`Scan helper connection failed: ${e.message}`))
    stream.on('close', () => fail('Scan helper stopped'))
  }

  request<T = unknown>(method: string, params: object = {}): Promise<Reply<T>> {
    if (this.closed) return Promise.reject(new Error('Scan helper is not running'))
    const id = this.next++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (r: Reply) => void, reject })
      this.stream.write(encodeFrame({ id, method, params }))
    })
  }

  close(): void {
    this.stream.end()
    this.stream.destroy()
  }
}
