/**
 * One PresentMon process and everything read from it: the CSV on stdout, the messages on stderr,
 * how it ended. Used by the admin helper for the live capture and for the bounded test capture.
 * The child is passed in (a real process, or a fake with two streams in tests).
 *
 * What it keeps: the frames of the game (by program name, case and ".exe" ignored, or by the PID
 * the capture was started for), and counts of every row of every program so "no frames" can be
 * told apart from "frames, but not from your game".
 */
import { EventEmitter } from 'node:events'
import readline from 'node:readline'
import type { Readable } from 'node:stream'
import type { FpsCaptureStats, FpsFollowed } from '../shared/fps-diag'
import type { FpsFrameStream } from '../main/helper/protocol'
import { StatsAccumulator } from '../main/overlay/fps-diag'
import { PresentMonParser, sameProgram } from '../main/overlay/presentmon'

/** What a capture needs from the process: two output streams, a way to end it, and its events. */
export interface CaptureChild extends EventEmitter {
  stdout: Readable | null
  stderr: Readable | null
  pid?: number | undefined
  kill(): boolean
}

export interface CaptureSink {
  frames(streams: FpsFrameStream[]): void
  stats(stats: FpsCaptureStats): void
  log(line: string): void
  /** PresentMon ended or could not run, and nobody asked it to. */
  exit(code: number | null, reason: string | null): void
}

export interface CaptureOptions {
  /** The program the capture is for (the library's name for it, or the one read from the PID). */
  target: string
  /** The PID the capture was started for; its frames count even when PresentMon cannot name it. */
  targetPid: number
  sink: CaptureSink
  /**
   * Tells which game PID a presenting PID descends from (null when none). Rows of such a child
   * count as the game's, so a launcher or stub in the library still gets the frames of the program
   * it started. Absent: only the program name and the PID above match.
   */
  tree?: { match: (pid: number) => number | null }
  /** Frame flush and stats interval; tests pass small numbers. */
  flushMs?: number
  statsMs?: number
  now?: () => number
}

const MAX_STDERR_LINES = 8
const MAX_STDERR_LOGGED = 40
const MAX_PREAMBLE_LINES = 6
const MAX_STREAMS_PER_BATCH = 16
const MAX_FRAMES_PER_STREAM = 4000

export class PresentMonCapture {
  private readonly parser = new PresentMonParser()
  private readonly acc = new StatsAccumulator()
  private readonly batch = new Map<string, FpsFrameStream>()
  private readonly stderrLines: string[] = []
  private readonly preamble: string[] = []
  private readonly flushTimer: NodeJS.Timeout
  private readonly statsTimer: NodeJS.Timeout
  private failure: string | null = null
  private loggedFirstRow = false
  private stderrSeen = 0
  private stoppedOnPurpose = false
  private ended = false
  private frameMsSum = 0
  private frameCount = 0
  private readonly createdAt: number
  /** Child programs whose frames were counted as the game's, by PID. */
  private readonly followed = new Map<number, FpsFollowed>()
  private treeFailure: string | null = null
  private firstByteAt: number | null = null
  private exited: { code: number | null; signal: string | null } | null = null
  /** Resolves when PresentMon is gone (exit or failed start); the value is how it ended. */
  readonly done: Promise<{ code: number | null; error: string | null; onPurpose: boolean }>
  private finish!: (v: { code: number | null; error: string | null; onPurpose: boolean }) => void

