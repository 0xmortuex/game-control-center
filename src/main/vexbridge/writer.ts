/**
 * The Vex bridge: one small JSON file that tells the Vex browser what GCC is doing.
 *
 * The contract is Vex's `docs/gcc-bridge.md` (version 1). GCC only writes; Vex only reads. Nothing
 * here touches a game or any other process: the input is GCC's own record of the games it handles.
 *
 * - The file is `<data dir>\vex-bridge.json`, at most 64 KB, written atomically (a temp file beside
 *   it, then renamed over it).
 * - It is written when something in it CHANGED, at most once a second (a change inside that second
 *   is written when the second is up), and refreshed every 30 s while a game runs or a streamer /
 *   capture flag is on, so Vex does not take a running game for a crash (a file older than 2
 *   minutes means "GCC is not running" to Vex).
 * - When nothing is on, one last write says so (`game: null`), then nothing more is written: the
 *   file ages out, which Vex also reads as "not running".
 * - Streamer, capture, profile and the clips are optional in the contract. GCC has no source for
 *   them today, so the app wiring leaves them out; the writer takes and checks them for when it has.
 * - A failed write is reported (never swallowed) and tried again at the next change or refresh.
 */
import fs from 'node:fs'
import path from 'node:path'

export const BRIDGE_FILE = 'vex-bridge.json'
export const BRIDGE_VERSION = 1
export const MAX_BRIDGE_BYTES = 64 * 1024
export const MAX_RECENT_CLIPS = 50
/** The least time between two writes. */
export const MIN_WRITE_GAP_MS = 1000
/** While something is on, how often the file is refreshed (Vex calls it stale after 2 minutes). */
export const REFRESH_MS = 30_000

export interface BridgeGame {
  name: string
  exe: string
  running: boolean
}

export interface BridgeClip {
  /** A file name, not a path. */
  file: string
  game?: string
  session?: string
  /** ISO time. */
  at: string
}

/** What GCC knows right now. */
export interface BridgeInput {
  game: BridgeGame | null
  profile?: string | null
  streamer?: boolean
  capture?: boolean
  /** Absolute path of the folder clips are saved in. */
  clipsDir?: string | null
  recentClips?: readonly BridgeClip[]
}

export interface BridgeFile {
  version: 1
  updatedAt: string
  game: BridgeGame | null
  profile?: string
  streamer?: boolean
  capture?: boolean
  clipsDir?: string
  recentClips?: BridgeClip[]
}

const text = (v: unknown, what: string, max: number): string => {
  if (typeof v !== 'string' || v.trim() === '') throw new Error(`Vex bridge: ${what} must be a non-empty text`)
  if (v.length > max) throw new Error(`Vex bridge: ${what} is longer than ${max} characters`)
  return v
}

function checkClip(c: BridgeClip, i: number): BridgeClip {
  const file = text(c.file, `recentClips[${i}].file`, 260)
  if (/[\\/]/.test(file)) throw new Error(`Vex bridge: recentClips[${i}].file is a name, not a path`)
  if (Number.isNaN(Date.parse(c.at))) throw new Error(`Vex bridge: recentClips[${i}].at is not a time`)
  const out: BridgeClip = { file, at: new Date(c.at).toISOString() }
  if (c.game !== undefined) out.game = text(c.game, `recentClips[${i}].game`, 120)
  if (c.session !== undefined) out.session = text(c.session, `recentClips[${i}].session`, 120)
  return out
}

/** The file for this input at this time. Throws a sentence for an input the contract does not allow. */
export function buildBridge(input: BridgeInput, nowMs: number): BridgeFile {
  const out: BridgeFile = { version: BRIDGE_VERSION, updatedAt: new Date(nowMs).toISOString(), game: null }
  if (input.game) {
    out.game = { name: text(input.game.name, 'game.name', 120), exe: text(input.game.exe, 'game.exe', 260), running: input.game.running === true }
  }
  if (input.profile) out.profile = text(input.profile, 'profile', 120)
  if (input.streamer !== undefined) out.streamer = input.streamer === true
  if (input.capture !== undefined) out.capture = input.capture === true
  if (input.clipsDir) {
    if (!path.win32.isAbsolute(input.clipsDir)) throw new Error('Vex bridge: clipsDir must be an absolute path')
    out.clipsDir = input.clipsDir
  }
  if (input.recentClips) {
    // Newest last, at most 50: the newest are kept.
    out.recentClips = input.recentClips.slice(-MAX_RECENT_CLIPS).map(checkClip)
  }
  const bytes = Buffer.byteLength(JSON.stringify(out), 'utf8')
  if (bytes > MAX_BRIDGE_BYTES) throw new Error(`Vex bridge: the file would be ${bytes} bytes, over the ${MAX_BRIDGE_BYTES} limit`)
  return out
}

