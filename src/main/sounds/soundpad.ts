/**
 * The Soundpad bridge: talks to Soundpad's documented remote-control named pipe
 * (\\.\pipe\sp_remote_control, see src/shared/soundpad.ts).
 *
 * A connection is opened for one refresh or one command and closed again. Soundpad's pipe is a
 * shared resource (Stream Deck plugins and others use it too), so this app does not hold it.
 */
import { spawn as nodeSpawn } from 'node:child_process'
import net from 'node:net'
import path from 'node:path'
import {
  emptySoundpadState,
  errorOfReply,
  isCompleteXmlReply,
  isSuccessReply,
  parseCategories,
  parseNumberReply,
  parsePlayStatus,
  parseSoundlist,
  SOUNDPAD_PIPE,
  SOUNDPAD_RC_VERSION,
  spCommand,
  type SoundpadCommand,
  type SoundpadState
} from '../../shared/soundpad'
import { fmt, t } from '../i18n'

export type PipeErrorKind = 'missing' | 'access-denied' | 'busy' | 'timeout' | 'closed' | 'io'

export class SoundpadPipeError extends Error {
  override name = 'SoundpadPipeError'
  constructor(
    readonly kind: PipeErrorKind,
    message: string
  ) {
    super(message)
  }
}

export class SoundpadCommandError extends Error {
  override name = 'SoundpadCommandError'
}

function kindOf(err: NodeJS.ErrnoException): PipeErrorKind {
  switch (err.code) {
    case 'ENOENT':
      return 'missing'
    case 'EACCES':
    case 'EPERM':
      return 'access-denied'
    case 'EBUSY':
      return 'busy'
    default:
      return 'io'
  }
}

interface Timing {
  timeoutMs: number
  idleMs: number
}

class Session {
  constructor(
    private readonly socket: net.Socket,
    private readonly timing: Timing
  ) {}

  /** Write one command and read its reply (the reply has no terminator: we wait until the pipe goes quiet). */
  request(command: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = []
      let idle: NodeJS.Timeout | null = null
      const done = (fn: () => void): void => {
        clearTimeout(overall)
        if (idle) clearTimeout(idle)
        this.socket.off('data', onData)
        this.socket.off('close', onClose)
        this.socket.off('error', onError)
        fn()
      }
      const finish = (): void => done(() => resolve(Buffer.concat(chunks).toString('utf8')))
      const onData = (c: Buffer): void => {
        chunks.push(c)
        if (idle) clearTimeout(idle)
        const text = Buffer.concat(chunks).toString('utf8')
        if (isCompleteXmlReply(text)) return finish()
        // An XML reply that has not closed yet gets more patience than a one-line answer.
        idle = setTimeout(finish, text.trimStart().startsWith('<') ? Math.max(this.timing.idleMs, 250) : this.timing.idleMs)
      }
      const onClose = (): void => {
        if (chunks.length > 0) finish()
        else done(() => reject(new SoundpadPipeError('closed', t('sounds.sp.err.closed'))))
      }
      const onError = (err: Error): void => done(() => reject(new SoundpadPipeError('io', err.message)))
      const overall = setTimeout(
        () => done(() => reject(new SoundpadPipeError('timeout', t('sounds.sp.err.timeout', { command, ms: this.timing.timeoutMs })))),
        this.timing.timeoutMs
      )
      this.socket.on('data', onData)
      this.socket.on('close', onClose)
      this.socket.on('error', onError)
      this.socket.write(command, 'utf8', (err) => {
        if (err) done(() => reject(new SoundpadPipeError('io', err.message)))
      })
    })
  }

  close(): void {
    this.socket.destroy()
  }
}

