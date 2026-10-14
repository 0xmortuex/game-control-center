/**
 * The real AdvancedOps and the reader behind the Boost page's Advanced section.
 *
 * Reads happen here, in the app, as the normal user. Writes to other processes and to the power
 * plan go through the elevated helper's fixed commands (PrivilegedAdvancedOps). Registry writes
 * are limited to the fixed table in shared/boost2.ts and use reg.exe with an argument list (never
 * a shell). Nothing in this file is a generic "run this" channel.
 */
import os from 'node:os'
import { ExecError, runFile, runPowerShell } from '../exec'
import { emptyWorkingSet } from '../tools/win32-tools'
import {
  NtStatusError,
  STATUS_TIMER_RESOLUTION_NOT_SET,
  getProcessDefaultCpuSets,
  getProcessPowerThrottling,
  queryTimerResolution,
  readSystemCpuSets,
  setTimerResolution
} from '../native/win32'
import { listProcesses } from '../processes/list'
import { listPowerPlans } from '../power/powercfg'
import { priorityLevelFromValue } from '../boost/real-ops'
import {
  POWER_SETTINGS,
  REGISTRY_TARGETS,
  isSafeExePath,
  type InfoRow,
  type PowerSettingKey,
  type RegistryTargetId
} from '../../shared/boost2'
import type { AdvancedOps } from './executor'
import { analyzeTopology, parseCpuSetBuffer, parsePowerQuery, parseRegQuery, type HybridInfo, type ProcRow, type RegRead } from './logic'
import type { PriorityLevel } from '../boost/executor'

export interface PrivilegedAdvancedOps {
  setThrottle(pid: number, controlMask: number, stateMask: number): Promise<void>
  setCpuSets(pid: number, ids: number[]): Promise<void>
  setPowerSetting(scheme: string, key: PowerSettingKey, value: number): Promise<void>
  setPriority(pid: number, level: PriorityLevel): Promise<void>
}

function regTarget(target: RegistryTargetId, valueName: string | null): { key: string; name: string; regType: 'REG_DWORD' | 'REG_SZ' } {
  const def = REGISTRY_TARGETS[target]
  if (def.valueName !== null) {
    if (valueName !== null) throw new Error(`${target} has a fixed value name`)
    return { key: def.key, name: def.valueName, regType: def.regType }
  }
  if (valueName === null || !isSafeExePath(valueName)) throw new Error('the value name must be a plain drive path to an .exe')
  return { key: def.key, name: valueName, regType: def.regType }
}

/** reg.exe exits 1 when the key or value is missing (the text is localised, the code is not). */
export async function readRegValue(key: string, name: string): Promise<RegRead> {
  try {
    const { stdout } = await runFile('reg.exe', ['query', key, '/v', name], 10000)
    return parseRegQuery(stdout, name)
  } catch (err) {
    if (err instanceof ExecError && err.exitCode === 1) return { present: false }
    throw err
  }
}

let nameCache: { at: number; map: Map<number, string> } | null = null
async function processNameOf(pid: number): Promise<string | null> {
  const t = Date.now()
  if (!nameCache || t - nameCache.at > 1500) {
    const map = new Map<number, string>()
    for (const p of await listProcesses()) map.set(p.pid, p.name)
    nameCache = { at: t, map }
  }
  return nameCache.map.get(pid) ?? null
}

/**
 * One timer-resolution request per process, released exactly once. Releasing a request that is
 * not held (it was never made in this run, or was already given back) is already the wanted
 * state, so STATUS_TIMER_RESOLUTION_NOT_SET is success; any other status is raised.
 */
export function createTimerRequests(setTimer: (hundredNs: number, set: boolean) => void): { request(hundredNs: number): void; release(): void } {
  let held = false
  return {
    request(hundredNs) {
      setTimer(hundredNs, true)
      held = true
    },
    release() {
      if (!held) return
      held = false
      try {
        // The request is made by this process, so giving it back needs the same value.
        setTimer(5000, false)
      } catch (err) {
        if (err instanceof NtStatusError && err.status === STATUS_TIMER_RESOLUTION_NOT_SET) return
        held = true
        throw err
      }
    }
  }
}

