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
import { t } from '../i18n'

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

/** The Windows 11 power mode overlays, by GUID. The GUID decides; the name is only for the page. */
const OVERLAY_MODES: Record<string, 'best' | 'better' | 'efficiency'> = {
  'ded574b5-45a0-4f42-8737-46345c09c238': 'best',
  '3af9b8d9-7c97-431d-ad78-34a8bfea439f': 'better',
  '961cc777-2547-4f9d-8174-7d86181b8a7a': 'efficiency'
}

/** The "Windows power mode" row's value and state from the ActiveOverlayAcPowerScheme value. "on" means Best performance, recognised by its GUID. */
export function powerModeInfo(mode: RegRead | { error: string }): { value: string; state: 'on' | 'off' | 'unknown' } {
  if ('error' in mode) return { value: t('tune.info.couldNotRead', { error: mode.error }), state: 'unknown' }
  if (!mode.present) return { value: t('tune.info.mode.notSet'), state: 'unknown' }
  const raw = String(mode.data)
  const known = OVERLAY_MODES[raw.toLowerCase()]
  if (known === undefined) return { value: raw, state: 'off' }
  return { value: t(`tune.info.mode.${known}`), state: known === 'best' ? 'on' : 'off' }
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
        return analyzeTopology(null, t('tune.topo.unreadableWhy', { error: (err as Error).message }))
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
        title: t('tune.info.hags.title'),
        value:
          'error' in hags
            ? t('tune.info.couldNotRead', { error: hags.error })
            : !hags.present
              ? t('tune.info.hags.notSet')
              : hags.data === 2
                ? t('tune.info.on')
                : hags.data === 1
                  ? t('tune.info.off')
                  : t('tune.info.hags.unknown', { value: String(hags.data) }),
        state: 'error' in hags || !hags.present ? 'unknown' : hags.data === 2 ? 'on' : 'off',
        advice: t('tune.info.hags.advice')
      })
      const hvci = await safe('HKLM\\SYSTEM\\CurrentControlSet\\Control\\DeviceGuard\\Scenarios\\HypervisorEnforcedCodeIntegrity', 'Enabled')
      rows.push({
        id: 'memoryIntegrity',
        title: t('tune.info.hvci.title'),
        value: 'error' in hvci ? t('tune.info.couldNotRead', { error: hvci.error }) : !hvci.present ? t('tune.info.hvci.notConfigured') : hvci.data === 1 ? t('tune.info.on') : t('tune.info.off'),
        state: 'error' in hvci ? 'unknown' : hvci.present && hvci.data === 1 ? 'on' : 'off',
        advice: t('tune.info.hvci.advice')
      })
      const mode = await safe('HKLM\\SYSTEM\\CurrentControlSet\\Control\\Power\\User\\PowerSchemes', 'ActiveOverlayAcPowerScheme')
      rows.push({
        id: 'powerMode',
        title: t('tune.info.mode.title'),
        ...powerModeInfo(mode),
        advice: t('tune.info.mode.advice')
      })
      rows.push({
        id: 'cpuTopology',
        title: t('tune.info.cpu.title'),
        value: hybrid.note,
        state: hybrid.hybrid ? 'on' : 'unknown',
        advice: t('tune.info.cpu.advice')
      })
      rows.push({
        id: 'windowsBuild',
        title: t('tune.info.build.title'),
        value: os.release(),
        state: 'unknown',
        advice: t('tune.info.build.advice')
      })
      return rows
    }
  }
}
