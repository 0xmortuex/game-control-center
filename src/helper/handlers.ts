/**
 * What the elevated helper actually does for each allowed command.
 * Inputs were already schema-checked by the server; winws arguments are
 * re-validated against the allow-list and winws.exe must match the hash
 * pinned in the helper task (see verifyPinnedWinws).
 */
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import readline from 'node:readline'
import path from 'node:path'
import type { HelperCommand, HelperEvent, HelperResults, WinwsStatus } from '../main/helper/protocol'
import type { FpsTestRaw } from '../shared/fps-diag'
import { buildWinwsCommand, winwsExePath } from '../main/bypass/winws-args'
import { listProcesses } from '../main/processes/list'
import { ExecError, explainWindowsCode, runFile, runPowerShell } from '../main/exec'
import { buildResetDnsScript, buildSetDnsScript } from '../main/network/dns'
import { sha256File } from '../main/helper/setup'
import {
  LIVE_SESSION_NAME,
  TEST_SESSION_NAME,
  isSafeExeName,
  parseOwnSessionName,
  presentMonCaptureArgs,
  sameProgram,
  uniqueSessionName
} from '../main/overlay/presentmon'
import { TEST_SECONDS } from '../main/overlay/fps-diag'
import { PresentMonCapture } from './fps-capture'
import type { PriorityLevel } from '../main/boost/executor'
// boost2: begin
import { POWER_SETTINGS } from '../shared/boost2'
import { setProcessDefaultCpuSets, setProcessPowerThrottling } from '../main/native/win32'
// boost2: end
import { processCreationTime, snapshotProcesses } from '../main/native/win32'
import { TreeMatcher, type CreatedAt, type TreeProcess } from '../main/processes/game-tree'
// diskindex: begin
import { MftScanCancelledError, locateMft, scanMft, type MftSource } from '../main/tools/mft/scan'
import { chunkByBytes } from '../main/tools/mft/chunks'
import { NtfsFormatError } from '../main/tools/mft/ntfs'
// diskindex: end
// zapret: begin
import type { BypassAutostart } from '../main/zapret/autostart'
// zapret: end

/** A live capture that is still silent after this long gets the trace-session check. */
const NO_OUTPUT_CHECK_MS = 8000
const LOGMAN_TIMEOUT_MS = 8000
/** How long a stopped PresentMon gets to exit before its trace session is ended anyway. */
const CHILD_EXIT_WAIT_MS = 3000
/** A sweep ends at most this many leftover sessions (ETW allows about 64 in all). */
const MAX_SWEEP_STOPS = 16

/** What logman said when it failed, with its exit code in words; nothing beyond what Windows' own text and the code say. */
export function describeLogmanFailure(err: unknown): string {
  if (err instanceof ExecError && err.exitCode !== null && !err.timedOut) {
    const words = explainWindowsCode(err.exitCode)
    const out = (err.stdout + ' ' + err.stderr).trim().replace(/\s+/g, ' ').slice(0, 200)
    return `logman exited with code ${words ?? err.exitCode}${words === null ? ' (no text for this code is known to this app)' : ''}${out === '' ? '' : `; it printed: ${out}`}`
  }
  return (err as Error).message
}

/**
 * The bypass gate: winws.exe in the PINNED Zapret folder must have the PINNED SHA-256. Both come
 * from the helper task's arguments, which only an elevated process can change (setup, or the
 * re-registration a Zapret import triggers with one admin prompt). Returns the pinned folder.
 */
export function verifyPinnedWinws(zapretDir: string | null, winwsSha256: string | null): string {
  if (zapretDir === null || winwsSha256 === null) {
    throw new Error(
      'No winws.exe is pinned in the admin helper, so it will not start the bypass. Import Zapret on the Bypass page ("Zapret in the app" > Zapret files); with the helper set up, the import pins the new winws.exe with one admin prompt.'
    )
  }
  const exe = winwsExePath(zapretDir)
  if (!fs.existsSync(exe)) {
    throw new Error(`The winws.exe pinned in the admin helper is missing (${exe}). Import Zapret again on the Bypass page.`)
  }
  if (sha256File(exe) !== winwsSha256) {
    throw new Error(
      'winws.exe differs from the file pinned in the admin helper. If you updated Zapret, import it again on the Bypass page (or run the helper setup again in Settings if you use your own Zapret folder).'
    )
  }
  return zapretDir
}