function connect(pipePath: string, timing: Timing): Promise<Session> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ path: pipePath })
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new SoundpadPipeError('timeout', t('sounds.sp.err.openTimeout', { ms: timing.timeoutMs })))
    }, timing.timeoutMs)
    socket.once('connect', () => {
      clearTimeout(timer)
      socket.removeAllListeners('error')
      // Late socket errors are reported through request(); this keeps one from becoming an uncaught exception.
      socket.on('error', () => undefined)
      resolve(new Session(socket, timing))
    })
    socket.once('error', (err: NodeJS.ErrnoException) => {
      clearTimeout(timer)
      reject(new SoundpadPipeError(kindOf(err), `${err.code ?? 'error'}: ${err.message}`))
    })
  })
}

// ---- finding and starting Soundpad.exe -------------------------------------------------

/** The Soundpad.exe locations this app knows (Program Files install, and the Steam copy). */
export function soundpadExeCandidates(env: Record<string, string | undefined>): string[] {
  const out: string[] = []
  const add = (p: string): void => {
    if (!out.includes(p)) out.push(p)
  }
  const pf = env['ProgramFiles']
  const pf86 = env['ProgramFiles(x86)']
  if (pf) add(path.win32.join(pf, 'Soundpad', 'Soundpad.exe'))
  add('C:\\Program Files\\Soundpad\\Soundpad.exe')
  if (pf86) add(path.win32.join(pf86, 'Steam', 'steamapps', 'common', 'Soundpad', 'Soundpad.exe'))
  add('C:\\Program Files (x86)\\Steam\\steamapps\\common\\Soundpad\\Soundpad.exe')
  return out
}

export function detectSoundpadExe(env: Record<string, string | undefined>, exists: (p: string) => boolean): string | null {
  return soundpadExeCandidates(env).find((p) => exists(p)) ?? null
}

interface ChildLike {
  once(event: 'spawn', cb: () => void): unknown
  once(event: 'error', cb: (err: Error) => void): unknown
  unref(): void
}

export interface LaunchDeps {
  findExe: () => string | null
  spawn?: (file: string, args: string[], options: Record<string, unknown>) => ChildLike
}

/** Starts exactly the detected Soundpad.exe: no shell, no arguments. Any other path is refused. */
export async function launchSoundpad(exe: string, deps: LaunchDeps): Promise<void> {
  const detected = deps.findExe()
  if (detected === null) throw new Error(t('sounds.sp.err.notFound'))
  if (exe !== detected || path.win32.basename(exe).toLowerCase() !== 'soundpad.exe') {
    throw new Error(t('sounds.sp.err.notDetected', { exe, detected }))
  }
  const spawn = deps.spawn ?? ((file, args, options) => nodeSpawn(file, args, options) as unknown as ChildLike)
  const child = spawn(exe, [], { shell: false, detached: true, stdio: 'ignore', cwd: path.win32.dirname(exe) })
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', () => resolve())
    child.once('error', (err) => reject(new Error(t('sounds.sp.err.startFailed', { error: err.message }))))
  })
  child.unref()
}

// ---- the bridge ------------------------------------------------------------------------

export interface SoundpadBridgeDeps {
  /** The pipe to use. In normal runs SOUNDPAD_PIPE. In safe mode null = bridge off (a test pipe may be given). */
  pipePath: string | null
  safeMode: boolean
  /** Is a Soundpad.exe process running? null = cannot tell. */
  isRunning: () => Promise<boolean | null>
  findExe: () => string | null
  timeoutMs?: number
  idleMs?: number
}

export const DEFAULT_PIPE = SOUNDPAD_PIPE

export class SoundpadBridge {
  private last: SoundpadState | null = null

  constructor(private readonly d: SoundpadBridgeDeps) {}

  private timing(): Timing {
    return { timeoutMs: this.d.timeoutMs ?? 4000, idleMs: this.d.idleMs ?? 30 }
  }

