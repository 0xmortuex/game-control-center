/**
 * The main-process side of the player window: sends requests, matches responses, resends with
 * the file bytes when the engine does not have the decoded audio, and times out.
 * The actual window is behind `EngineTransport` so this logic is tested with a fake.
 */
import type { OutputDevice } from '../../shared/sound-devices'
import { t } from '../i18n'
import type {
  EngineDevicesResult,
  EngineEvent,
  EnginePeaksResult,
  EnginePlayParams,
  EnginePlayResult,
  EngineRequest,
  EngineResponse
} from '../../shared/sounds-engine'

export interface EngineTransport {
  /** Start the window if it is not running; resolves when its page signalled ready. Raises when it cannot start. */
  ensureStarted(): Promise<void>
  send(reqId: number, request: EngineRequest): void
  onResponse(handler: (response: EngineResponse) => void): void
  onEvent(handler: (event: EngineEvent) => void): void
  status(): { state: 'off' | 'starting' | 'ready' | 'error'; message: string | null }
}

export class EngineError extends Error {
  override name = 'EngineError'
}

export class EngineBridge {
  private nextId = 1
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>()
  private stateListeners = new Set<(playing: string[]) => void>()
  private deviceListeners = new Set<() => void>()
  private errorListeners = new Set<(message: string) => void>()

  constructor(
    private readonly t: EngineTransport,
    private readonly timeoutMs = 15000
  ) {
    t.onResponse((r) => this.onResponse(r))
    t.onEvent((e) => {
      if (e.type === 'state') for (const l of this.stateListeners) l(e.playing)
      else if (e.type === 'devices-changed') for (const l of this.deviceListeners) l()
      else for (const l of this.errorListeners) l(e.message)
    })
  }

  status(): ReturnType<EngineTransport['status']> {
    return this.t.status()
  }

  onState(l: (playing: string[]) => void): void {
    this.stateListeners.add(l)
  }
  onDevicesChanged(l: () => void): void {
    this.deviceListeners.add(l)
  }
  onEngineError(l: (message: string) => void): void {
    this.errorListeners.add(l)
  }

  private onResponse(r: EngineResponse): void {
    const p = this.pending.get(r.reqId)
    if (!p) return
    this.pending.delete(r.reqId)
    clearTimeout(p.timer)
    if (r.ok) p.resolve(r.result)
    else p.reject(Object.assign(new EngineError(r.message), { code: r.code }))
  }

  private async call(request: EngineRequest): Promise<unknown> {
    await this.t.ensureStarted()
    const reqId = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId)
        reject(new EngineError(t('sounds.err.engineTimeout', { request: request.type, ms: this.timeoutMs })))
      }, this.timeoutMs)
      this.pending.set(reqId, { resolve, reject, timer })
      try {
        this.t.send(reqId, request)
      } catch (err) {
        this.pending.delete(reqId)
        clearTimeout(timer)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  /** Request that may need the file's bytes: asks without them first, sends them when the engine says so. */
  private async withBytes<T>(make: (bytes: Uint8Array | null) => EngineRequest, loadBytes: () => Promise<Uint8Array>): Promise<T> {
    try {
      return (await this.call(make(null))) as T
    } catch (err) {
      if ((err as { code?: string }).code !== 'need-bytes') throw err
    }
    return (await this.call(make(await loadBytes()))) as T
  }

  async devices(): Promise<EngineDevicesResult> {
    return (await this.call({ type: 'devices' })) as EngineDevicesResult
  }

  play(params: EnginePlayParams, loadBytes: () => Promise<Uint8Array>): Promise<EnginePlayResult> {
    return this.withBytes<EnginePlayResult>((bytes) => ({ type: 'play', params, bytes }), loadBytes)
  }

  peaks(signature: string, buckets: number, loadBytes: () => Promise<Uint8Array>): Promise<EnginePeaksResult> {
    return this.withBytes<EnginePeaksResult>((bytes) => ({ type: 'peaks', signature, bytes, buckets }), loadBytes)
  }

  async stop(soundId: string): Promise<void> {
    await this.call({ type: 'stop', soundId })
  }

  async stopAll(): Promise<void> {
    await this.call({ type: 'stopAll' })
  }
}

export type { OutputDevice }