/** Whether a PID is a running process (signal 0; EPERM means it exists). */
function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export const PRIORITY_VALUES: Record<PriorityLevel, number> = {
  idle: os.constants.priority.PRIORITY_LOW,
  belowNormal: os.constants.priority.PRIORITY_BELOW_NORMAL,
  normal: os.constants.priority.PRIORITY_NORMAL,
  aboveNormal: os.constants.priority.PRIORITY_ABOVE_NORMAL,
  high: os.constants.priority.PRIORITY_HIGH
}

export interface HandlerContext {
  /** Pinned in the helper task (only an elevated process can change it); both null when no Zapret was pinned. */
  zapretDir: string | null
  winwsSha256: string | null
  elevated: boolean
  emit: (event: HelperEvent) => void
  /** The helper's own log file (helper.log): every FPS capture line is written here as well, so a failure is readable from disk. */
  log?: (line: string) => void
  /**
   * PresentMon: the file shipped with the app and the gate that returns a verified copy of it
   * in an admin-only folder (raises with the reason when a check fails). Absent in tests that
   * do not exercise FPS.
   */
  presentMon?: { sourceFile: string; prepare: (note?: (line: string) => void) => Promise<string> }
  /** Replace the process list / process start for the FPS capture (tests). */
  fpsHooks?: {
    listProcesses?: () => Promise<{ name: string; pid: number }[]>
    spawn?: (file: string, args: string[]) => ChildProcess
    /** Length of a test capture in ms (default TEST_SECONDS). */
    testMs?: number
    /** Output of `logman query -ets`, or of `logman query <name> -ets` when called with the arguments (tests). */
    logman?: (args?: readonly string[]) => Promise<string>
    /** How long a live capture may be silent before the helper looks at the trace sessions (default 8 s). */
    noOutputMs?: number
    /** Whether a PID is a running process (default: signal 0); the sweep leaves sessions of other live helpers alone. */
    pidAlive?: (pid: number) => boolean
    /** The process list with parent PIDs and the start time of a PID, for following the game's child programs (tests). */
    processTree?: () => readonly TreeProcess[]
    createdAt?: CreatedAt
  }
  // diskindex: begin
  /** Opens a drive's raw volume for reading, by drive letter. Tests replace it with a volume built in memory. */
  openVolume?: (letter: string) => Promise<Pick<fs.promises.FileHandle, 'read' | 'close'>>
  // diskindex: end
  // zapret: begin
  /** Registers/removes the logon task. Absent in tests that do not exercise it. */
  autostart?: Pick<BypassAutostart, 'enable' | 'disable'>
  // zapret: end
}

export class HelperHandlers {
  private winws: { child: ChildProcess; pid: number; startedAt: string } | null = null
  private fps: { child: ChildProcess; capture: PresentMonCapture; sessionName: string; log: (line: string) => void } | null = null
  /** The running test capture, if any (one at a time). */
  private fpsTest: PresentMonCapture | null = null
  /** Counter in the unique trace session names of this helper. */
  private sessionSeq = 0
  /** Trace sessions this helper started and has not ended yet: the sweep never touches them. */
  private readonly sessions = new Set<string>()
  /** Session cleanups still running (after a stop); a new start and the exit wait for them. */
  private readonly cleanups = new Set<Promise<void>>()
  /** The fixed session names older versions used were ended once already. */
  private legacyEnded = false
  /** Bumped by every start and stop, so a start that was overtaken by a stop knows it. */
  private fpsGeneration = 0
  /** Verifying and copying PresentMon is one job at a time: two starts must not fight over the same temporary file. */
  private prepareChain: Promise<unknown> = Promise.resolve()

  constructor(private readonly ctx: HandlerContext) {}