/** Does this say something is going on that Vex must keep hearing about? */
export function isActive(f: BridgeFile): boolean {
  return f.game?.running === true || f.streamer === true || f.capture === true
}

/** The file without its time: two files with the same signature say the same thing. */
export function signature(f: BridgeFile): string {
  return JSON.stringify({ ...f, updatedAt: '' })
}

export interface WriterDeps {
  /** Full path of vex-bridge.json. */
  filePath: string
  now: () => number
  /** What GCC knows right now. */
  read: () => BridgeInput
  /** A failure to read or write: told to the owner, never swallowed. */
  reportError: (message: string) => void
  /** Atomic write; defaults to a temp file beside it and a rename. */
  write?: (filePath: string, body: string) => void
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}

export function writeAtomic(filePath: string, body: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.tmp`
  fs.writeFileSync(tmp, body, 'utf8')
  fs.renameSync(tmp, filePath)
}

export class VexBridgeWriter {
  private lastSig: string | null = null
  private lastWriteAt = 0
  private lastActive = false
  private pending: unknown = null
  private refreshTimer: unknown = null
  private stopped = false
  private readonly write: (filePath: string, body: string) => void
  private readonly setTimer: (fn: () => void, ms: number) => unknown
  private readonly clearTimer: (handle: unknown) => void

  constructor(private readonly d: WriterDeps) {
    this.write = d.write ?? writeAtomic
    this.setTimer = d.setTimer ?? ((fn, ms) => {
      const t = setTimeout(fn, ms)
      t.unref()
      return t
    })
    this.clearTimer = d.clearTimer ?? ((h) => clearTimeout(h as NodeJS.Timeout))
  }

  /** Something may have changed: write the file if it says something new. */
  refresh(): void {
    if (this.stopped) return
    this.flush(false)
  }

  /** The app is quitting: say so once if anything was on, then stop. */
  stop(): void {
    if (this.stopped) return
    this.flush(true)
    this.stopped = true
    this.cancelTimers()
  }

  private cancelTimers(): void {
    if (this.pending !== null) this.clearTimer(this.pending)
    if (this.refreshTimer !== null) this.clearTimer(this.refreshTimer)
    this.pending = null
    this.refreshTimer = null
  }

  /** Writes now, or later when the last write was under a second ago. `force` ignores the gap. */
  private flush(force: boolean): void {
    let file: BridgeFile
    try {
      file = buildBridge(this.d.read(), this.d.now())
    } catch (err) {
      this.d.reportError(`Vex link: ${(err as Error).message}`)
      return
    }
    const sig = signature(file)
    const active = isActive(file)
    const changed = sig !== this.lastSig
    // Nothing changed, and nothing is on that the refresh timer is not already covering: nothing to write.
    // The very first look at an idle GCC writes nothing: no file is "not running".
    const firstIdle = this.lastSig === null && !active
    if (!changed || firstIdle) {
      if (firstIdle) this.lastSig = sig
      this.arm(active)
      return
    }
    const gap = this.d.now() - this.lastWriteAt
    if (!force && gap < MIN_WRITE_GAP_MS) {
      // A change inside the second: written when the second is up.
      if (this.pending === null) {
        this.pending = this.setTimer(() => {
          this.pending = null
          this.refresh()
        }, MIN_WRITE_GAP_MS - gap)
      }
      return
    }
    this.put(file, sig, active)
  }

  private put(file: BridgeFile, sig: string, active: boolean): void {
    try {
      this.write(this.d.filePath, JSON.stringify(file))
    } catch (err) {
      // Not recorded as written: the next change or refresh tries again.
      this.d.reportError(`Vex link: could not write ${this.d.filePath}: ${(err as Error).message}`)
      this.arm(active)
      return
    }
    this.lastSig = sig
    this.lastWriteAt = this.d.now()
    this.lastActive = active
    this.arm(active)
  }

  /** While something is on the file is refreshed; when it goes off, the last write already said so. */
  private arm(active: boolean): void {
    if (this.stopped) return
    if (!active) {
      if (this.refreshTimer !== null) this.clearTimer(this.refreshTimer)
      this.refreshTimer = null
      return
    }
    if (this.refreshTimer !== null) return
    this.refreshTimer = this.setTimer(() => {
      this.refreshTimer = null
      this.heartbeat()
    }, REFRESH_MS)
  }

  /** The same words, a new time, so Vex does not call a running game stale. */
  private heartbeat(): void {
    if (this.stopped) return
    let file: BridgeFile
    try {
      file = buildBridge(this.d.read(), this.d.now())
    } catch (err) {
      this.d.reportError(`Vex link: ${(err as Error).message}`)
      this.arm(this.lastActive)
      return
    }
    const sig = signature(file)
    if (sig !== this.lastSig) {
      this.flush(false)
      return
    }
    if (!isActive(file)) {
      this.arm(false)
      return
    }
    this.put(file, sig, true)
  }
}
