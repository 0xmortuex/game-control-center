/** An in-memory AdvancedOps / AdvancedReader for the boost2 tests. Nothing here touches the system. */
import type { PowerSettingKey, RegistryTargetId } from '../src/shared/boost2'
import type { PriorityLevel } from '../src/main/boost/executor'
import type { AdvancedOps } from '../src/main/boost2/executor'
import type { HybridInfo, ProcRow, RegRead } from '../src/main/boost2/logic'
import type { AdvancedReader } from '../src/main/boost2/real-ops'

export interface FakeProc {
  pid: number
  ppid: number
  name: string
  path: string | null
  controlMask: number
  stateMask: number
  priority: PriorityLevel
  cpuSets: number[]
}

export const SCHEME = '381b4222-f694-41f0-9685-ff5bb260df2e'

export class FakeSystem {
  procs = new Map<number, FakeProc>()
  power = new Map<string, number>()
  registry = new Map<string, number | string>()
  timer = 156250
  timerRequested = false
  trimmed: number[] = []
  /** Throw when the predicate returns true for "<op> <detail>". */
  failOn: (op: string) => boolean = () => false
  log: string[] = []
  hybrid: HybridInfo = { hybrid: false, reliable: true, pCoreIds: [], pCores: 8, eCores: 0, note: 'All cores are the same type.' }

  constructor() {
    this.power.set(`${SCHEME}|minProcessorState`, 5)
    this.power.set(`${SCHEME}|usbSelectiveSuspend`, 1)
    this.power.set(`${SCHEME}|pcieLinkState`, 2)
  }

  addProc(p: Partial<FakeProc> & { pid: number; name: string }): FakeProc {
    const full: FakeProc = { ppid: 1000, path: null, controlMask: 0, stateMask: 0, priority: 'normal', cpuSets: [], ...p }
    this.procs.set(full.pid, full)
    return full
  }

  private check(op: string): void {
    this.log.push(op)
    if (this.failOn(op)) throw new Error(`injected failure: ${op}`)
  }

  private proc(pid: number): FakeProc {
    const p = this.procs.get(pid)
    if (!p) throw new Error(`no process ${pid}`)
    return p
  }

  private regKey(t: RegistryTargetId, n: string | null): string {
    return `${t}|${n ?? ''}`
  }

  ops(): AdvancedOps {
    return {
      processName: async (pid) => this.procs.get(pid)?.name ?? null,
      getThrottle: async (pid) => {
        this.check(`getThrottle ${pid}`)
        const p = this.proc(pid)
        return { controlMask: p.controlMask, stateMask: p.stateMask }
      },
      setThrottle: async (pid, c, s) => {
        this.check(`setThrottle ${pid} ${c} ${s}`)
        const p = this.proc(pid)
        p.controlMask = c
        p.stateMask = s
      },
      getPriority: (pid) => this.proc(pid).priority,
      setPriority: async (pid, level) => {
        this.check(`setPriority ${pid} ${level}`)
        this.proc(pid).priority = level
      },
      getCpuSets: async (pid) => [...this.proc(pid).cpuSets],
      setCpuSets: async (pid, ids) => {
        this.check(`setCpuSets ${pid}`)
        this.proc(pid).cpuSets = [...ids]
      },
      trimWorkingSet: (pid) => {
        this.check(`trim ${pid}`)
        this.trimmed.push(pid)
      },
      getPowerAc: async (scheme, key: PowerSettingKey) => {
        const v = this.power.get(`${scheme}|${key}`)
        if (v === undefined) throw new Error('setting does not exist on this plan')
        return v
      },
      setPowerAc: async (scheme, key, value) => {
        this.check(`setPower ${key} ${value}`)
        this.power.set(`${scheme}|${key}`, value)
      },
      readRegistry: async (t, n): Promise<RegRead> => {
        const v = this.registry.get(this.regKey(t, n))
        return v === undefined ? { present: false } : { present: true, type: typeof v === 'number' ? 'REG_DWORD' : 'REG_SZ', data: v }
      },
      writeRegistry: async (t, n, d) => {
        this.check(`writeReg ${t}`)
        this.registry.set(this.regKey(t, n), d)
      },
      deleteRegistry: async (t, n) => {
        this.check(`deleteReg ${t}`)
        this.registry.delete(this.regKey(t, n))
      },
      queryTimer: () => this.timer,
      requestTimer: (ns) => {
        this.check('requestTimer')
        this.timerRequested = ns > 0
      },
      releaseTimer: () => {
        this.check('releaseTimer')
        this.timerRequested = false
      }
    }
  }

  reader(): AdvancedReader {
    return {
      processes: async (): Promise<ProcRow[]> => [...this.procs.values()].map((p) => ({ pid: p.pid, ppid: p.ppid, name: p.name, path: p.path })),
      activeScheme: async () => SCHEME,
      topology: async () => this.hybrid,
      info: async () => []
    }
  }
}