  async handle(cmd: HelperCommand): Promise<HelperResults[HelperCommand['type']]> {
    switch (cmd.type) {
      case 'hello':
        return { elevated: this.ctx.elevated, zapretDir: this.ctx.zapretDir, presentMon: this.shippedPresentMon(), pid: process.pid }
      case 'winws.start':
        return this.startWinws(cmd.args)
      case 'winws.stop':
        return { stopped: await this.stopWinws() }
      case 'winws.status':
        return this.winwsStatus()
      case 'power.setActive':
        await runFile('powercfg.exe', ['/setactive', cmd.guid])
        return {}
      case 'process.setPriority':
        os.setPriority(cmd.pid, PRIORITY_VALUES[cmd.level])
        return {}
      // boost2: begin
      case 'process.setThrottling':
        setProcessPowerThrottling(cmd.pid, cmd.controlMask, cmd.stateMask)
        return {}
      case 'process.setCpuSets':
        setProcessDefaultCpuSets(cmd.pid, cmd.ids)
        return {}
      case 'power.setSetting': {
        const def = POWER_SETTINGS[cmd.setting]
        await runFile('powercfg.exe', ['/setacvalueindex', cmd.scheme, def.subgroup, def.setting, String(cmd.value)])
        // The value only takes effect when the scheme is activated again (it is already the active one).
        await runFile('powercfg.exe', ['/setactive', cmd.scheme])
        return {}
      }
      // boost2: end
      case 'dns.set':
        await runPowerShell(buildSetDnsScript(cmd.interfaceIndex, cmd.servers))
        return {}
      case 'dns.reset':
        await runPowerShell(buildResetDnsScript(cmd.interfaceIndex))
        return {}
      case 'fps.start':
        return this.startFps(cmd.pid)
      case 'fps.stop':
        return { stopped: this.stopFps() }
      case 'fps.test':
        return this.testFps(cmd.pid)
      // zapret: begin
      case 'bypass.autostart.enable':
        return this.requireAutostart().enable(cmd.profileId)
      case 'bypass.autostart.disable':
        return this.requireAutostart().disable()
      // zapret: end
      // diskindex: begin
      case 'space.mft':
        return this.spaceMft(cmd.job, cmd.drive)
      case 'space.cancel':
        return { cancelled: this.spaceCancel(cmd.job) }
      // diskindex: end
    }
  }

  // diskindex: begin
  /** The disk scan that is running (one at a time). */
  private space: { job: number; abort: AbortController } | null = null

  /**
   * Reads one drive's NTFS file table straight from the volume (read only; this is why the helper is needed: a raw volume opens only with
   * administrator rights) and sends the totals per folder to the app as events, a few hundred entries at a time. Nothing but a drive
   * letter comes in, and nothing is written anywhere. The folder names and sizes go only to the app that owns the pipe.
   */
  private async spaceMft(job: number, drive: string): Promise<HelperResults['space.mft']> {
    if (this.space) throw new Error('A disk scan is already running.')
    const abort = new AbortController()
    this.space = { job, abort }
    const letter = drive.toUpperCase()
    let handle: Pick<fs.promises.FileHandle, 'read' | 'close'> | null = null
    try {
      try {
        handle = await (this.ctx.openVolume ?? ((l) => fs.promises.open(`\\\\.\\${l}:`, 'r')))(letter)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        throw new Error(code === 'ENOENT' ? `Drive ${letter}: was not found.` : `Drive ${letter}: could not be opened for reading (${(err as Error).message}).`, { cause: err })
      }
      const file = handle
      const source: MftSource = {
        async readAt(position, length) {
          const buf = Buffer.allocUnsafe(length)
          const { bytesRead } = await file.read(buf, 0, length, position)
          return buf.subarray(0, bytesRead)
        }
      }
      let located
      try {
        located = await locateMft(source)
      } catch (err) {
        if (err instanceof NtfsFormatError) throw new Error(`Drive ${letter}: is not an NTFS volume the disk index can read (${err.message})`, { cause: err })
        throw err
      }
      const data = await scanMft(source, located, {
        signal: abort.signal,
        onProgress: (p) => this.ctx.emit({ type: 'space.progress', job, records: p.records, total: p.total, files: p.files })
      })
      let sent = 0
      const pause = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
      for (const dirs of chunkByBytes(data.dirs)) {
        if (abort.signal.aborted) throw new MftScanCancelledError()
        this.ctx.emit({ type: 'space.dirs', job, dirs })
        if (++sent % 16 === 0) await pause() // let the pipe drain
      }
      for (const files of chunkByBytes(data.bigFiles)) {
        if (abort.signal.aborted) throw new MftScanCancelledError()
        this.ctx.emit({ type: 'space.files', job, files })
        if (++sent % 16 === 0) await pause()
      }
      return { records: data.stats.records, files: data.stats.files, dirs: data.stats.dirs, elapsedMs: data.stats.elapsedMs }
    } finally {
      if (handle) await handle.close()
      if (this.space?.job === job) this.space = null
    }
  }