  /** Full refresh: connects, reads everything, closes. Never throws for "Soundpad is not there": that is a state. */
  async getState(): Promise<SoundpadState> {
    if (this.d.pipePath === null) {
      return emptySoundpadState({
        connection: 'safe-mode',
        message: t('sounds.sp.msg.safeMode'),
        exePath: this.d.findExe()
      })
    }
    let session: Session
    try {
      session = await connect(this.d.pipePath, this.timing())
    } catch (err) {
      return this.failureState(err)
    }
    try {
      const state = await this.readAll(session)
      this.last = state
      return state
    } catch (err) {
      return this.failureState(err)
    } finally {
      session.close()
    }
  }

  /** Run one command, then read the play state, volume and mute so the page shows what Soundpad did. */
  async run(cmd: SoundpadCommand): Promise<SoundpadState> {
    if (cmd.op === 'refresh') return this.getState()
    if (this.d.pipePath === null) throw new Error(t('sounds.sp.err.safeOff'))
    let session: Session
    try {
      session = await connect(this.d.pipePath, this.timing())
    } catch (err) {
      throw new Error((await this.failureState(err)).message, { cause: err })
    }
    try {
      const text = this.commandText(cmd)
      const reply = await session.request(text)
      if (!isSuccessReply(reply)) throw new SoundpadCommandError(errorOfReply(reply, t) ?? t('sounds.sp.err.unexpected', { command: text, reply: reply.slice(0, 80) }))
      const base = this.last ?? (await this.readAll(session))
      const [status, volume, muted] = [
        parsePlayStatus(await session.request(spCommand.playStatus())),
        parseNumberReply(await session.request(spCommand.volume())),
        parseNumberReply(await session.request(spCommand.isMuted()))
      ]
      const next: SoundpadState = { ...base, playStatus: status, volume, muted: muted === null ? null : muted === 1 }
      this.last = next
      return next
    } finally {
      session.close()
    }
  }

  private commandText(cmd: Exclude<SoundpadCommand, { op: 'refresh' }>): string {
    switch (cmd.op) {
      case 'play':
        return spCommand.playSound(cmd.index, cmd.speakers, cmd.mic)
      case 'playRandom':
        return cmd.categoryIndex === null ? spCommand.playRandomSound(cmd.speakers, cmd.mic) : spCommand.playRandomSoundFromCategory(cmd.categoryIndex, cmd.speakers, cmd.mic)
      case 'stop':
        return spCommand.stop()
      case 'togglePause':
        return spCommand.togglePause()
      case 'next':
        return spCommand.playNext()
      case 'previous':
        return spCommand.playPrevious()
      case 'setVolume':
        return spCommand.setVolume(cmd.volume)
      case 'toggleMute':
        return spCommand.toggleMute()
    }
  }

