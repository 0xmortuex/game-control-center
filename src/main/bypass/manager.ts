/**
 * Bypass (winws) control. winws needs admin rights (WinDivert), so the
 * helper starts and stops it. This class tracks status, spots a winws that
 * someone else started (e.g. the owner's "Zapret Roblox Bypass" task) and
 * refuses to start a second one, and keeps the log.
 */
import { EventEmitter } from 'node:events'
import type { BypassProfile } from '../../shared/schemas'
import type { BypassStatus, LogLine } from '../../shared/types'
import type { ProcessInfo } from '../processes/list'
import type { HelperCommand, HelperEvent, HelperResults } from '../helper/protocol'
import { validateWinwsArgs } from './winws-args'
import { t } from '../i18n'

export interface BypassDeps {
  request: <C extends HelperCommand>(command: C) => Promise<HelperResults[C['type']]>
  profiles: () => { profiles: BypassProfile[]; zapretDir: string }
  now?: () => number
  /**
   * A reason the bypass (WinDivert) must not be started or stopped right now, or null. Used for
   * protected games: while one runs, the app only reports the bypass state and never changes it.
   * The reason is raised as an error to whoever asked.
   */
  blockedBy?: (action: 'start' | 'stop') => string | null
}

const MAX_LOG = 1000

export class BypassManager extends EventEmitter<{ status: []; log: [LogLine] }> {
  private _status: BypassStatus = {
    state: 'stopped',
    profileId: null,
    pid: null,
    startedAt: null,
    externalPids: [],
    autoStartedFor: null,
    message: null
  }
  private logLines: LogLine[] = []

  constructor(private readonly deps: BypassDeps) {
    super()
  }

  get status(): BypassStatus {
    return this._status
  }

  logs(): LogLine[] {
    return [...this.logLines]
  }

  private set(patch: Partial<BypassStatus>): void {
    this._status = { ...this._status, ...patch }
    this.emit('status')
  }

  private log(stream: LogLine['stream'], text: string): void {
    const line: LogLine = { at: (this.deps.now ?? Date.now)(), stream, text }
    this.logLines.push(line)
    if (this.logLines.length > MAX_LOG) this.logLines.splice(0, this.logLines.length - MAX_LOG)
    this.emit('log', line)
  }

  /** Feed every process snapshot: finds winws.exe processes the app did not start. */
  onSnapshot(processes: readonly ProcessInfo[]): void {
    const ours = this._status.pid
    const external = processes.filter((p) => p.name.toLowerCase() === 'winws.exe' && p.pid !== ours).map((p) => p.pid).sort((a, b) => a - b)
    const changed = external.join(',') !== this._status.externalPids.join(',')
    if (!changed) return
    if (external.length > 0 && this._status.externalPids.length === 0) {
      this.log('app', t('bypass.manager.externalLog', { pids: external.join(', ') }))
    }
    const state = this._status.state === 'stopped' || this._status.state === 'external' ? (external.length > 0 ? 'external' : 'stopped') : this._status.state
    this.set({ externalPids: external, state })
  }

  async start(profileId: string, autoStartedFor: string | null = null): Promise<void> {
    const s = this._status
    const blocked = this.deps.blockedBy?.('start') ?? null
    if (blocked) throw new Error(blocked)
    if (s.state === 'running' || s.state === 'starting') {
      throw new Error(s.state === 'running' ? t('bypass.manager.alreadyRunning', { pid: s.pid ?? '?' }) : t('bypass.manager.alreadyStarting', { pid: s.pid ?? '?' }))
    }
    if (s.externalPids.length > 0) {
      throw new Error(t('bypass.manager.externalRefused', { pids: s.externalPids.join(', ') }))
    }
    const { profiles, zapretDir } = this.deps.profiles()
    const profile = profiles.find((p) => p.id === profileId)
    if (!profile) throw new Error(t('bypass.manager.noProfile', { id: profileId }))
    validateWinwsArgs(profile.args, zapretDir) // fail early with a readable message
    this.set({ state: 'starting', profileId, message: null, autoStartedFor })
    const args = profile.args.join(' ')
    this.log('app', autoStartedFor ? t('bypass.manager.startingAuto', { name: profile.name, game: autoStartedFor, args }) : t('bypass.manager.starting', { name: profile.name, args }))
    try {
      const { pid } = await this.deps.request({ type: 'winws.start', args: profile.args })
      this.set({ state: 'running', pid, startedAt: new Date((this.deps.now ?? Date.now)()).toISOString() })
      this.log('app', t('bypass.manager.running', { pid }))
    } catch (err) {
      const message = (err as Error).message
      this.set({ state: 'error', pid: null, startedAt: null, message, autoStartedFor: null })
      this.log('app', t('bypass.manager.startFailed', { message }))
      throw err
    }
  }

  async stop(): Promise<void> {
    const s = this._status
    const blocked = this.deps.blockedBy?.('stop') ?? null
    if (blocked && (s.state === 'running' || s.state === 'starting')) throw new Error(blocked)
    if (s.state === 'external') throw new Error(t('bypass.manager.stopExternal'))
    if (s.state !== 'running') {
      this.set({ state: s.externalPids.length > 0 ? 'external' : 'stopped', message: null, profileId: null, autoStartedFor: null })
      return
    }
    this.set({ state: 'stopping' })
    try {
      await this.deps.request({ type: 'winws.stop' })
    } catch (err) {
      this.set({ state: 'error', message: (err as Error).message })
      throw err
    }
    this.markStopped(null)
  }

  onHelperEvent(event: HelperEvent): void {
    if (event.type === 'winws.output') this.log(event.stream, event.line)
    else if (event.type === 'winws.exit' && event.pid === this._status.pid) {
      const expected = this._status.state === 'stopping'
      this.log('app', event.code !== null ? t('bypass.manager.exitedCode', { pid: event.pid, code: event.code }) : t('bypass.manager.exited', { pid: event.pid }))
      this.markStopped(expected ? null : event.code !== null ? t('bypass.manager.unexpectedCode', { code: event.code }) : t('bypass.manager.unexpected'))
    }
  }

  /** The helper went away: anything it ran is gone with it. */
  onHelperClosed(): void {
    if (this._status.state === 'running' || this._status.state === 'starting' || this._status.state === 'stopping') {
      this.markStopped(t('bypass.manager.helperStopped'))
    }
  }

  private markStopped(message: string | null): void {
    this.set({
      state: message ? 'error' : this._status.externalPids.length > 0 ? 'external' : 'stopped',
      pid: null,
      startedAt: null,
      profileId: message ? this._status.profileId : null,
      autoStartedFor: null,
      message
    })
  }
}