  private spaceCancel(job: number): boolean {
    if (!this.space || this.space.job !== job) return false
    this.space.abort.abort()
    return true
  }
  // diskindex: end


  // zapret: begin
  private requireAutostart(): Pick<BypassAutostart, 'enable' | 'disable'> {
    if (!this.ctx.autostart) throw new Error('bypass autostart is not available in this helper')
    return this.ctx.autostart
  }
  // zapret: end

  winwsStatus(): WinwsStatus {
    return this.winws
      ? { running: true, pid: this.winws.pid, startedAt: this.winws.startedAt }
      : { running: false, pid: null, startedAt: null }
  }

  private async startWinws(args: readonly string[]): Promise<{ pid: number }> {
    if (this.winws) throw new Error(`winws is already running (PID ${this.winws.pid})`)
    const others = (await listProcesses()).filter((p) => p.name.toLowerCase() === 'winws.exe')
    if (others.length > 0) {
      throw new Error(`winws.exe is already running outside the app (PID ${others.map((p) => p.pid).join(', ')}); not starting a second one`)
    }
    // Checked right before the start, against the pin in the helper task (not against anything the app sends).
    const zapretDir = verifyPinnedWinws(this.ctx.zapretDir, this.ctx.winwsSha256)
    const cmd = buildWinwsCommand(zapretDir, args)
    const child = spawn(cmd.exe, cmd.args, { cwd: cmd.cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', () => resolve())
      child.once('error', reject)
    })
    const pid = child.pid
    if (pid === undefined) throw new Error('winws started without a PID')
    this.winws = { child, pid, startedAt: new Date().toISOString() }
    const forward = (stream: 'stdout' | 'stderr', source: NodeJS.ReadableStream | null): void => {
      if (!source) return
      readline.createInterface({ input: source }).on('line', (line) => this.ctx.emit({ type: 'winws.output', stream, line }))
    }
    forward('stdout', child.stdout)
    forward('stderr', child.stderr)
    child.on('exit', (code) => {
      if (this.winws?.child === child) this.winws = null
      this.ctx.emit({ type: 'winws.exit', pid, code })
    })
    return { pid }
  }

