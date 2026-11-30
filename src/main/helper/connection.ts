/**
 * Keeps the app's connection to the admin helper. The APP owns the pipe:
 * starting the helper means create the pipe server (random name), write a
 * fresh session (pipe + token), run the scheduled task, and wait for the
 * elevated helper to connect and prove itself with the token.
 * The system calls are injected so the state machine is unit tested.
 */
import { EventEmitter } from 'node:events'
import { HELPER_TASK_NAME } from '../../shared/app'
import { t } from '../i18n'
import type { HelperStatus } from '../../shared/types'
import type { HelperClient } from './client'
import type { HelperListener } from './host'
import type { HelperCommand, HelperEvent, HelperResults } from './protocol'
import { newSession, type HelperSession } from './session'

export class HelperUnavailableError extends Error {
  override name = 'HelperUnavailableError'
}

export interface HelperConnectionDeps {
  safeMode: boolean
  isInstalled: () => Promise<boolean>
  /** Create the pipe server and resolve once it is listening. */
  listen: (pipe: string, token: string) => Promise<HelperListener>
  writeSession: (session: HelperSession) => void
  /** Remove the session file again if the helper never took it. */
  removeSession: () => void
  runTask: () => Promise<void>
  /** How long to wait for the helper to connect. */
  connectTimeoutMs?: number
  /** Where the helper log is (named in the error text). */
  logPath: string
  log?: (line: string) => void
}

export function helperTimeoutMessage(seconds: number, logPath: string): string {
  return t('main.helper.timeout', { seconds, task: HELPER_TASK_NAME, log: logPath })
}

export class HelperConnection extends EventEmitter<{ status: []; event: [HelperEvent] }> {
  private client: HelperClient | null = null
  private pending: Promise<HelperClient> | null = null
  private listener: HelperListener | null = null
  private _status: HelperStatus

  constructor(private readonly deps: HelperConnectionDeps) {
    super()
    this._status = deps.safeMode
      ? { state: 'safe-mode', message: t('main.helper.safeModeStatus'), elevated: null, presentMon: null }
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
    if (this.deps.safeMode) return Promise.reject(new HelperUnavailableError(t('main.helper.safeMode')))
    if (this.client && this.client.isOpen()) return Promise.resolve(this.client)
    if (!this.pending) {
      this.pending = this.start().finally(() => {
        this.pending = null
      })
    }
    return this.pending
  }

  private async start(): Promise<HelperClient> {
    const log = this.deps.log ?? ((): void => undefined)
    if (!(await this.deps.isInstalled())) {
      this.set({ state: 'not-installed', message: null })
      throw new HelperUnavailableError(t('main.helper.notSetUp'))
    }
    this.set({ state: 'starting', message: null })
    const session = newSession()
    let listener: HelperListener | null = null
    let timer: NodeJS.Timeout | null = null
    try {
      try {
        listener = await this.deps.listen(session.pipe, session.token)
      } catch (err) {
        throw new HelperUnavailableError(t('main.helper.noPipe', { error: (err as Error).message, log: this.deps.logPath }))
      }
      this.listener = listener
      this.deps.writeSession(session)
      log('helper session written; running the scheduled task')
      await this.deps.runTask()
      const timeoutMs = this.deps.connectTimeoutMs ?? 20000
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          log(`no helper connected within ${timeoutMs} ms`)
          reject(new HelperUnavailableError(helperTimeoutMessage(Math.round(timeoutMs / 1000), this.deps.logPath)))
        }, timeoutMs)
      })
      const client = await Promise.race([listener.helper, timeout])
      const hello = await client.request({ type: 'hello' })
      if (!hello.elevated) {
        client.close()
        throw new HelperUnavailableError(t('main.helper.notElevated'))
      }
      this.client = client
      client.on('event', (e) => this.emit('event', e))
      client.on('close', () => {
        if (this.client === client) this.client = null
        log('helper connection closed')
        this.set({ state: 'installed', message: t('main.helper.stopped'), elevated: null })
      })
      this.set({ state: 'connected', message: null, elevated: true, presentMon: hello.presentMon })
      return client
    } catch (err) {
      this.set({ state: 'error', message: (err as Error).message })
      throw err
    } finally {
      if (timer) clearTimeout(timer)
      this.deps.removeSession()
      this.listener = null
      if (listener) await listener.close()
    }
  }

  async request<C extends HelperCommand>(command: C, timeoutMs?: number): Promise<HelperResults[C['type']]> {
    const client = await this.ensure()
    return client.request(command, timeoutMs)
  }

  /** Request only if already connected (used for optional extras like FPS). */
  connectedClient(): HelperClient | null {
    return this.isConnected() ? this.client : null
  }

  /** Quit or remove: tell the helper to exit and stop waiting for one. */
  disconnect(): void {
    this.client?.close()
    this.client = null
    if (this.listener) void this.listener.close()
  }
}