  constructor(
    private readonly child: CaptureChild,
    private readonly opts: CaptureOptions
  ) {
    this.done = new Promise((resolve) => {
      this.finish = resolve
    })
    this.createdAt = this.now()
    this.flushTimer = setInterval(() => this.flush(), opts.flushMs ?? 250)
    this.statsTimer = setInterval(() => opts.sink.stats(this.snapshot()), opts.statsMs ?? 1000)
    this.flushTimer.unref()
    this.statsTimer.unref()

    if (child.stdout) {
      child.stdout.on('data', (d: Buffer | string) => {
        if (this.firstByteAt === null) {
          this.firstByteAt = this.now()
          opts.sink.log(`PresentMon's first output arrived ${this.firstByteAt - this.createdAt} ms after it was started (${Buffer.byteLength(d)} bytes)`)
        }
        this.acc.addBytes(Buffer.byteLength(d))
      })
      readline.createInterface({ input: child.stdout }).on('line', (line) => this.onStdoutLine(line))
    }
    if (child.stderr) {
      readline.createInterface({ input: child.stderr }).on('line', (line) => {
        const t = line.trim()
        if (t === '') return
        this.stderrLines.push(t)
        if (this.stderrLines.length > MAX_STDERR_LINES) this.stderrLines.shift()
        this.stderrSeen++
        if (this.stderrSeen <= MAX_STDERR_LOGGED) opts.sink.log(`PresentMon stderr: ${t.slice(0, 300)}`)
        else if (this.stderrSeen === MAX_STDERR_LOGGED + 1) opts.sink.log('PresentMon stderr: further lines are not logged')
      })
    }
    child.once('spawn', () => {
      opts.sink.log(`PresentMon process started: PID ${child.pid ?? 'unknown'}`)
    })
    child.on('error', (err: Error) => {
      this.end(null, err.message)
    })
    // 'exit' can come before the last output has been read; 'close' comes after it. The timer is
    // only for a child whose streams never close.
    child.on('exit', (code: number | null, signal?: string | null) => {
      this.exited = { code, signal: signal ?? null }
      setTimeout(() => this.end(code, null), 500).unref()
    })
    child.on('close', (code: number | null, signal?: string | null) => {
      this.exited ??= { code, signal: signal ?? null }
      this.end(code, null)
    })
  }

  private now(): number {
    return (this.opts.now ?? Date.now)()
  }

  /** The counts plus what is known about the PresentMon process. */
  private snapshot(): FpsCaptureStats {
    return {
      ...this.acc.snapshot(),
      process: {
        pid: this.child.pid ?? null,
        alive: this.exited === null && !this.ended,
        exitCode: this.exited?.code ?? null,
        signal: this.exited?.signal ?? null,
        firstByteMs: this.firstByteAt === null ? null : this.firstByteAt - this.createdAt,
        ageMs: this.now() - this.createdAt
      },
      ...(this.followed.size > 0 ? { followed: [...this.followed.values()].sort((a, b) => b.rows - a.rows).slice(0, 8) } : {})
    }
  }

  /** Whether a presenting PID descends from the game; a process list that cannot be read is said once and not retried. */
  private isGameChild(pid: number, app: string): boolean {
    const tree = this.opts.tree
    if (!tree || this.treeFailure !== null) return false
    let root: number | null
    try {
      root = tree.match(pid)
    } catch (err) {
      this.treeFailure = (err as Error).message
      this.opts.sink.log(`could not read the process tree (${this.treeFailure}); frames of programs started by ${this.opts.target} are not followed`)
      return false
    }
    if (root === null) return false
    const known = this.followed.get(pid)
    if (known) {
      known.rows++
      return true
    }
    if (this.followed.size >= 8) return true
    const name = app === '' ? '(no name)' : app.slice(0, 120)
    this.followed.set(pid, { pid, name, parentName: this.opts.target.slice(0, 120), rows: 1 })
    this.opts.sink.log(
      this.followed.size === 1
        ? `frames come from ${name} (a child of ${this.opts.target}); using it for FPS`
        : `frames also come from ${name} (a child of ${this.opts.target}); the stream with the most frames is used for FPS`
    )
    return true
  }