  /** Stops only the winws this helper started. */
  async stopWinws(): Promise<boolean> {
    const w = this.winws
    if (!w) return false
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`winws (PID ${w.pid}) did not exit within 5 s`)), 5000)
      w.child.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
      if (!w.child.kill()) {
        clearTimeout(timer)
        reject(new Error(`could not stop winws (PID ${w.pid})`))
      }
    })
    return true
  }

  private shippedPresentMon(): string | null {
    const file = this.ctx.presentMon?.sourceFile
    return file !== undefined && fs.existsSync(file) ? file : null
  }

  /**
   * Watch the frames of the program that owns `pid`. The program NAME is read here from the
   * process list (never taken from the app). PresentMon is not limited to that name: every row is
   * counted per program, and only the rows of the named program (or of that PID) become frames,
   * so a game that restarts under a new PID is still followed and "frames, but not from your
   * game" can be told apart from "no frames at all" (see src/helper/fps-capture.ts).
   */
  private preparePresentMon(log: (line: string) => void): Promise<string> {
    const gate = this.ctx.presentMon
    if (!gate) return Promise.reject(new Error('this helper was started without PresentMon support'))
    const job = this.prepareChain.catch(() => undefined).then(() => gate.prepare(log))
    this.prepareChain = job
    return job
  }

  private async startFps(pid: number): Promise<{ pid: number; exe: string; cancelled?: true }> {
    const gate = this.ctx.presentMon
    if (!gate) throw new Error('this helper was started without PresentMon support')
    const generation = ++this.fpsGeneration
    this.stopFpsProcess()
    const proc = (await (this.ctx.fpsHooks?.listProcesses ?? listProcesses)()).find((p) => p.pid === pid)
    if (!proc) throw new Error(`process ${pid} is not running, so there is nothing to capture`)
    if (!isSafeExeName(proc.name)) throw new Error(`refusing to capture "${proc.name}": not a plain program name`)
    const log = this.fpsLogger()
    log(`helper: capture requested for ${proc.name} (PID ${pid}); elevated: ${this.ctx.elevated ? 'yes' : 'no'}`)
    const file = await this.preparePresentMon(log)
    const started = await this.beginLiveCapture({ proc, pid, file, log, generation, attempt: 0 })
    if (started === null) {
      // A stop (or a newer start) arrived while this one was being verified: that is not a failure.
      log('helper: capture start was superseded by a stop or a newer start; nothing was started')
      return { pid: -1, exe: proc.name, cancelled: true }
    }
    return { pid: started.pid, exe: proc.name }
  }

  /**
   * Start one live PresentMon. Order: wait for the cleanup of earlier captures, end leftover trace
   * sessions in a step of their own, and only then start PresentMon under a session name that did
   * not exist before. Returns null when a stop or a newer start overtook this one.
   */
  private async beginLiveCapture(job: {
    proc: { name: string; pid: number }
    pid: number
    file: string
    log: (line: string) => void
    generation: number
    attempt: number
  }): Promise<{ pid: number } | null> {
    const { proc, pid, file, log, generation, attempt } = job
    await Promise.all([...this.cleanups])
    await this.endLegacySessions(log)
    if (generation !== this.fpsGeneration) return null
    const sessionName = this.newSessionName(LIVE_SESSION_NAME)
    const args = presentMonCaptureArgs(sessionName)
    log(`helper: starting ${path.basename(file)} ${args.join(' ')} (attempt ${attempt + 1}; trace session ${sessionName})`)
    const child = this.spawnPresentMon(file, args)
    const capture = new PresentMonCapture(child, {
      target: proc.name,
      targetPid: pid,
      tree: this.treeFor(proc),
      sink: {
        frames: (streams) => this.ctx.emit({ type: 'fps.frames', streams }),
        stats: (stats) => this.ctx.emit({ type: 'fps.stats', stats }),
        log,
        exit: (code, reason) => this.ctx.emit({ type: 'fps.exit', code, reason })
      }
    })
    this.fps = { child, capture, sessionName, log }
    // A capture that has produced nothing after a few seconds: say what the PC's trace sessions look like, once,
    // and (first attempt only) start it again under a fresh session name.
    const silent = setTimeout(() => {
      if (this.fps?.capture !== capture || capture.hasEnded || capture.stats().rows > 0) return
      void this.onSilentCapture(job, capture)
    }, this.ctx.fpsHooks?.noOutputMs ?? NO_OUTPUT_CHECK_MS)
    silent.unref()
    void capture.done.then(() => {
      clearTimeout(silent)
      if (this.fps?.capture !== capture) return
      // PresentMon ended on its own (nobody stopped it): its trace session may be left behind.
      this.fps = null
      this.trackCleanup(this.terminateSession(sessionName, log))
    })
    return { pid: child.pid ?? -1 }
  }

  /** The capture is silent: record why, and once per start try again with a fresh session. */
  private async onSilentCapture(job: Parameters<HelperHandlers['beginLiveCapture']>[0], capture: PresentMonCapture): Promise<void> {
    const { proc, pid, log, generation, attempt } = job
    await this.logSilentCapture(capture, pid, log)
    const stillCurrent = (): boolean => this.fps?.capture === capture && !capture.hasEnded && generation === this.fpsGeneration && capture.stats().rows === 0
    if (!stillCurrent()) return
    if (attempt > 0) {
      log('helper: the second capture is silent too; not starting a third (see the trace session lines above)')
      return
    }
    let gameRuns: boolean
    try {
      gameRuns = (await (this.ctx.fpsHooks?.listProcesses ?? listProcesses)()).some((p) => p.pid === pid)
    } catch (err) {
      log(`helper: not restarting the silent capture: could not list the running programs: ${(err as Error).message}`)
      return
    }
    if (!gameRuns) {
      log(`helper: not restarting the silent capture: ${proc.name} (PID ${pid}) is no longer running`)
      return
    }
    if (!stillCurrent()) return
    log(`helper: capture of ${proc.name} (PID ${pid}) received nothing for ${Math.round((this.ctx.fpsHooks?.noOutputMs ?? NO_OUTPUT_CHECK_MS) / 1000)} s while the game runs; ending its trace session and starting once more under a fresh session name`)
    this.stopFpsProcess()
    await Promise.all([...this.cleanups])
    if (generation !== this.fpsGeneration) {
      log('helper: restart cancelled: a stop or a newer start arrived meanwhile')
      return
    }
    try {
      const again = await this.beginLiveCapture({ ...job, attempt: attempt + 1 })
      if (again === null) log('helper: restart cancelled: a stop or a newer start arrived meanwhile')
    } catch (err) {
      log(`helper: the restart failed: ${(err as Error).message}`)
      this.ctx.emit({ type: 'fps.exit', code: null, reason: `restart of PresentMon failed: ${(err as Error).message}` })
    }
  }

  /** One logger for the capture: the app's capture log (fps.log events) and helper.log. */
  private fpsLogger(prefix = ''): (line: string) => void {
    return (line) => {
      const text = `${prefix}${line}`
      this.ctx.emit({ type: 'fps.log', line: text })
      this.ctx.log?.(`fps: ${text}`)
    }
  }

  private newSessionName(base: string): string {
    const name = uniqueSessionName(base, process.pid, ++this.sessionSeq)
    this.sessions.add(name)
    return name
  }

  private trackCleanup(job: Promise<void>): void {
    this.cleanups.add(job)
    void job.finally(() => this.cleanups.delete(job))
  }

  /**
   * End one ETW trace session by name (`logman stop <name> -ets`). Its exit code and text are
   * logged either way; "not running" is the normal answer for a session that already ended. Never raises.
   */
  private async terminateSession(name: string, log: (line: string) => void): Promise<void> {
    try {
      const out = await this.logman(['stop', name, '-ets'])
      const text = out.trim().replace(/\s+/g, ' ').slice(0, 160)
      log(`helper: trace session ${name} ended (logman stop -ets, exit code 0)${text === '' ? '' : `: ${text}`}`)
    } catch (err) {
      log(`helper: trace session ${name}: ${describeLogmanFailure(err)} (a session that was not running gives this too)`)
    } finally {
      this.sessions.delete(name)
    }
  }

  /** The fixed session names of older versions: ended once per helper, before the first start. */
  private async endLegacySessions(log: (line: string) => void): Promise<void> {
    if (this.legacyEnded) return
    this.legacyEnded = true
    await Promise.all([LIVE_SESSION_NAME, TEST_SESSION_NAME].map((n) => this.terminateSession(n, log)))
  }

  /**
   * Best effort: end every trace session of this app that no live helper owns (left by a PresentMon
   * that was killed, or by a helper that is gone). Sessions of this helper and of other running
   * helpers are left alone, and so is anything whose name is not exactly one of ours. Logged.
   */
  async sweepSessions(): Promise<number> {
    const log = this.fpsLogger()
    let listing: string
    try {
      listing = await this.logman(['query', '-ets'])
    } catch (err) {
      log(`helper: session sweep: could not list the ETW trace sessions: ${describeLogmanFailure(err)}`)
      return 0
    }
    const alive = this.ctx.fpsHooks?.pidAlive ?? defaultPidAlive
    const stale: string[] = []
    for (const line of listing.split(/\r?\n/)) {
      const first = line.trim().split(/\s+/)[0] ?? ''
      const own = parseOwnSessionName(first)
      if (!own || this.sessions.has(own.name)) continue
      if (own.helperPid !== null && own.helperPid !== process.pid && alive(own.helperPid)) continue
      stale.push(own.name)
    }
    if (stale.length === 0) {
      log('helper: session sweep: no leftover GameControlCenter trace session')
      return 0
    }
    log(`helper: session sweep: ending ${Math.min(stale.length, MAX_SWEEP_STOPS)} of ${stale.length} leftover trace session(s): ${stale.slice(0, MAX_SWEEP_STOPS).join(', ')}`)
    for (const name of stale.slice(0, MAX_SWEEP_STOPS)) await this.terminateSession(name, log)
    return Math.min(stale.length, MAX_SWEEP_STOPS)
  }

  /**
   * A bounded capture of the program that owns `pid`, to answer "does FPS capture work on this
   * PC right now?". It uses its own trace session name, so the live capture keeps running, and it
   * ends after TEST_SECONDS. Returns what was counted; the app words the verdict.
   */
  private async testFps(pid: number): Promise<FpsTestRaw> {
    const gate = this.ctx.presentMon
    if (!gate) throw new Error('this helper was started without PresentMon support')
    if (this.fpsTest) throw new Error('an FPS test is already running')
    const proc = (await (this.ctx.fpsHooks?.listProcesses ?? listProcesses)()).find((p) => p.pid === pid)
    if (!proc) throw new Error(`process ${pid} is not running, so there is nothing to test`)
    if (!isSafeExeName(proc.name)) throw new Error(`refusing to capture "${proc.name}": not a plain program name`)
    const log = this.fpsLogger('test: ')
    const testMs = this.ctx.fpsHooks?.testMs ?? TEST_SECONDS * 1000
    log(`capture of ${proc.name} (PID ${pid}) for ${testMs / 1000} s`)
    const file = await this.preparePresentMon(log)
    if (this.fpsTest) throw new Error('an FPS test is already running')
    await this.endLegacySessions(log)
    const sessionName = this.newSessionName(TEST_SESSION_NAME)
    const args = presentMonCaptureArgs(sessionName)
    log(`starting ${path.basename(file)} ${args.join(' ')} (trace session ${sessionName})`)
    const child = this.spawnPresentMon(file, args)
    let spawned = false
    child.once('spawn', () => {
      spawned = true
    })
    const capture = new PresentMonCapture(child, {
      target: proc.name,
      targetPid: pid,
      tree: this.treeFor(proc),
      sink: { frames: () => undefined, stats: () => undefined, log, exit: () => undefined }
    })
    this.fpsTest = capture
    try {
      const ended = await Promise.race([capture.done, new Promise<null>((resolve) => setTimeout(() => resolve(null), testMs))])
      let result = ended
      if (ended === null) {
        capture.stop()
        result = await Promise.race([capture.done, new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000))])
      }
      const endedEarly = ended !== null
      if (!endedEarly && capture.stats().rows === 0) await this.logSilentCapture(capture, pid, log)
      const stats = capture.stats()
      log(`finished: ${stats.rows} rows, ${stats.matchedRows} for the game, ${stats.bytes} bytes${endedEarly ? `, PresentMon ended by itself (exit code ${ended.code ?? 'none'})` : ''}`)
      return {
        exe: proc.name,
        targetPid: pid,
        seconds: testMs / 1000,
        spawned,
        startError: ended !== null && !spawned ? (ended.error ?? 'PresentMon could not be started') : null,
        endedEarly,
        exitCode: endedEarly ? ended.code : (result?.code ?? null),
        stderr: capture.recentStderr(),
        preamble: capture.recentPreamble(),
        stats,
        avgFps: capture.averageFps()
      }
    } finally {
      this.fpsTest = null
      // PresentMon was stopped with TerminateProcess, which cannot close its ETW session: end it here.
      await this.terminateSession(sessionName, log)
    }
  }

  /**
   * PresentMon has been running without printing a row. Records the facts that tell why, each
   * from its own source: the PresentMon process, the ETW trace sessions that mention PresentMon
   * or this app (`logman query -ets`, bounded), and other PresentMon programs that are running.
   * Never changes anything.
   */
  private async logSilentCapture(capture: PresentMonCapture, targetPid: number, log: (line: string) => void): Promise<void> {
    const p = capture.stats().process
    log(
      `helper: no output from PresentMon yet: ${p ? `process ${p.alive ? 'running' : 'exited'}${p.pid ? ` (PID ${p.pid})` : ''}, ${Math.round(p.ageMs / 1000)} s old` : 'process state unknown'}, ${capture.stats().bytes} bytes, CSV header ${capture.stats().headerSeen ? 'received' : 'not received'}; game PID ${targetPid}`
    )
    try {
      const out = await this.logman(['query', '-ets'])
      const lines = out.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '')
      const sessions = lines.filter((l) => /\bRunning\s*$/i.test(l))
      const mine = lines.filter((l) => /presentmon|gamecontrolcenter/i.test(l))
      log(
        mine.length === 0
          ? `helper: ETW trace sessions (logman query -ets): ${sessions.length} running, none mentions PresentMon or GameControlCenter`
          : `helper: ETW trace sessions (logman query -ets): ${sessions.length} running; mentioning PresentMon/GameControlCenter: ${mine.slice(0, 8).map((l) => l.slice(0, 120)).join(' | ')}`
      )
    } catch (err) {
      log(`helper: could not list the ETW trace sessions: ${describeLogmanFailure(err)}`)
      // The full listing failed; asking for this app's own two sessions by name is a different question that logman may still answer.
      for (const name of [LIVE_SESSION_NAME, TEST_SESSION_NAME]) {
        try {
          await this.logman(['query', name, '-ets'])
          log(`helper: logman query ${name} -ets: the session exists`)
        } catch (named) {
          log(`helper: logman query ${name} -ets: ${describeLogmanFailure(named)}`)
        }
      }
    }
    try {
      const others = (await (this.ctx.fpsHooks?.listProcesses ?? listProcesses)()).filter((x) => /presentmon/i.test(x.name) && x.pid !== (p?.pid ?? -1))
      log(
        others.length === 0
          ? 'helper: no other PresentMon program is running'
          : `helper: other PresentMon programs running: ${others.slice(0, 8).map((x) => `${x.name} (PID ${x.pid})`).join(', ')}; they can hold the trace`
      )
    } catch (err) {
      log(`helper: could not list the running programs: ${(err as Error).message}`)
    }
  }

  /** Which presenting programs count as the game's children: those that descend from the watched program. */
  private treeFor(proc: { name: string; pid: number }): { match: (pid: number) => number | null } {
    const hooks = this.ctx.fpsHooks
    return new TreeMatcher({
      read: hooks?.processTree ?? snapshotProcesses,
      createdAt: hooks?.createdAt ?? processCreationTime,
      now: Date.now,
      isGameName: (name) => sameProgram(name, proc.name),
      knownPids: [proc.pid]
    })
  }

  private async logman(args: readonly string[]): Promise<string> {
    const hook = this.ctx.fpsHooks?.logman
    return hook ? hook(args) : (await runFile('logman.exe', args, LOGMAN_TIMEOUT_MS)).stdout
  }

  private spawnPresentMon(file: string, args: string[]): ChildProcess {
    const hook = this.ctx.fpsHooks?.spawn
    return hook ? hook(file, args) : spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  }

  /** Stops the live capture (a running test capture is left alone). */
  stopFps(): boolean {
    this.fpsGeneration++
    return this.stopFpsProcess()
  }

  /** Stops the live capture and a test capture: the app is going away. */
  async stopAllFps(): Promise<void> {
    this.stopFps()
    this.fpsTest?.stop()
    await Promise.all([...this.cleanups])
    // A test capture ends its own session in its finally block; any session still listed is ended here.
    const log = this.fpsLogger()
    await Promise.all([...this.sessions].map((n) => this.terminateSession(n, log)))
  }

  private stopFpsProcess(): boolean {
    if (!this.fps) return false
    const { capture, sessionName, log } = this.fps
    this.fps = null
    const stopped = capture.stop()
    // The stopped PresentMon cannot close its own ETW session: end it once PresentMon is gone (bounded wait).
    this.trackCleanup(
      (async () => {
        await Promise.race([capture.done, new Promise<void>((resolve) => setTimeout(resolve, CHILD_EXIT_WAIT_MS).unref())])
        await this.terminateSession(sessionName, log)
      })()
    )
    return stopped
  }
}