export function createRealAdvancedOps(privileged: PrivilegedAdvancedOps): AdvancedOps {
  const timer = createTimerRequests((ns, set) => void setTimerResolution(ns, set))
  return {
    processName: processNameOf,
    getThrottle: async (pid) => getProcessPowerThrottling(pid),
    setThrottle: (pid, c, s) => privileged.setThrottle(pid, c, s),
    getPriority: (pid) => priorityLevelFromValue(os.getPriority(pid)),
    setPriority: (pid, level) => privileged.setPriority(pid, level),
    getCpuSets: async (pid) => getProcessDefaultCpuSets(pid),
    setCpuSets: (pid, ids) => privileged.setCpuSets(pid, ids),
    trimWorkingSet: (pid) => emptyWorkingSet(pid),
    getPowerAc: async (scheme, key) => {
      const d = POWER_SETTINGS[key]
      const { stdout } = await runFile('powercfg.exe', ['/query', scheme, d.subgroup, d.setting], 10000)
      return parsePowerQuery(stdout).ac
    },
    setPowerAc: (scheme, key, value) => privileged.setPowerSetting(scheme, key, value),
    readRegistry: async (target, valueName) => {
      const t = regTarget(target, valueName)
      return readRegValue(t.key, t.name)
    },
    writeRegistry: async (target, valueName, data) => {
      const t = regTarget(target, valueName)
      if (t.regType === 'REG_DWORD' && typeof data !== 'number') throw new Error('a DWORD value needs a number')
      if (t.regType === 'REG_SZ' && typeof data !== 'string') throw new Error('a string value needs text')
      await runFile('reg.exe', ['add', t.key, '/v', t.name, '/t', t.regType, '/d', String(data), '/f'], 10000)
    },
    deleteRegistry: async (target, valueName) => {
      const t = regTarget(target, valueName)
      try {
        await runFile('reg.exe', ['delete', t.key, '/v', t.name, '/f'], 10000)
      } catch (err) {
        // Deleting what is not there is the state we want; anything else is an error.
        if (err instanceof ExecError && err.exitCode === 1 && !(await readRegValue(t.key, t.name)).present) return
        throw err
      }
    },
    queryTimer: () => queryTimerResolution().current,
    requestTimer: (hundredNs) => timer.request(hundredNs),
    releaseTimer: () => timer.release()
  }
}

/** Safe mode: reads are real, every change is only logged. */
export function createSafeModeAdvancedOps(log: (line: string) => void): AdvancedOps {
  const real = createRealAdvancedOps({
    setThrottle: async (pid, c, s) => log(`[safe mode] would set throttling of PID ${pid} to control ${c} state ${s}`),
    setCpuSets: async (pid, ids) => log(`[safe mode] would set the CPU set of PID ${pid} to ${ids.join(',') || '(none)'}`),
    setPowerSetting: async (scheme, key, v) => log(`[safe mode] would set ${key} to ${v} on ${scheme}`),
    setPriority: async (pid, level) => log(`[safe mode] would set PID ${pid} priority to ${level}`)
  })
  return {
    ...real,
    trimWorkingSet: (pid) => log(`[safe mode] would trim the working set of PID ${pid}`),
    writeRegistry: async (t, n, d) => log(`[safe mode] would write ${t}${n ? ` (${n})` : ''} = ${String(d)}`),
    deleteRegistry: async (t, n) => log(`[safe mode] would delete ${t}${n ? ` (${n})` : ''}`),
    requestTimer: (ns) => log(`[safe mode] would request a ${ns / 10000} ms timer`),
    releaseTimer: () => log('[safe mode] would release the timer request')
  }
}

// ---- reader ----------------------------------------------------------------------------------------------

export interface AdvancedReader {
  processes(): Promise<ProcRow[]>
  activeScheme(): Promise<string | null>
  topology(): Promise<HybridInfo>
  info(hybrid: HybridInfo): Promise<InfoRow[]>
}

export async function readProcessRows(): Promise<ProcRow[]> {
  const out = await runPowerShell(
    '@(Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, ExecutablePath) | ConvertTo-Json -Compress',
    30000
  )
  const text = out.trim()
  if (text === '') return []
  const parsed: unknown = JSON.parse(text)
  const rows = Array.isArray(parsed) ? parsed : [parsed]
  const result: ProcRow[] = []
  for (const row of rows) {
    const r = row as { ProcessId?: unknown; ParentProcessId?: unknown; Name?: unknown; ExecutablePath?: unknown }
    if (typeof r.ProcessId !== 'number' || typeof r.Name !== 'string') continue
    result.push({
      pid: r.ProcessId,
      ppid: typeof r.ParentProcessId === 'number' ? r.ParentProcessId : 0,
      name: r.Name,
      path: typeof r.ExecutablePath === 'string' ? r.ExecutablePath : null
    })
  }
  return result
}

