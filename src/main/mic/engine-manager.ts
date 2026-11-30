/**
 * Runs the micboost engine as one child process and talks to it over the line
 * protocol (see protocol.ts). Owns: spawning (shell:false, hidden window),
 * request/response correlation, the watchdog (restart with backoff, then
 * report), the meters rate limit, stderr to the log with secrets masked, and a
 * clean shutdown that only ever terminates the child this class spawned.
 *
 * Nothing here knows about Electron: the process launcher, the log and the
 * timers are injected so the tests drive it with a fake engine over real pipes.
 */
import { spawn as nodeSpawn, spawnSync as nodeSpawnSync, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { StringDecoder } from 'node:string_decoder'
import type { Readable, Writable } from 'node:stream'
import { MIC_PROTOCOL, type MicDevices, type MicEnginePhase, type MicMeters, type MicSettings } from '../../shared/mic'
import { assertSendableSettings, maskSecrets, parseEngineLine, type EngineClamp, type EngineCommand, type EngineEvent } from './protocol'
import { t } from '../i18n'

/** What the manager needs from a child process (a ChildProcess satisfies it). */
export interface EngineChild {
  readonly pid: number | undefined
  readonly stdin: Writable | null
  readonly stdout: Readable | null
  readonly stderr: Readable | null
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this
  on(event: 'error', listener: (err: Error) => void): this
  kill(): boolean
}

export interface LaunchSpec {
  command: string
  args: string[]
  env?: NodeJS.ProcessEnv
}

export interface EngineManagerOptions {
  /** Decide what to spawn. May throw an Error that explains why nothing can start (no engine found, conflict). */
  launch: () => LaunchSpec
  log: (line: string) => void
  /** Delays before restart 1, 2, 3. Its length is the restart limit. Default 1s, 2s, 4s. */
  backoffMs?: readonly number[]
  requestTimeoutMs?: number
  /**
   * How long the engine gets to answer "hello" after it was spawned. The engine is a one-file exe
   * that unpacks itself on start (3 to 4 s on an idle machine), so this is longer than a normal
   * request. Default 30 s, or requestTimeoutMs when that is given.
   */
  startupTimeoutMs?: number
  /** How long a quit gets before the child is terminated. */
  quitGraceMs?: number
  /** Running but silent for this long counts as hung. 0 turns the check off. */
  staleMs?: number
  /** A run this long without a crash resets the restart counter. */
  stableMs?: number
  /** Most frequent meters update passed on. The engine sends 20 per second. */
  meterMinIntervalMs?: number
  /** Replace child_process.spawn (tests). */
  spawn?: (spec: LaunchSpec) => EngineChild
  /** Force-end the process tree of a child we spawned (default: taskkill /T /F /PID on Windows, else child.kill()). */
  killTree?: (pid: number) => void
}

export interface EngineStatus {
  phase: MicEnginePhase
  running: boolean
  monitoring: boolean
  error: string | null
  version: string | null
  restarts: number
  pid: number | null
  devices: MicDevices | null
  settings: MicSettings | null
  audioBackend: string | null
}

export interface EngineManagerEvents {
  status: [EngineStatus]
  settings: [MicSettings, EngineClamp[]]
  meters: [MicMeters]
}

interface Pending {
  id: number
  cmd: string
  expects: readonly string[]
  resolve: (e: EngineEvent) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

const EXPECTS: Record<EngineCommand['cmd'], readonly string[]> = {
  hello: ['hello'],
  devices: ['devices'],
  get: ['settings'],
  set: ['settings'],
  preset: ['settings'],
  start: ['state'],
  stop: ['state'],
  monitor: ['state'],
  save: ['saved', 'settings'],
  quit: []
}

const MAX_BUFFER_CHARS = 2_000_000

export class EngineManager extends EventEmitter<EngineManagerEvents> {
  private readonly opts: Required<Omit<EngineManagerOptions, 'spawn' | 'killTree'>> & {
    spawn: (spec: LaunchSpec) => EngineChild
    killTree: ((pid: number) => void) | null
  }
  private child: EngineChild | null = null
  private phase: MicEnginePhase = 'idle'
  private running = false
  private monitoring = false
  private error: string | null = null
  private version: string | null = null
  private audioBackend: string | null = null
  private devices: MicDevices | null = null
  private settings: MicSettings | null = null
  private restarts = 0
  private seq = 0
  private idsEchoed = false
  private pending = new Map<number, Pending>()
  private wantRunning = false
  private expectedExit = false
  private fatalSeen: string | null = null
  /** The "stopped, restarting" text set by the watchdog. A clean restart clears the error only while it is still this text (compared as the same text, so it works in every language). */
  private restartNotice: string | null = null
  private lastEventAt = 0
  private starting: Promise<void> | null = null
  private restartTimer: NodeJS.Timeout | null = null
  private stableTimer: NodeJS.Timeout | null = null
  private staleTimer: NodeJS.Timeout | null = null
  private exitWaiters: (() => void)[] = []
  private statusTimer: NodeJS.Timeout | null = null
  private lastMeterAt = 0
  private meterPending: MicMeters | null = null
  private meterTimer: NodeJS.Timeout | null = null
  private lastWave: number[] | null = null
  /** Lines from the engine that were not valid protocol. Never reset; the tests read it. */
  protocolProblems = 0

  constructor(options: EngineManagerOptions) {
    super()
    this.opts = {
      backoffMs: [1000, 2000, 4000],
      requestTimeoutMs: 5000,
      quitGraceMs: 3000,
      staleMs: 5000,
      stableMs: 30000,
      meterMinIntervalMs: 45,
      spawn: defaultSpawn,
      killTree: process.platform === 'win32' ? taskkillTree : null,
      ...options,
      // an explicit requestTimeoutMs keeps its old meaning for the handshake too
      startupTimeoutMs: options.startupTimeoutMs ?? options.requestTimeoutMs ?? 30000
    }
  }

  status(): EngineStatus {
    return {
      phase: this.phase,
      running: this.running,
      monitoring: this.monitoring,
      error: this.error,
      version: this.version,
      restarts: this.restarts,
      pid: this.child?.pid ?? null,
      devices: this.devices,
      settings: this.settings,
      audioBackend: this.audioBackend
    }
  }

  /** True while there is a child process (also while it is being stopped). */
  get alive(): boolean {
    return this.child !== null
  }

  // ---- public commands -------------------------------------------------------

  /** Spawn the engine and complete the handshake. Safe to call again: one process, one handshake. */
  ensure(): Promise<void> {
    if (this.phase === 'ready' || (this.phase === 'starting' && this.starting)) return this.starting ?? Promise.resolve()
    if (this.phase === 'stopping') return Promise.reject(new Error(t('mic.error.shuttingDown')))
    if (this.phase === 'restarting') return Promise.reject(new Error(t('mic.error.restartingNow')))
    if (this.starting) return this.starting
    // A new explicit request after a failure starts counting again.
    this.restarts = 0
    this.fatalSeen = null
    this.starting = this.spawnAndHandshake().finally(() => {
      this.starting = null
    })
    return this.starting
  }

  async devicesList(refresh = false): Promise<MicDevices> {
    await this.ensure()
    const e = await this.request(refresh ? { cmd: 'devices', refresh: true } : { cmd: 'devices' })
    if (e.event !== 'devices') throw new Error('unexpected reply to devices')
    return { inputs: e.inputs, outputs: e.outputs }
  }

  async get(): Promise<MicSettings> {
    await this.ensure()
    const e = await this.request({ cmd: 'get' })
    if (e.event !== 'settings') throw new Error('unexpected reply to get')
    return e.settings
  }

  async set(patch: Partial<MicSettings>): Promise<{ settings: MicSettings; clamped: EngineClamp[] }> {
    assertSendableSettings(patch as Record<string, unknown>)
    await this.ensure()
    const e = await this.request({ cmd: 'set', settings: patch })
    if (e.event !== 'settings') throw new Error('unexpected reply to set')
    return { settings: e.settings, clamped: e.clamped }
  }

  async preset(name: string): Promise<MicSettings> {
    await this.ensure()
    const e = await this.request({ cmd: 'preset', name })
    if (e.event !== 'settings') throw new Error('unexpected reply to preset')
    return e.settings
  }

  async start(): Promise<void> {
    await this.ensure()
    this.wantRunning = true
    try {
      const reply = await this.request({ cmd: 'start' })
      // A start that failed at the sound card answers `state` (running:false, error) before its `error`.
      if (reply.event === 'state' && !reply.running) throw new Error(reply.error ?? t('mic.error.didNotStart'))
    } catch (err) {
      this.wantRunning = false
      throw err
    }
  }

  async stop(): Promise<void> {
    this.wantRunning = false
    if (!this.child || this.phase !== 'ready') {
      this.setStatePartial({ running: false, monitoring: false })
      return
    }
    await this.request({ cmd: 'stop' })
  }

  async monitor(on: boolean): Promise<void> {
    await this.ensure()
    await this.request({ cmd: 'monitor', on })
  }

  async save(): Promise<void> {
    await this.ensure()
    await this.request({ cmd: 'save' })
  }

  /** Quit the engine and wait for it. Returns problems worth telling the user about (empty when clean). */
  async shutdown(): Promise<string[]> {
    const problems: string[] = []
    this.wantRunning = false
    this.clearTimers()
    this.flushMetersNow(false)
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    const child = this.child
    if (!child) {
      this.setPhase('idle')
      return problems
    }
    this.expectedExit = true
    this.setPhase('stopping')
    const exited = this.waitForExit()
    this.writeLine({ cmd: 'quit' })
    try {
      child.stdin?.end()
    } catch (err) {
      this.opts.log(`mic engine: closing stdin failed: ${(err as Error).message}`)
    }
    if (!(await this.raceExit(exited, this.opts.quitGraceMs))) {
      this.opts.log(`mic engine: pid ${child.pid ?? '?'} did not quit in ${this.opts.quitGraceMs} ms; terminating it`)
      this.forceEnd(child)
      if (!(await this.raceExit(exited, 3000))) {
        problems.push(t('mic.error.didNotStop', { pid: String(child.pid ?? '?') }))
      } else {
        problems.push(t('mic.error.terminated'))
      }
    }
    this.child = null
    this.setPhase('idle')
    return problems
  }

  // ---- spawning --------------------------------------------------------------

  private async spawnAndHandshake(): Promise<void> {
    this.setPhase('starting')
    this.error = null
    let spec: LaunchSpec
    try {
      spec = this.opts.launch()
    } catch (err) {
      this.error = (err as Error).message
      this.setPhase('idle')
      throw err
    }
    let child: EngineChild
    try {
      child = this.opts.spawn(spec)
    } catch (err) {
      this.error = t('mic.error.couldNotStart', { message: (err as Error).message })
      this.setPhase('idle')
      throw new Error(this.error, { cause: err })
    }
    this.child = child
    this.expectedExit = false
    this.idsEchoed = false
    this.lastEventAt = Date.now()
    this.attach(child)
    this.opts.log(`mic engine: started ${spec.command} (pid ${child.pid ?? '?'})`)

    try {
      const hello = await this.request({ cmd: 'hello' }, this.opts.startupTimeoutMs)
      if (hello.event !== 'hello') throw new Error('unexpected reply to hello')
      this.version = hello.version
      this.audioBackend = hello.audioBackend
      if (hello.protocol !== MIC_PROTOCOL) {
        throw new Error(t('mic.error.protocol', { engine: String(hello.protocol), app: String(MIC_PROTOCOL) }))
      }
    } catch (err) {
      const message = (err as Error).message
      this.error = message
      this.fatalSeen = message // a wrong or silent engine is not retried
      this.terminateChild('handshake failed')
      throw err
    }
    this.setPhase('ready')
    // The first picture of the world. A failure here is reported but does not undo the handshake.
    const [devices, settings] = await Promise.allSettled([this.request({ cmd: 'devices' }), this.request({ cmd: 'get' })])
    if (devices.status === 'rejected') this.opts.log(`mic engine: devices failed: ${(devices.reason as Error).message}`)
    if (settings.status === 'rejected') this.opts.log(`mic engine: get failed: ${(settings.reason as Error).message}`)
    this.armStable()
    this.armStale()
    if (this.wantRunning) {
      // Back after a crash: carry on where it left off.
      try {
        await this.request({ cmd: 'start' })
      } catch (err) {
        this.wantRunning = false
        this.error = t('mic.error.couldNotRestart', { message: (err as Error).message })
        this.scheduleStatus()
      }
    }
  }

  private attach(child: EngineChild): void {
    const decoder = new StringDecoder('utf8')
    let buffer = ''
    child.stdout?.on('data', (chunk: Buffer | string) => {
      buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk)
      let nl = buffer.indexOf('\n')
      while (nl >= 0) {
        const line = buffer.slice(0, nl)
        buffer = buffer.slice(nl + 1)
        if (line.trim() !== '') this.onLine(line)
        nl = buffer.indexOf('\n')
      }
      if (buffer.length > MAX_BUFFER_CHARS) {
        this.protocolProblem(`${buffer.length} characters without a line break; dropped`, buffer.slice(0, 120))
        buffer = ''
      }
    })
    let errBuffer = ''
    const errDecoder = new StringDecoder('utf8')
    child.stderr?.on('data', (chunk: Buffer | string) => {
      errBuffer += typeof chunk === 'string' ? chunk : errDecoder.write(chunk)
      let nl = errBuffer.indexOf('\n')
      while (nl >= 0) {
        const line = errBuffer.slice(0, nl).trim()
        errBuffer = errBuffer.slice(nl + 1)
        if (line !== '') this.opts.log(`mic engine stderr: ${maskSecrets(line).slice(0, 500)}`)
        nl = errBuffer.indexOf('\n')
      }
      if (errBuffer.length > 20000) errBuffer = errBuffer.slice(-2000)
    })
    child.stdin?.on('error', (err: Error) => {
      // EPIPE after the engine died; the exit handler reports the real story.
      this.opts.log(`mic engine: stdin error: ${err.message}`)
    })
    child.on('error', (err) => {
      this.opts.log(`mic engine: process error: ${err.message}`)
      if (this.child === child && child.pid === undefined) this.onExit(child, null, null, err.message)
    })
    child.on('exit', (code, signal) => this.onExit(child, code, signal, null))
  }

  // ---- incoming --------------------------------------------------------------

  private onLine(line: string): void {
    this.lastEventAt = Date.now()
    const parsed = parseEngineLine(line)
    if (!parsed.ok) {
      this.protocolProblem(parsed.problem.message, parsed.problem.sample)
      return
    }
    const e = parsed.event
    if ('id' in e && e.id !== undefined) this.idsEchoed = true
    this.applyEvent(e)
    this.correlate(e)
  }

  private protocolProblem(message: string, sample: string): void {
    this.protocolProblems += 1
    this.opts.log(`mic engine: protocol error: ${message}: ${maskSecrets(sample)}`)
  }

  private applyEvent(e: EngineEvent): void {
    switch (e.event) {
      case 'state':
        this.running = e.running
        // The audio stream ended (stopped, failed to open, or died): the engine stays up and does not
        // restart by itself, and neither do we. A later process crash must not bring audio back by itself.
        if (!e.running) this.wantRunning = false
        if (e.monitor !== null) this.monitoring = e.monitor
        else if (!e.running) this.monitoring = false
        this.error = e.error
        this.scheduleStatus()
        return
      case 'settings':
        this.settings = e.settings
        this.emit('settings', e.settings, e.clamped)
        this.scheduleStatus()
        return
      case 'devices':
        this.devices = { inputs: e.inputs, outputs: e.outputs }
        this.scheduleStatus()
        return
      case 'meters':
        this.onMeters(e.meters)
        return
      case 'hello':
      case 'saved':
        return
      case 'error':
        if (e.fatal) {
          this.fatalSeen = e.message
          this.error = e.message
          this.opts.log(`mic engine: fatal error: ${e.message}`)
          this.scheduleStatus()
        }
        return
    }
  }

  /** Match an event to a waiting request: by id when the engine echoes ids, else by event type. */
  private correlate(e: EngineEvent): void {
    if (e.event === 'meters') return
    const id = 'id' in e ? e.id : undefined
    let target: Pending | undefined
    if (typeof id === 'number') target = this.pending.get(id)
    // An engine that echoes ids answers by id only; an id-less event is then its own news.
    // An engine that never echoes ids is matched by event type, oldest request first.
    if (!target && id === undefined && !this.idsEchoed) {
      for (const p of this.pending.values()) {
        if (e.event === 'error' || p.expects.includes(e.event)) {
          target = p
          break
        }
      }
    }
    if (!target) {
      if (e.event === 'error' && !e.fatal) {
        // Nobody asked: the engine itself has something to say (device lost, save failed).
        this.error = e.message
        this.opts.log(`mic engine: ${e.message}`)
        this.scheduleStatus()
      }
      return
    }
    if (e.event === 'error') {
      this.settle(target, undefined, new Error(e.message))
      return
    }
    if (target.expects.includes(e.event)) this.settle(target, e)
  }

  private settle(p: Pending, e: EngineEvent | undefined, err?: Error): void {
    if (!this.pending.delete(p.id)) return
    clearTimeout(p.timer)
    if (err) p.reject(err)
    else if (e) p.resolve(e)
  }

  // ---- requests --------------------------------------------------------------

  private request(cmd: EngineCommand, timeoutMs: number = this.opts.requestTimeoutMs): Promise<EngineEvent> {
    const child = this.child
    if (!child || !child.stdin || child.stdin.destroyed) return Promise.reject(new Error(t('mic.error.notRunning')))
    return new Promise<EngineEvent>((resolve, reject) => {
      const id = ++this.seq
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(t('mic.error.noAnswer', { cmd: cmd.cmd, ms: String(timeoutMs) })))
      }, timeoutMs)
      this.pending.set(id, { id, cmd: cmd.cmd, expects: EXPECTS[cmd.cmd], resolve, reject, timer })
      if (!this.writeLine({ ...cmd, id })) {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(new Error(t('mic.error.notRunning')))
      }
    })
  }

  private writeLine(obj: object): boolean {
    const stdin = this.child?.stdin
    if (!stdin || stdin.destroyed || !stdin.writable) return false
    stdin.write(`${JSON.stringify(obj)}\n`, 'utf8')
    return true
  }

  // ---- exit and the watchdog -------------------------------------------------

  private onExit(child: EngineChild, code: number | null, signal: NodeJS.Signals | null, spawnError: string | null): void {
    if (this.child !== child) return
    this.child = null
    this.clearTimers()
    this.flushMetersNow(false)
    // `why` goes to the log (English); `whyText` is shown to the user in the active language.
    const why = spawnError ?? (signal ? `signal ${signal}` : `exit code ${code ?? '?'}`)
    const whyText = spawnError ?? (signal ? t('mic.error.whySignal', { signal }) : t('mic.error.whyExitCode', { code: String(code ?? '?') }))
    for (const p of [...this.pending.values()]) this.settle(p, undefined, new Error(t('mic.error.stopped', { why: whyText })))
    this.running = false
    this.monitoring = false
    for (const w of this.exitWaiters.splice(0)) w()
    if (this.expectedExit) {
      this.opts.log(`mic engine: exited (${why})`)
      this.setPhase('idle')
      return
    }
    this.opts.log(`mic engine: ended unexpectedly (${why})`)
    if (this.fatalSeen !== null) {
      this.error = this.fatalSeen
      this.setPhase('failed')
      return
    }
    const limit = this.opts.backoffMs.length
    if (this.restarts >= limit) {
      this.error = t('mic.error.gaveUp', { times: String(limit + 1), why: whyText })
      this.wantRunning = false
      this.setPhase('failed')
      return
    }
    const delay = this.opts.backoffMs[this.restarts] ?? 1000
    this.restarts += 1
    this.error = t('mic.error.restarting', { why: whyText, attempt: String(this.restarts), limit: String(limit) })
    this.restartNotice = this.error
    this.setPhase('restarting')
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      const attempts = this.restarts
      this.starting = this.spawnAndHandshake()
        .then(() => {
          // A restart that came up clean has no error to show.
          if (this.error !== null && this.error === this.restartNotice) this.error = null
          this.restartNotice = null
          this.scheduleStatus()
        })
        .catch((err: unknown) => {
          this.opts.log(`mic engine: restart ${attempts} failed: ${(err as Error).message}`)
        })
        .finally(() => {
          this.starting = null
        })
    }, delay)
  }

  private terminateChild(reason: string): void {
    const child = this.child
    if (!child) return
    this.opts.log(`mic engine: terminating pid ${child.pid ?? '?'} (${reason})`)
    try {
      child.stdin?.end()
    } catch (err) {
      this.opts.log(`mic engine: closing stdin failed: ${(err as Error).message}`)
    }
    this.forceEnd(child)
  }

  /** Only ever the process this manager spawned, by its PID; the whole tree because the exe is a one-file launcher. */
  private forceEnd(child: EngineChild): void {
    const pid = child.pid
    if (pid !== undefined && this.opts.killTree) {
      try {
        this.opts.killTree(pid)
        return
      } catch (err) {
        this.opts.log(`mic engine: ending the process tree failed (${(err as Error).message}); ending the process only`)
      }
    }
    child.kill()
  }

  private armStable(): void {
    if (this.stableTimer) clearTimeout(this.stableTimer)
    this.stableTimer = setTimeout(() => {
      this.stableTimer = null
      this.restarts = 0
      this.scheduleStatus()
    }, this.opts.stableMs)
    this.stableTimer.unref()
  }

  private armStale(): void {
    if (this.staleTimer) clearInterval(this.staleTimer)
    if (this.opts.staleMs <= 0) return
    this.staleTimer = setInterval(
      () => {
        if (this.phase !== 'ready' || !this.running || this.expectedExit) return
        if (Date.now() - this.lastEventAt > this.opts.staleMs) {
          this.opts.log(`mic engine: silent for ${this.opts.staleMs} ms while running; treating it as hung`)
          this.terminateChild('hung')
        }
      },
      Math.max(50, Math.floor(this.opts.staleMs / 2))
    )
    this.staleTimer.unref()
  }

  private clearTimers(): void {
    if (this.stableTimer) clearTimeout(this.stableTimer)
    if (this.staleTimer) clearInterval(this.staleTimer)
    this.stableTimer = null
    this.staleTimer = null
  }

  private waitForExit(): Promise<void> {
    return new Promise<void>((resolve) => {
      if (!this.child) resolve()
      else this.exitWaiters.push(resolve)
    })
  }

  private async raceExit(exited: Promise<void>, ms: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<boolean>((r) => {
      timer = setTimeout(() => r(false), ms)
    })
    const result = await Promise.race([exited.then(() => true), timeout])
    if (timer) clearTimeout(timer)
    return result
  }

  // ---- meters rate limit -----------------------------------------------------

  private onMeters(m: MicMeters): void {
    if (m.wave) this.lastWave = m.wave
    const now = Date.now()
    const merged = this.meterPending && !m.wave && this.meterPending.wave ? { ...m, wave: this.meterPending.wave } : m
    if (now - this.lastMeterAt >= this.opts.meterMinIntervalMs) {
      this.lastMeterAt = now
      this.meterPending = null
      this.emit('meters', merged)
      return
    }
    this.meterPending = merged
    if (!this.meterTimer) {
      const wait = Math.max(1, this.opts.meterMinIntervalMs - (now - this.lastMeterAt))
      this.meterTimer = setTimeout(() => this.flushMetersNow(true), wait)
    }
  }

  private flushMetersNow(emit: boolean): void {
    if (this.meterTimer) clearTimeout(this.meterTimer)
    this.meterTimer = null
    const m = this.meterPending
    this.meterPending = null
    if (m && emit) {
      this.lastMeterAt = Date.now()
      this.emit('meters', m)
    }
  }

  // ---- status ----------------------------------------------------------------

  private setPhase(phase: MicEnginePhase): void {
    this.phase = phase
    if (phase === 'idle' || phase === 'failed') {
      this.running = false
      this.monitoring = false
    }
    this.scheduleStatus()
  }

  private setStatePartial(p: { running: boolean; monitoring: boolean }): void {
    this.running = p.running
    this.monitoring = p.monitoring
    this.scheduleStatus()
  }

  private scheduleStatus(): void {
    // Coalesce bursts (preset = settings + state) into one emit on the next tick.
    if (this.statusTimer) return
    this.statusTimer = setTimeout(() => {
      this.statusTimer = null
      this.emit('status', this.status())
    }, 0)
  }
}

function taskkillTree(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`invalid pid ${pid}`)
  const r = nodeSpawnSync('taskkill.exe', ['/T', '/F', '/PID', String(pid)], { windowsHide: true, shell: false, timeout: 5000 })
  if (r.error) throw r.error
}

function defaultSpawn(spec: LaunchSpec): EngineChild {
  const child: ChildProcess = nodeSpawn(spec.command, spec.args, {
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: spec.env ?? process.env
  })
  return child as unknown as EngineChild
}
