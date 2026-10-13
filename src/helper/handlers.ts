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
import type { FpsFrameStream, HelperCommand, HelperEvent, HelperResults, WinwsStatus } from '../main/helper/protocol'
import { buildWinwsCommand, winwsExePath } from '../main/bypass/winws-args'
import { listProcesses } from '../main/processes/list'
import { runFile, runPowerShell } from '../main/exec'
import { buildResetDnsScript, buildSetDnsScript } from '../main/network/dns'
import { sha256File } from '../main/helper/setup'
import { isSafeExeName, PresentMonParser, presentMonArgs } from '../main/overlay/presentmon'
import type { PriorityLevel } from '../main/boost/executor'
// boost2: begin
import { POWER_SETTINGS } from '../shared/boost2'
import { setProcessDefaultCpuSets, setProcessPowerThrottling } from '../main/native/win32'
// boost2: end
// zapret: begin
import type { BypassAutostart } from '../main/zapret/autostart'
// zapret: end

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
  presentMon?: { sourceFile: string; prepare: () => Promise<string> }
  // zapret: begin
  /** Registers/removes the logon task. Absent in tests that do not exercise it. */
  autostart?: Pick<BypassAutostart, 'enable' | 'disable'>
  // zapret: end
}

export class HelperHandlers {
  private winws: { child: ChildProcess; pid: number; startedAt: string } | null = null
  private fps: ChildProcess | null = null
  /** Bumped by every start and stop, so a start that was overtaken by a stop knows it. */
  private fpsGeneration = 0
  private readonly fpsStoppedOnPurpose = new WeakSet<ChildProcess>()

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
   * Watch the frames of the program that owns `pid`. PresentMon is asked for the program NAME (read
   * here from the process list, never taken from the app), so a game that restarts under a new
   * PID, or presents from a second process, is still seen; each CSV line carries the PID and swap
   * chain that presented it and the app picks the one that really presents.
   */
  private async startFps(pid: number): Promise<{ pid: number; exe: string }> {
    const gate = this.ctx.presentMon
    if (!gate) throw new Error('this helper was started without PresentMon support')
    const generation = ++this.fpsGeneration
    this.stopFpsProcess()
    const proc = (await listProcesses()).find((p) => p.pid === pid)
    if (!proc) throw new Error(`process ${pid} is not running, so there is nothing to capture`)
    if (!isSafeExeName(proc.name)) throw new Error(`refusing to capture "${proc.name}": not a plain program name`)
    const file = await gate.prepare()
    if (generation !== this.fpsGeneration) throw new Error('the FPS capture was cancelled while it was starting')
    const child = spawn(file, presentMonArgs(proc.name), { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    this.fps = child
    const parser = new PresentMonParser()
    const batch = new Map<string, FpsFrameStream>()
    let stderrTail = ''
    let failure: string | null = null
    const flush = setInterval(() => {
      if (batch.size > 0) {
        this.ctx.emit({ type: 'fps.frames', streams: [...batch.values()] })
        batch.clear()
      }
    }, 250)
    if (child.stdout) {
      readline.createInterface({ input: child.stdout }).on('line', (line) => {
        if (failure !== null) return
        try {
          const f = parser.feed(line)
          if (f === null) return
          const key = `${f.pid}:${f.swapChain}`
          let stream = batch.get(key)
          if (!stream) {
            if (batch.size >= 16) return
            stream = { pid: f.pid, swapChain: f.swapChain.slice(0, 64), frametimesMs: [] }
            batch.set(key, stream)
          }
          if (stream.frametimesMs.length < 4000) stream.frametimesMs.push(Math.round(f.ms * 1000) / 1000)
        } catch (err) {
          failure = (err as Error).message
          child.kill()
        }
      })
    }
    child.stderr?.on('data', (d: Buffer) => {
      stderrTail = (stderrTail + d.toString()).slice(-500)
    })
    child.on('error', (err) => {
      clearInterval(flush)
      if (this.fps === child) this.fps = null
      this.ctx.emit({ type: 'fps.exit', code: null, reason: err.message })
    })
    child.on('exit', (code) => {
      clearInterval(flush)
      if (this.fps === child) this.fps = null
      // A capture the app asked to stop (or replace) is not news.
      if (this.fpsStoppedOnPurpose.has(child)) return
      this.ctx.emit({ type: 'fps.exit', code, reason: failure ?? (stderrTail.trim() || null) })
    })
    return { pid: child.pid ?? -1, exe: proc.name }
  }

  stopFps(): boolean {
    this.fpsGeneration++
    return this.stopFpsProcess()
  }

  private stopFpsProcess(): boolean {
    if (!this.fps) return false
    const child = this.fps
    this.fps = null
    this.fpsStoppedOnPurpose.add(child)
    return child.kill()
  }
}
