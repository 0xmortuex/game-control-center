/**
 * The real BoostOps. Every process action takes a PID that the boost plan
 * resolved from the owner's chosen exe names; nothing here matches by name.
 * Priority and power plan go through the elevated helper.
 */
import { spawn } from 'node:child_process'
import os from 'node:os'
import { ExecError, runFile } from '../exec'
import { getProcessPaths } from '../processes/list'
import { resumeProcess, suspendProcess } from '../native/win32'
import type { BoostOps, PriorityLevel } from './executor'
import { t } from '../i18n'

export interface PrivilegedOps {
  setPriority(pid: number, level: PriorityLevel): Promise<void>
  setPowerPlan(guid: string): Promise<void>
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return false
    if (code === 'EPERM') return true // exists, just not ours to signal
    throw err
  }
}

/** Map os.getPriority's value back to a Windows priority class. */
export function priorityLevelFromValue(value: number): PriorityLevel {
  const p = os.constants.priority
  if (value >= p.PRIORITY_LOW) return 'idle'
  if (value >= p.PRIORITY_BELOW_NORMAL) return 'belowNormal'
  if (value >= p.PRIORITY_NORMAL) return 'normal'
  if (value >= p.PRIORITY_ABOVE_NORMAL) return 'aboveNormal'
  return 'high'
}

async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true
    await new Promise((r) => setTimeout(r, 150))
  }
  return !isAlive(pid)
}

/**
 * Close one process by PID: ask it to close (taskkill without /F sends
 * WM_CLOSE), wait up to graceMs, then terminate it. Throws if it survives.
 */
export async function closeProcessByPid(pid: number, graceMs = 5000): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 4) throw new Error(`refusing to close PID ${pid}`)
  if (!isAlive(pid)) return
  try {
    await runFile('taskkill.exe', ['/PID', String(pid)], 10000)
  } catch (err) {
    // Exit code 1 = "can only be terminated forcefully" (console apps, apps
    // without a window). That is expected; we force it below after the grace time.
    if (!(err instanceof ExecError && err.exitCode === 1)) throw err
  }
  if (await waitForExit(pid, graceMs)) return
  try {
    process.kill(pid)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err
  }
  if (!(await waitForExit(pid, 3000))) throw new Error(t('boost.error.stillRunning', { pid: String(pid) }))
}

export function launchDetached(exePath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(exePath, [], { detached: true, stdio: 'ignore', windowsHide: false })
    child.once('error', reject)
    child.once('spawn', () => {
      child.unref()
      resolve()
    })
  })
}

export function createRealBoostOps(privileged: PrivilegedOps): BoostOps {
  return {
    getProcessPaths,
    getPriority: (pid) => priorityLevelFromValue(os.getPriority(pid)),
    setPriority: (pid, level) => privileged.setPriority(pid, level),
    setPowerPlan: (guid) => privileged.setPowerPlan(guid),
    closeProcess: (pid) => closeProcessByPid(pid),
    suspendProcess,
    resumeProcess,
    isAlive,
    launch: launchDetached
  }
}

/**
 * Safe mode (screenshots, demos): reads are real, every change is only
 * logged. Used when GCC_SAFE_MODE=1.
 */
export function createSafeModeBoostOps(log: (line: string) => void): BoostOps {
  return {
    getProcessPaths,
    getPriority: (pid) => priorityLevelFromValue(os.getPriority(pid)),
    setPriority: async (pid, level) => log(`[safe mode] would set PID ${pid} priority to ${level}`),
    setPowerPlan: async (guid) => log(`[safe mode] would switch power plan to ${guid}`),
    closeProcess: async (pid) => log(`[safe mode] would close PID ${pid}`),
    suspendProcess: (pid) => log(`[safe mode] would suspend PID ${pid}`),
    resumeProcess: (pid) => log(`[safe mode] would resume PID ${pid}`),
    isAlive,
    launch: async (p) => log(`[safe mode] would relaunch ${p}`)
  }
}