const OVERLAY_NAMES: Record<string, string> = {
  'ded574b5-45a0-4f42-8737-46345c09c238': 'Best performance',
  '3af9b8d9-7c97-431d-ad78-34a8bfea439f': 'Better performance (the Windows 11 "Balanced" overlay)',
  '961cc777-2547-4f9d-8174-7d86181b8a7a': 'Best power efficiency'
}

export function createRealReader(): AdvancedReader {
  return {
    processes: readProcessRows,
    activeScheme: async () => (await listPowerPlans()).find((p) => p.active)?.guid ?? null,
    topology: async () => {
      try {
        const { buffer, length } = readSystemCpuSets()
        return analyzeTopology(parseCpuSetBuffer(buffer, length))
      } catch (err) {
        return analyzeTopology(null, `The core types could not be read (${(err as Error).message}).`)
      }
    },
    info: async (hybrid) => {
      const rows: InfoRow[] = []
      const safe = async (key: string, name: string): Promise<RegRead | { error: string }> => {
        try {
          return await readRegValue(key, name)
        } catch (err) {
          return { error: (err as Error).message }
        }
      }
      const hags = await safe('HKLM\\SYSTEM\\CurrentControlSet\\Control\\GraphicsDrivers', 'HwSchMode')
      rows.push({
        id: 'hags',
        title: 'Hardware-accelerated GPU scheduling',
        value: 'error' in hags ? `could not be read (${hags.error})` : !hags.present ? 'not set (the driver decides)' : hags.data === 2 ? 'on' : hags.data === 1 ? 'off' : `unknown value ${String(hags.data)}`,
        state: 'error' in hags || !hags.present ? 'unknown' : hags.data === 2 ? 'on' : 'off',
        advice: 'Changes how the GPU queues work. It can lower latency and is required for some frame generation features; on some PCs it costs a little. Turn it on or off in Settings > System > Display > Graphics and measure with the Compare panel. This app never changes it.'
      })
      const hvci = await safe('HKLM\\SYSTEM\\CurrentControlSet\\Control\\DeviceGuard\\Scenarios\\HypervisorEnforcedCodeIntegrity', 'Enabled')
      rows.push({
        id: 'memoryIntegrity',
        title: 'Memory integrity (core isolation)',
        value: 'error' in hvci ? `could not be read (${hvci.error})` : !hvci.present ? 'not configured (off)' : hvci.data === 1 ? 'on' : 'off',
        state: 'error' in hvci ? 'unknown' : hvci.present && hvci.data === 1 ? 'on' : 'off',
        advice: 'A Windows security feature. It can cost a few percent in some CPU-bound games, and none in most. It protects against driver-level malware, so the trade is yours; this app never changes it.'
      })
      const mode = await safe('HKLM\\SYSTEM\\CurrentControlSet\\Control\\Power\\User\\PowerSchemes', 'ActiveOverlayAcPowerScheme')
      const modeName = 'error' in mode ? null : mode.present ? (OVERLAY_NAMES[String(mode.data).toLowerCase()] ?? String(mode.data)) : null
      rows.push({
        id: 'powerMode',
        title: 'Windows power mode (plugged in)',
        value: 'error' in mode ? `could not be read (${mode.error})` : modeName ?? 'not set (Windows default)',
        state: modeName === null ? 'unknown' : /Best performance/.test(modeName) ? 'on' : 'off',
        advice: 'Windows 11\'s Settings > System > Power > Power mode. "Best performance" removes most of the throttling that the power-plan tweaks above also address. This app never changes it.'
      })
      rows.push({
        id: 'cpuTopology',
        title: 'CPU cores',
        value: hybrid.note,
        state: hybrid.hybrid ? 'on' : 'unknown',
        advice: 'Only a hybrid CPU (performance + efficiency cores) can use the "prefer performance cores" tweak.'
      })
      rows.push({
        id: 'windowsBuild',
        title: 'Windows version',
        value: os.release(),
        state: 'unknown',
        advice: 'Since Windows 10 version 2004 a timer-resolution request only counts for the process that makes it.'
      })
      return rows
    }
  }
}
