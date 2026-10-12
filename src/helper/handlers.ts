/**
 * What the elevated helper actually does for each allowed command.
 * Inputs were already schema-checked by the server; winws arguments are
 * re-validated against the allow-list and winws.exe must match the hash
 * recorded at setup.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import os from 'node:os'
import readline from 'node:readline'
import type { HelperCommand, HelperEvent, HelperResults, WinwsStatus } from '../main/helper/protocol'
import { buildWinwsCommand, winwsExePath } from '../main/bypass/winws-args'
import { listProcesses } from '../main/processes/list'
import { runFile, runPowerShell } from '../main/exec'
import { buildResetDnsScript, buildSetDnsScript } from '../main/network/dns'
import { sha256File } from '../main/helper/setup'
import { findPresentMon, PresentMonParser, presentMonArgs } from '../main/overlay/presentmon'
import type { PriorityLevel } from '../main/boost/executor'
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
  // zapret: begin
  /** Registers/removes the logon task. Absent in tests that do not exercise it. */
  autostart?: Pick<BypassAutostart, 'enable' | 'disable'>
  // zapret: end
}

export class HelperHandlers {
  private winws: { child: ChildProcess; pid: number; startedAt: string } | null = null
  private fps: ChildProcess | null = null
  private readonly presentMon: string | null

  constructor(private readonly ctx: HandlerContext) {
    this.presentMon = findPresentMon(process.env['ProgramFiles'] ?? 'C:\\Program Files')
  }

  async handle(cmd: HelperCommand): Promise<HelperResults[HelperCommand['type']]> {
    switch (cmd.type) {
      case 'hello':
        return { elevated: this.ctx.elevated, zapretDir: this.ctx.zapretDir, presentMon: this.presentMon, pid: process.pid }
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

  private startFps(pid: number): { pid: number } {
    if (!this.presentMon) throw new Error('PresentMon 2.x is not installed under Program Files (see README); FPS is unavailable')
    this.stopFps()
    const child = spawn(this.presentMon, presentMonArgs(pid), { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    this.fps = child
    const parser = new PresentMonParser()
    let batch: number[] = []
    const flush = setInterval(() => {
      if (batch.length > 0) {
        this.ctx.emit({ type: 'fps.frames', frametimesMs: batch })
        batch = []
      }
    }, 250)
    if (child.stdout) {
      readline.createInterface({ input: child.stdout }).on('line', (line) => {
        const ft = parser.feed(line)
        if (ft !== null && batch.length < 5000) batch.push(ft)
      })
    }
    let stderrTail = ''
    child.stderr?.on('data', (d: Buffer) => {
      stderrTail = (stderrTail + d.toString()).slice(-500)
    })
    child.on('error', (err) => {
      clearInterval(flush)
      this.ctx.emit({ type: 'fps.exit', code: null, reason: err.message })
    })
    child.on('exit', (code) => {
      clearInterval(flush)
      if (this.fps === child) this.fps = null
      this.ctx.emit({ type: 'fps.exit', code, reason: stderrTail.trim() || null })
    })
    return { pid: child.pid ?? -1 }
  }

  stopFps(): boolean {
    if (!this.fps) return false
    const child = this.fps
    this.fps = null
    return child.kill()
  }
}
