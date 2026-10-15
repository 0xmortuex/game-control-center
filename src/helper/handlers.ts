/**
 * What the elevated helper actually does for each allowed command.
 * Inputs were already schema-checked by the server; winws arguments are
 * re-validated against the allow-list and winws.exe must match the hash
 * recorded at setup.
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
import { LIVE_SESSION_NAME, TEST_SESSION_NAME, isSafeExeName, presentMonCaptureArgs, sameProgram } from '../main/overlay/presentmon'
import { TEST_SECONDS } from '../main/overlay/fps-diag'
import { PresentMonCapture } from './fps-capture'
import type { PriorityLevel } from '../main/boost/executor'
// boost2: begin
import { POWER_SETTINGS } from '../shared/boost2'
import { setProcessDefaultCpuSets, setProcessPowerThrottling } from '../main/native/win32'
// boost2: end
import { processCreationTime, snapshotProcesses } from '../main/native/win32'
import { TreeMatcher, type CreatedAt, type TreeProcess } from '../main/processes/game-tree'
// zapret: begin
import type { BypassAutostart } from '../main/zapret/autostart'
// zapret: end

/** A live capture that is still silent after this long gets the trace-session check. */
const NO_OUTPUT_CHECK_MS = 8000
const LOGMAN_TIMEOUT_MS = 8000

/** What logman said when it failed, with its exit code in words; nothing beyond what Windows' own text and the code say. */
export function describeLogmanFailure(err: unknown): string {
  if (err instanceof ExecError && err.exitCode !== null && !err.timedOut) {
    const words = explainWindowsCode(err.exitCode)
    const out = (err.stdout + ' ' + err.stderr).trim().replace(/\s+/g, ' ').slice(0, 200)
    return `logman exited with code ${words ?? err.exitCode}${words === null ? ' (no text for this code is known to this app)' : ''}${out === '' ? '' : `; it printed: ${out}`}`
  }
  return (err as Error).message
}

export const PRIORITY_VALUES: Record<PriorityLevel, number> = {
  idle: os.constants.priority.PRIORITY_LOW,
  belowNormal: os.constants.priority.PRIORITY_BELOW_NORMAL,
  normal: os.constants.priority.PRIORITY_NORMAL,
  aboveNormal: os.constants.priority.PRIORITY_ABOVE_NORMAL,
  high: os.constants.priority.PRIORITY_HIGH
}

export interface HandlerContext {
  zapretDir: string
  winwsSha256: string
  elevated: boolean
  emit: (event: HelperEvent) => void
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
    /** The process list with parent PIDs and the start time of a PID, for following the game's child programs (tests). */
    processTree?: () => readonly TreeProcess[]
    createdAt?: CreatedAt
  }
  // zapret: begin
  /** Registers/removes the logon task. Absent in tests that do not exercise it. */
  autostart?: Pick<BypassAutostart, 'enable' | 'disable'>
  // zapret: end
}

export class HelperHandlers {
  private winws: { child: ChildProcess; pid: number; startedAt: string } | null = null
  private fps: { child: ChildProcess; capture: PresentMonCapture } | null = null
  /** The running test capture, if any (one at a time). */
  private fpsTest: PresentMonCapture | null = null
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
    }
  }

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
    const actualHash = sha256File(winwsExePath(this.ctx.zapretDir))
    if (actualHash !== this.ctx.winwsSha256) {
      throw new Error('winws.exe differs from the file recorded at setup. If you updated Zapret, run the helper setup again.')
    }
    const cmd = buildWinwsCommand(this.ctx.zapretDir, args)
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
    const log = (line: string): void => this.ctx.emit({ type: 'fps.log', line })
    log(`helper: capture requested for ${proc.name} (PID ${pid}); elevated: ${this.ctx.elevated ? 'yes' : 'no'}`)
    const file = await this.preparePresentMon(log)
    if (generation !== this.fpsGeneration) {
      // A stop (or a newer start) arrived while this one was being verified: that is not a failure.
      log('helper: capture start was superseded by a stop or a newer start; nothing was started')
      return { pid: -1, exe: proc.name, cancelled: true }
    }
    const args = presentMonCaptureArgs(LIVE_SESSION_NAME)
    log(`helper: starting ${path.basename(file)} ${args.join(' ')}`)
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
    this.fps = { child, capture }
    // A capture that has produced nothing after a few seconds: say what the PC's trace sessions look like, once.
    const silent = setTimeout(() => {
      if (this.fps?.capture !== capture || capture.hasEnded || capture.stats().rows > 0) return
      void this.logSilentCapture(capture, pid, log)
    }, this.ctx.fpsHooks?.noOutputMs ?? NO_OUTPUT_CHECK_MS)
    silent.unref()
    void capture.done.then(() => {
      clearTimeout(silent)
      if (this.fps?.capture === capture) this.fps = null
    })
    return { pid: child.pid ?? -1, exe: proc.name }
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
    const log = (line: string): void => this.ctx.emit({ type: 'fps.log', line: `test: ${line}` })
    const testMs = this.ctx.fpsHooks?.testMs ?? TEST_SECONDS * 1000
    log(`capture of ${proc.name} (PID ${pid}) for ${testMs / 1000} s`)
    const file = await this.preparePresentMon(log)
    if (this.fpsTest) throw new Error('an FPS test is already running')
    const args = presentMonCaptureArgs(TEST_SESSION_NAME)
    log(`starting ${path.basename(file)} ${args.join(' ')}`)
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
  stopAllFps(): void {
    this.stopFps()
    this.fpsTest?.stop()
  }

  private stopFpsProcess(): boolean {
    if (!this.fps) return false
    const { capture } = this.fps
    this.fps = null
    return capture.stop()
  }
}