  private onStdoutLine(line: string): void {
    if (this.failure !== null) return
    const hadHeader = this.parser.hasHeader()
    try {
      const row = this.parser.feedRow(line)
      if (!hadHeader && this.parser.hasHeader()) {
        this.acc.markHeader()
        this.opts.sink.log(`CSV header received: ${this.parser.columnCount()} columns, frame time column "${this.parser.frameTimeColumn() ?? ''}"`)
        this.opts.sink.stats(this.snapshot())
        return
      }
      if (row === null) {
        const t = line.trim()
        if (!hadHeader && t !== '' && this.preamble.length < MAX_PREAMBLE_LINES) {
          this.preamble.push(t.slice(0, 300))
          this.opts.sink.log(`PresentMon stdout (before the CSV header): ${t.slice(0, 300)}`)
        }
        return
      }
      const own = sameProgram(row.app, this.opts.target) || (row.pid !== null && row.pid === this.opts.targetPid)
      const matched = own || (row.pid !== null && this.isGameChild(row.pid, row.app))
      const usable = row.ms !== null && row.pid !== null && row.swapChain !== ''
      this.acc.addRow(row.app, matched, usable)
      if (!this.loggedFirstRow) {
        this.loggedFirstRow = true
        this.opts.sink.log(`first row: ${row.app || '(no name)'}, PID ${row.pid ?? '?'}, frame time ${row.ms === null ? 'NA' : `${row.ms} ms`}${matched ? ' (the game)' : ' (not the game)'}`)
        this.opts.sink.stats(this.snapshot())
      }
      if (!matched || !usable || row.ms === null || row.pid === null) return
      this.frameMsSum += row.ms
      this.frameCount++
      const key = `${row.pid}:${row.swapChain}`
      let stream = this.batch.get(key)
      if (!stream) {
        if (this.batch.size >= MAX_STREAMS_PER_BATCH) return
        stream = { pid: row.pid, swapChain: row.swapChain.slice(0, 64), frametimesMs: [] }
        this.batch.set(key, stream)
      }
      if (stream.frametimesMs.length < MAX_FRAMES_PER_STREAM) stream.frametimesMs.push(Math.round(row.ms * 1000) / 1000)
    } catch (err) {
      this.failure = (err as Error).message
      this.opts.sink.log(`stopping: ${this.failure}`)
      this.child.kill()
    }
  }

  /** Send the frames collected since the last flush. */
  flush(): void {
    if (this.batch.size === 0) return
    this.opts.sink.frames([...this.batch.values()])
    this.batch.clear()
  }

  private end(code: number | null, error: string | null): void {
    if (this.ended) return
    this.ended = true
    clearInterval(this.flushTimer)
    clearInterval(this.statsTimer)
    const onPurpose = this.stoppedOnPurpose
    // A capture the app replaced or stopped says nothing more: its last counts would only be read as the new one's.
    if (!onPurpose) {
      this.flush()
      this.opts.sink.stats(this.snapshot())
      const tail = this.stderrLines.join(' | ').slice(-500)
      const reason = this.failure ?? error ?? (tail === '' ? null : tail)
      const signal = this.exited?.signal ? `, signal ${this.exited.signal}` : ''
      this.opts.sink.log(error !== null ? `PresentMon could not run: ${error}` : `PresentMon exited on its own, exit code ${code ?? 'none'}${signal}, ${Math.round((this.now() - this.createdAt) / 1000)} s after it started${reason ? `: ${reason}` : ''}`)
      this.opts.sink.exit(code, reason)
    }
    this.finish({ code, error: this.failure ?? error, onPurpose })
  }

  /** End PresentMon because the app (or the end of a test) asked for it. */
  stop(): boolean {
    if (this.ended) return false
    this.stoppedOnPurpose = true
    return this.child.kill()
  }

  stats(): FpsCaptureStats {
    return this.snapshot()
  }

  /** Average FPS of the game's frames since the capture started; null with none. */
  averageFps(): number | null {
    return this.frameCount > 0 && this.frameMsSum > 0 ? (1000 * this.frameCount) / this.frameMsSum : null
  }

  recentStderr(): string[] {
    return [...this.stderrLines]
  }

  recentPreamble(): string[] {
    return [...this.preamble]
  }

  get hasEnded(): boolean {
    return this.ended
  }
}
