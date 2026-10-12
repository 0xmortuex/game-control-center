/**
 * Keeps the app's connection to the admin helper. Starting the helper means:
 * write a fresh session (pipe + token), run the scheduled task, connect.
 * The system calls are injected so the state machine is unit tested.
 */
import { EventEmitter } from 'node:events'
import type { HelperStatus } from '../../shared/types'
import type { HelperClient } from './client'
import type { HelperCommand, HelperEvent, HelperResults } from './protocol'
import { newSession, type HelperSession } from './session'

export class HelperUnavailableError extends Error {
  override name = 'HelperUnavailableError'
}

export interface HelperConnectionDeps {
  safeMode: boolean
  isInstalled: () => Promise<boolean>
  writeSession: (session: HelperSession) => void
  runTask: () => Promise<void>
  connect: (pipe: string, token: string) => Promise<HelperClient>
  sleep: (ms: number) => Promise<void>
  connectTimeoutMs?: number
}

export class HelperConnection extends EventEmitter<{ status: []; event: [HelperEvent] }> {
  private client: HelperClient | null = null
  private pending: Promise<HelperClient> | null = null
  private _status: HelperStatus

  constructor(private readonly deps: HelperConnectionDeps) {
    super()
    this._status = deps.safeMode
      ? { state: 'safe-mode', message: 'Safe mode: the admin helper is disabled and nothing on the system is changed.', elevated: null, presentMon: null }
      : { state: 'not-installed', message: null, elevated: null, presentMon: null }
  }

  get status(): HelperStatus {
    return this._status
  }

  isConnected(): boolean {
    return this.client !== null && this.client.isOpen()
  }

  private set(patch: Partial<HelperStatus>): void {
    this._status = { ...this._status, ...patch }
    this.emit('status')
  }

  /** Re-check whether the scheduled task exists (read only). */
  async refresh(): Promise<void> {
    if (this.deps.safeMode || this.isConnected() || this.pending) return
    const installed = await this.deps.isInstalled()
    this.set({ state: installed ? 'installed' : 'not-installed', message: null })
  }

  /** Connected client, starting the helper if needed. */
  ensure(): Promise<HelperClient> {
    if (this.deps.safeMode) return Promise.reject(new HelperUnavailableError('Safe mode: the admin helper is disabled.'))
    if (this.client && this.client.isOpen()) return Promise.resolve(this.client)
    if (!this.pending) {
      this.pending = this.start().finally(() => {
        this.pending = null
      })
    }
    return this.pending
  }

  private async start(): Promise<HelperClient> {
    if (!(await this.deps.isInstalled())) {
      this.set({ state: 'not-installed', message: null })
      throw new HelperUnavailableError('The admin helper is not set up yet. Open Settings and run "Set up admin helper" once.')
    }
    this.set({ state: 'starting', message: null })
    const session = newSession()
    this.deps.writeSession(session)
    try {
      await this.deps.runTask()
      const deadline = Date.now() + (this.deps.connectTimeoutMs ?? 15000)
      let lastError: Error | null = null
      while (Date.now() < deadline) {
        try {
          const client = await this.deps.connect(session.pipe, session.token)
          const hello = await client.request({ type: 'hello' })
          if (!hello.elevated) {
            client.close()
            throw new HelperUnavailableError('The helper started without admin rights. Run the helper setup again and accept the admin prompt.')
          }
          this.client = client
          client.on('event', (e) => this.emit('event', e))
          client.on('close', () => {
            if (this.client === client) this.client = null
            this.set({ state: 'installed', message: 'Helper stopped.', elevated: null })
          })
          this.set({ state: 'connected', message: null, elevated: true, presentMon: hello.presentMon })
          return client
        } catch (err) {
          if (err instanceof HelperUnavailableError) throw err
          lastError = err as Error
          await this.deps.sleep(300)
        }
      }
      throw new HelperUnavailableError(`The helper did not start in time${lastError ? ` (${lastError.message})` : ''}.`)
    } catch (err) {
      this.set({ state: 'error', message: (err as Error).message })
      throw err
    }
  }

  async request<C extends HelperCommand>(command: C): Promise<HelperResults[C['type']]> {
    const client = await this.ensure()
    return client.request(command)
  }

  /** Request only if already connected (used for optional extras like FPS). */
  connectedClient(): HelperClient | null {
    return this.isConnected() ? this.client : null
  }

  disconnect(): void {
    this.client?.close()
    this.client = null
  }
}