  private async readAll(s: Session): Promise<SoundpadState> {
    const warnings: string[] = []
    const text = async (cmd: string, what: string): Promise<string | null> => {
      const r = await s.request(cmd)
      const e = errorOfReply(r, t)
      if (e) {
        warnings.push(t('sounds.sp.warn.read', { what, error: e }))
        return null
      }
      return r
    }
    const num = async (cmd: string, what: string): Promise<number | null> => {
      const r = await text(cmd, what)
      if (r === null) return null
      const n = parseNumberReply(r)
      if (n === null) warnings.push(t('sounds.sp.warn.unexpected', { what, reply: r.slice(0, 40) }))
      return n
    }
    const version = await text(spCommand.version(), t('sounds.sp.what.version'))
    const rcVersion = await text(spCommand.rcVersion(), t('sounds.sp.what.rcVersion'))
    const trial = await num(spCommand.isTrial(), t('sounds.sp.what.trial'))
    const status = await text(spCommand.playStatus(), t('sounds.sp.what.playStatus'))
    const volume = await num(spCommand.volume(), t('sounds.sp.what.volume'))
    const muted = await num(spCommand.isMuted(), t('sounds.sp.what.muted'))
    let sounds: SoundpadState['sounds'] = []
    const list = await text(spCommand.soundlist(), t('sounds.sp.what.soundList'))
    if (list !== null) {
      try {
        sounds = parseSoundlist(list)
      } catch (err) {
        warnings.push(t('sounds.sp.warn.read', { what: t('sounds.sp.what.soundList'), error: err instanceof Error ? err.message : String(err) }))
      }
    }
    let categories: SoundpadState['categories'] = []
    const cats = await text(spCommand.categories(true, false), t('sounds.sp.what.categoryList'))
    if (cats !== null) {
      try {
        categories = parseCategories(cats)
      } catch (err) {
        warnings.push(t('sounds.sp.warn.read', { what: t('sounds.sp.what.categories'), error: err instanceof Error ? err.message : String(err) }))
      }
    }
    if (list === null && cats === null && version === null) {
      throw new SoundpadCommandError(t('sounds.sp.err.noRc'))
    }
    const rc = rcVersion?.trim() ?? null
    if (rc !== null && rc !== SOUNDPAD_RC_VERSION) {
      warnings.push(t('sounds.sp.warn.rcVersion', { rc, expected: SOUNDPAD_RC_VERSION }))
    }
    return emptySoundpadState({
      connection: 'connected',
      message: t('sounds.sp.msg.connected'),
      exePath: this.d.findExe(),
      version: version?.trim() ?? null,
      rcVersion: rc,
      trial: trial === null ? null : trial === 1,
      playStatus: status === null ? null : parsePlayStatus(status),
      volume,
      muted: muted === null ? null : muted === 1,
      sounds,
      categories,
      warnings
    })
  }

  private async failureState(err: unknown): Promise<SoundpadState> {
    const exePath = this.d.findExe()
    const pipe = this.d.pipePath ?? DEFAULT_PIPE
    if (err instanceof SoundpadPipeError && err.kind === 'missing') {
      const running = await this.d.isRunning().catch(() => null)
      if (running === false) {
        if (exePath === null) {
          return emptySoundpadState({
            connection: 'not-installed',
            message: t('sounds.sp.msg.notInstalled'),
            steps: [t('sounds.sp.step.install'), t('sounds.sp.step.looksFor', { paths: fmt().list(soundpadExeCandidates(process.env)) }), t('sounds.sp.step.refresh')]
          })
        }
        return emptySoundpadState({
          connection: 'not-running',
          message: t('sounds.sp.msg.notRunning'),
          exePath,
          steps: [t('sounds.sp.step.open'), t('sounds.sp.step.waitWindow')]
        })
      }
      return emptySoundpadState({
        connection: 'pipe-missing',
        message: running === true ? t('sounds.sp.msg.pipeMissingRunning', { pipe }) : t('sounds.sp.msg.pipeMissingMaybe', { pipe }),
        exePath,
        steps: [t('sounds.sp.step.waitStart'), t('sounds.sp.step.restart'), t('sounds.sp.step.update'), t('sounds.sp.step.otherAccount')]
      })
    }
    if (err instanceof SoundpadPipeError && err.kind === 'access-denied') {
      return emptySoundpadState({
        connection: 'access-denied',
        message: t('sounds.sp.msg.accessDenied'),
        exePath,
        steps: [t('sounds.sp.step.samePrivilege'), t('sounds.sp.step.refresh')]
      })
    }
    if (err instanceof SoundpadPipeError && err.kind === 'busy') {
      return emptySoundpadState({
        connection: 'busy',
        message: t('sounds.sp.msg.busy'),
        exePath,
        steps: [t('sounds.sp.step.closeOther')]
      })
    }
    if (err instanceof SoundpadPipeError && err.kind === 'timeout') {
      return emptySoundpadState({
        connection: 'error',
        message: t('sounds.sp.msg.timeout'),
        exePath,
        steps: [t('sounds.sp.step.busyWait')],
        warnings: [err.message]
      })
    }
    const message = err instanceof Error ? err.message : String(err)
    return emptySoundpadState({ connection: 'error', message: t('sounds.sp.err.connection', { error: message }), exePath })
  }
}
