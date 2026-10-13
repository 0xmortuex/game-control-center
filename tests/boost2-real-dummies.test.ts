/**
 * Real Windows calls, but only (a) read-only ones against the system and (b) changes to dummy
 * ping.exe processes this test starts itself and kills by PID. No registry write, no power plan
 * write and no timer request ever happens here.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import os from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { helperCommandSchema } from '../src/main/helper/protocol'
import { isAlive, priorityLevelFromValue } from '../src/main/boost/real-ops'
import { createRealAdvancedOps, createRealReader, readRegValue } from '../src/main/boost2/real-ops'
import {
  getProcessDefaultCpuSets,
  getProcessPowerThrottling,
  queryTimerResolution,
  readSystemCpuSets,
  setProcessDefaultCpuSets,
  setProcessPowerThrottling
} from '../src/main/native/win32'
import { applyAdvanced, restoreAdvanced } from '../src/main/boost2/executor'
import { analyzeTopology, buildAdvancedPlan, parseCpuSetBuffer, parsePowerQuery } from '../src/main/boost2/logic'
import { POWER_SETTINGS } from '../src/shared/boost2'
import { runFile } from '../src/main/exec'
import { PRIORITY_VALUES } from '../src/helper/handlers'
import { listPowerPlans } from '../src/main/power/powercfg'

const PING = 'C:\\Windows\\System32\\PING.EXE'
const dummies: ChildProcess[] = []

async function spawnPing(): Promise<number> {
  const c = spawn(PING, ['-n', '120', '127.0.0.1'], { windowsHide: true, stdio: 'ignore' })
  dummies.push(c)
  await new Promise<void>((resolve, reject) => {
    c.once('spawn', () => resolve())
    c.once('error', reject)
  })
  if (c.pid === undefined) throw new Error('no pid')
  return c.pid
}

afterEach(() => {
  for (const c of dummies.splice(0)) {
    // The handle of the child this test spawned: it cannot hit a reused PID.
    if (c.pid !== undefined && isAlive(c.pid)) c.kill()
  }
})

describe('real calls on a dummy process', () => {
  it('reads, sets and reads back EcoQoS on a dummy, and an empty CPU set', async () => {
    const pid = await spawnPing()
    const before = getProcessPowerThrottling(pid)
    setProcessPowerThrottling(pid, 1, 1)
    expect(getProcessPowerThrottling(pid)).toMatchObject({ controlMask: 1, stateMask: 1 })
    setProcessPowerThrottling(pid, 1, 0)
    expect(getProcessPowerThrottling(pid)).toMatchObject({ controlMask: 1, stateMask: 0 })
    setProcessPowerThrottling(pid, before.controlMask, before.stateMask)
    expect(getProcessPowerThrottling(pid)).toEqual(before)
    expect(() => setProcessPowerThrottling(4, 1, 1)).toThrow(/refusing/)

    const sets = parseCpuSetBuffer(readSystemCpuSets().buffer, readSystemCpuSets().length)
    expect(sets.length).toBeGreaterThan(0)
    expect(getProcessDefaultCpuSets(pid)).toEqual([])
    const one = sets[0]?.id
    if (one === undefined) throw new Error('no CPU sets')
    setProcessDefaultCpuSets(pid, [one])
    expect(getProcessDefaultCpuSets(pid)).toEqual([one])
    setProcessDefaultCpuSets(pid, [])
    expect(getProcessDefaultCpuSets(pid)).toEqual([])
  })

  it('full apply and restore through the real ops (throttle, priority, CPU set) on dummies only', async () => {
    const game = await spawnPing()
    const bg = await spawnPing()
    const sets = parseCpuSetBuffer(readSystemCpuSets().buffer, readSystemCpuSets().length)
    const allowed = new Set([game, bg])
    const ops = createRealAdvancedOps({
      setThrottle: async (pid, c, s) => {
        if (!allowed.has(pid)) throw new Error(`test tried to touch PID ${pid}`)
        setProcessPowerThrottling(pid, c, s)
      },
      setCpuSets: async (pid, ids) => {
        if (!allowed.has(pid)) throw new Error(`test tried to touch PID ${pid}`)
        setProcessDefaultCpuSets(pid, ids)
      },
      setPowerSetting: async () => {
        throw new Error('the test must never write a power setting')
      },
      setPriority: async (pid, level) => {
        if (!allowed.has(pid)) throw new Error(`test tried to touch PID ${pid}`)
        os.setPriority(pid, PRIORITY_VALUES[level])
      }
    })
    // Fake names so the plan can only ever match these two PIDs; "chrome.exe" is on the allow-list.
    const procs = [
      { pid: game, ppid: 1, name: 'DummyGame.exe', path: null },
      { pid: bg, ppid: 1, name: 'chrome.exe', path: null }
    ]
    const hybrid = analyzeTopology(sets.map((s, i) => ({ ...s, efficiencyClass: i % 2 })))
    const plan = buildAdvancedPlan(
      { id: 'd', name: 'Dummy', exe: 'DummyGame.exe' },
      { tweaks: ['game.ecoQosOff', 'bg.ecoQos', 'game.cpuSetPCores'], backgroundApps: ['chrome.exe'], auto: false, exePath: null },
      { procs, ownPids: new Set(), activeScheme: null, power: {}, registry: {}, layer: null, hybrid }
    )
    expect(plan.steps.length).toBeGreaterThanOrEqual(4)
    // the real process-name check in restore compares against the real image name (PING.EXE)
    const realOps = { ...ops, processName: async (pid: number) => (allowed.has(pid) ? (pid === game ? 'DummyGame.exe' : 'chrome.exe') : null) }
    const startLevel = priorityLevelFromValue(os.getPriority(bg)) // inherited from the test worker, not always "normal"
    const session = await applyAdvanced(plan, realOps, () => undefined)
    expect(session.errors).toEqual([])
    expect(getProcessPowerThrottling(game)).toMatchObject({ controlMask: 1, stateMask: 0 })
    expect(getProcessPowerThrottling(bg)).toMatchObject({ controlMask: 1, stateMask: 1 })
    expect(priorityLevelFromValue(os.getPriority(bg))).toBe('belowNormal')
    expect(getProcessDefaultCpuSets(game).length).toBeGreaterThan(0)
    const r = await restoreAdvanced(session, realOps, { includePersistent: true })
    expect(r.errors).toEqual([])
    expect(priorityLevelFromValue(os.getPriority(bg))).toBe(startLevel)
    expect(getProcessDefaultCpuSets(game)).toEqual([])
    expect(getProcessPowerThrottling(bg)).toMatchObject({ controlMask: 0, stateMask: 0 })
  })
})

describe('read-only reads of this PC', () => {
  it('queries the timer resolution without changing it', () => {
    const t = queryTimerResolution()
    expect(t.current).toBeGreaterThan(0)
    expect(t.max).toBeLessThanOrEqual(t.min)
  })

  it('parses the real powercfg /query output of the active plan', async () => {
    const active = (await listPowerPlans()).find((p) => p.active)
    expect(active).toBeTruthy()
    const d = POWER_SETTINGS.minProcessorState
    const { stdout } = await runFile('powercfg.exe', ['/query', active?.guid ?? '', d.subgroup, d.setting])
    const v = parsePowerQuery(stdout)
    expect(v.ac).toBeGreaterThanOrEqual(0)
    expect(v.ac).toBeLessThanOrEqual(100)
  })

  it('reads a real registry value and a missing one through reg.exe', async () => {
    const present = await readRegValue('HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion', 'CurrentBuild')
    expect(present.present).toBe(true)
    const missing = await readRegValue('HKCU\\Software\\Microsoft\\GameBar', 'GccTestValueThatDoesNotExist')
    expect(missing).toEqual({ present: false })
  })

  it('the reader returns the topology and the info rows', async () => {
    const reader = createRealReader()
    const topo = await reader.topology()
    expect(topo.reliable).toBe(true)
    const rows = await reader.info(topo)
    expect(rows.map((r) => r.id)).toEqual(['hags', 'memoryIntegrity', 'powerMode', 'cpuTopology', 'windowsBuild'])
  })
})

describe('helper allow-list for the new commands', () => {
  const ok = (c: unknown): boolean => helperCommandSchema.safeParse(c).success
  it('accepts typed arguments only', () => {
    expect(ok({ type: 'process.setThrottling', pid: 1234, controlMask: 1, stateMask: 0 })).toBe(true)
    expect(ok({ type: 'process.setThrottling', pid: 4, controlMask: 1, stateMask: 0 })).toBe(false)
    expect(ok({ type: 'process.setThrottling', pid: 1234, controlMask: 0, stateMask: 1 })).toBe(false)
    expect(ok({ type: 'process.setThrottling', pid: 1234, controlMask: 9, stateMask: 0 })).toBe(false)
    expect(ok({ type: 'process.setCpuSets', pid: 1234, ids: [256, 258] })).toBe(true)
    expect(ok({ type: 'process.setCpuSets', pid: 1234, ids: ['a'] })).toBe(false)
    const scheme = '381b4222-f694-41f0-9685-ff5bb260df2e'
    expect(ok({ type: 'power.setSetting', scheme, setting: 'minProcessorState', value: 100 })).toBe(true)
    expect(ok({ type: 'power.setSetting', scheme, setting: 'usbSelectiveSuspend', value: 2 })).toBe(false)
    expect(ok({ type: 'power.setSetting', scheme, setting: 'pcieLinkState', value: 3 })).toBe(false)
    // no raw GUIDs for the setting, no extra fields, no shell text in the scheme
    expect(ok({ type: 'power.setSetting', scheme, setting: '893dee8e-2bef-41e0-89c6-b55d0929964c', value: 100 })).toBe(false)
    expect(ok({ type: 'power.setSetting', scheme: 'x & calc', setting: 'minProcessorState', value: 100 })).toBe(false)
    expect(ok({ type: 'power.setSetting', scheme, setting: 'minProcessorState', value: 100, extra: 1 })).toBe(false)
  })
})
