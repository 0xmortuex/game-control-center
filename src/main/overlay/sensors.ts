/**
 * CPU/GPU load and temperatures from sources that need no driver of our own and touch no game:
 *  - CPU load: the "% Processor Utility" counter (what Task Manager shows), see counters.ts;
 *    when that cannot be read, systeminformation's older estimate WITH the reason shown;
 *  - GPU load: nvidia-smi on NVIDIA cards, the "GPU Engine" counters on any other GPU;
 *  - temperatures: nvidia-smi (NVIDIA GPU) and LibreHardwareMonitor's WMI namespace when LHM is
 *    running as administrator. Windows does not give CPU temperature to ordinary apps.
 * Whatever is unavailable says why; nothing is guessed.
 */
import fs from 'node:fs'
import si from 'systeminformation'
import type { Metric, SensorReading } from '../../shared/types'
import { runFile, runPowerShell } from '../exec'
import { CpuUtilitySampler, GpuEngineSampler } from './counters'
// bottleneck: begin
import { CoreLoadSampler } from './core-counters'
// bottleneck: end

export type { Metric, SensorReading }

const ok = (value: number, note?: string): Metric => (note === undefined ? { value, unavailable: null } : { value, unavailable: null, note })
const missing = (why: string, short: string): Metric => ({ value: null, unavailable: why, short })

/** Parse `nvidia-smi --query-gpu=utilization.gpu,temperature.gpu --format=csv,noheader,nounits` (first GPU). */
export function parseNvidiaSmi(text: string): { load: number | null; temp: number | null; clock?: number | null; clockMax?: number | null } {
  const line = text.split(/\r?\n/).find((l) => l.trim() !== '')
  if (!line) throw new Error('nvidia-smi printed nothing')
  const [load, temp, clock, clockMax] = line.split(',').map((s) => s.trim())
  const num = (s: string | undefined): number | null => {
    if (s === undefined || s === '' || /N\/A/i.test(s)) return null
    const v = Number(s)
    if (!Number.isFinite(v)) throw new Error(`unexpected nvidia-smi value "${s}"`)
    return v
  }
  // bottleneck: begin (clocks are only there when the query asked for them)
  if (clock !== undefined) return { load: num(load), temp: num(temp), clock: num(clock), clockMax: num(clockMax) }
  // bottleneck: end
  return { load: num(load), temp: num(temp) }
}

export interface LhmSensor {
  Name: string
  Identifier: string
  SensorType: string
  Value: number
}

/** Pick the CPU package temperature out of LibreHardwareMonitor sensors. */
export function pickLhmCpuTemp(sensors: readonly LhmSensor[]): number | null {
  const cpu = sensors.filter((s) => s.SensorType === 'Temperature' && /^\/(amdcpu|intelcpu)\//i.test(s.Identifier))
  const preferred = cpu.find((s) => /package|tctl|tdie/i.test(s.Name)) ?? cpu[0]
  return preferred ? preferred.Value : null
}

/** Pick the GPU core temperature (AMD, Intel or NVIDIA) out of LibreHardwareMonitor sensors. */
export function pickLhmGpuTemp(sensors: readonly LhmSensor[]): number | null {
  const gpu = sensors.filter((s) => s.SensorType === 'Temperature' && /^\/gpu-/i.test(s.Identifier))
  const preferred = gpu.find((s) => /core|gpu/i.test(s.Name)) ?? gpu[0]
  return preferred ? preferred.Value : null
}

export const NVIDIA_SMI = 'C:\\Windows\\System32\\nvidia-smi.exe'

const LHM_NEEDED = {
  cpu: {
    long: 'CPU temperature needs LibreHardwareMonitor running as administrator. Windows does not expose CPU temperature to normal apps, so start LibreHardwareMonitor (as admin) and keep it open; the overlay then reads it.',
    short: 'needs LibreHardwareMonitor'
  },
  gpu: {
    long: 'GPU temperature on AMD or Intel needs LibreHardwareMonitor running as administrator. Windows does not expose it to normal apps, so start LibreHardwareMonitor (as admin) and keep it open; the overlay then reads it.',
    short: 'needs LibreHardwareMonitor'
  }
} as const

/** What the reader needs from the outside; the defaults are the real thing, tests pass fakes. */
export interface SensorDeps {
  cpu: Pick<CpuUtilitySampler, 'start' | 'stop' | 'read' | 'failure'> & { readRaw?: () => number | null }
  gpu: Pick<GpuEngineSampler, 'tick' | 'stop' | 'read' | 'failure' | 'hasNoEngines'>
  hasNvidia: boolean
  // bottleneck: begin
  cores?: Pick<CoreLoadSampler, 'start' | 'stop' | 'readMaxCore' | 'readDisk' | 'failure' | 'diskWhy'>
  // bottleneck: end
  /** The older "% Processor Time" estimate, used only when the counter cannot be read. */
  legacyCpuLoad: () => Promise<number>
  nvidiaSmi: () => Promise<string>
  lhmPresent: () => Promise<boolean>
  lhmSensors: () => Promise<LhmSensor[]>
  now: () => number
  /** A reading failed or fell back: said once per distinct message. */
  onProblem: (message: string) => void
}

export function realSensorDeps(localPath: (english: string) => string, onProblem: (message: string) => void): SensorDeps {
  const now = (): number => Date.now()
  return {
    cpu: new CpuUtilitySampler({ localPath, now }),
    gpu: new GpuEngineSampler({ localPath, now }),
    cores: new CoreLoadSampler({ localPath, now }), // bottleneck
    hasNvidia: fs.existsSync(NVIDIA_SMI),
    legacyCpuLoad: async () => (await si.currentLoad()).currentLoad,
    nvidiaSmi: async () => (await runFile(NVIDIA_SMI, ['--query-gpu=utilization.gpu,temperature.gpu,clocks.sm,clocks.max.sm', '--format=csv,noheader,nounits'], 5000)).stdout,
    lhmPresent: async () =>
      /true/i.test(await runPowerShell("[bool](Get-CimInstance -Namespace root -ClassName __Namespace -Filter \"Name='LibreHardwareMonitor'\")")),
    lhmSensors: async () => {
      const json = await runPowerShell(
        "@(Get-CimInstance -Namespace root/LibreHardwareMonitor -ClassName Sensor -Filter \"SensorType='Temperature'\" | Select-Object Name, Identifier, SensorType, Value) | ConvertTo-Json -Compress"
      )
      const parsed: unknown = JSON.parse(json.trim() || '[]')
      return (Array.isArray(parsed) ? parsed : [parsed]) as LhmSensor[]
    },
    now,
    onProblem
  }
}

/** How long LibreHardwareMonitor's sensors are reused / how often its absence is checked again. */
const LHM_REUSE_MS = 5000
const LHM_RECHECK_MS = 30_000

export class SensorReader {
  private lhm: { at: number; present: boolean } | null = null
  private lhmSensors: { at: number; sensors: LhmSensor[] } | null = null
  private told = new Set<string>()

  constructor(private readonly deps: SensorDeps) {}

  /** Stop the counter processes (overlay hidden, app quitting). They start again on the next read. */
  stop(): void {
    this.deps.cpu.stop()
    this.deps.gpu.stop()
    this.deps.cores?.stop() // bottleneck
  }

  async read(): Promise<SensorReading> {
    const [cpuLoad, gpu, lhm] = await Promise.all([this.cpuLoad(), this.gpu(), this.lhmReading()])
    const cpuTemp = lhm.cpu !== null ? ok(Math.round(lhm.cpu)) : lhm.cpuWhy
    const gpuTemp = gpu.temp ?? (lhm.gpu !== null ? ok(Math.round(lhm.gpu)) : lhm.gpuWhy)
    return { cpuLoad, cpuTemp, gpuLoad: gpu.load, gpuTemp, ...this.coachReadings(gpu.clock) } // bottleneck
  }

  // bottleneck: begin
  /** Busiest core, disk activity and GPU clocks for the Bottleneck coach, each with the reason when missing. */
  private coachReadings(clocks: { clock: number | null; clockMax: number | null } | null): Pick<SensorReading, 'cpuMaxCore' | 'diskBusy' | 'gpuClock' | 'gpuClockMax'> {
    const out: Pick<SensorReading, 'cpuMaxCore' | 'diskBusy' | 'gpuClock' | 'gpuClockMax'> = {}
    const cores = this.deps.cores
    if (cores) {
      cores.start()
      const core = cores.readMaxCore()
      const why = cores.failure
      out.cpuMaxCore =
        core !== null
          ? ok(core)
          : missing(why === null ? 'Per-core CPU load: reading started, the first value comes within a second.' : `Per-core CPU load: ${why}`, why === null ? 'starting' : 'counter error')
      const disk = cores.readDisk()
      out.diskBusy =
        disk !== null
          ? ok(disk)
          : missing(cores.diskWhy ?? (why === null ? 'Disk activity: reading started, the first value comes within a second.' : `Disk activity: ${why}`), 'not read')
    }
    const noClock = missing('GPU clock speed is only readable with nvidia-smi (NVIDIA cards).', 'needs NVIDIA')
    out.gpuClock = clocks && clocks.clock !== null ? ok(clocks.clock) : noClock
    out.gpuClockMax = clocks && clocks.clockMax !== null ? ok(clocks.clockMax) : noClock
    return out
  }
  // bottleneck: end

  private tell(message: string): void {
    if (this.told.has(message)) return
    this.told.add(message)
    this.deps.onProblem(message)
  }

  private async cpuLoad(): Promise<Metric> {
    this.deps.cpu.start()
    const v = this.deps.cpu.read()
    if (v !== null) {
      // Windows' CPU Utility counter goes above 100 when the CPU boosts past its base clock; Task Manager
      // and the overlay show it capped at 100. The uncapped number is kept as a note, never hidden.
      const raw = this.deps.cpu.readRaw?.() ?? null
      if (raw !== null && raw > 100) {
        return ok(v, `Windows' CPU Utility counter reads ${raw}% (above 100 while the CPU runs faster than its base clock). It is shown capped at 100, like Task Manager shows it.`)
      }
      return ok(v)
    }
    const why = this.deps.cpu.failure
    if (why === null) return missing('CPU load: reading started, the first value comes within a second.', 'starting')
    this.tell(`CPU load: ${why}. Showing the older estimate instead (it reads higher under game load than Task Manager).`)
    try {
      const old = await this.deps.legacyCpuLoad()
      return ok(Math.round(old), `Windows counters unavailable (${why}); this is the older estimate and reads higher under game load than Task Manager.`)
    } catch (err) {
      return missing(`CPU load: ${why}; the fallback failed too: ${(err as Error).message}`, 'unreadable')
    }
  }

  /** `temp` is null when LibreHardwareMonitor should be asked. */
  private async gpu(): Promise<{ load: Metric; temp: Metric | null; clock: { clock: number | null; clockMax: number | null } | null }> {
    if (this.deps.hasNvidia) {
      try {
        const r = parseNvidiaSmi(await this.deps.nvidiaSmi())
        const na = missing('GPU: nvidia-smi reports N/A for this value (the driver gives no reading).', 'n/a from driver')
        const load = r.load === null ? na : ok(r.load)
        const temp = r.temp === null ? na : ok(r.temp)
        return { load, temp, clock: { clock: r.clock ?? null, clockMax: r.clockMax ?? null } }
      } catch (err) {
        this.tell(`GPU (nvidia-smi): ${(err as Error).message}`)
        const m = missing(`GPU: nvidia-smi failed: ${(err as Error).message}`, 'nvidia-smi failed')
        return { load: m, temp: m, clock: null }
      }
    }
    this.deps.gpu.tick()
    const v = this.deps.gpu.read()
    if (v !== null) return { load: ok(v), temp: null, clock: null }
    const why = this.deps.gpu.failure
    if (why !== null) {
      this.tell(`GPU load: ${why}`)
      return { load: missing(`GPU load: ${why}`, 'counter error'), temp: null, clock: null }
    }
    if (this.deps.gpu.hasNoEngines) {
      return { load: missing('GPU load: Windows lists no GPU engine counters on this PC (the graphics driver may be too old or a basic display driver is in use).', 'no GPU counters'), temp: null, clock: null }
    }
    return { load: missing('GPU load: reading started, the first value comes within a few seconds.', 'starting'), temp: null, clock: null }
  }

  /** Temperatures from LibreHardwareMonitor, with the reason for each missing one. */
  private async lhmReading(): Promise<{ cpu: number | null; gpu: number | null; cpuWhy: Metric; gpuWhy: Metric }> {
    const cpuNeeded = missing(LHM_NEEDED.cpu.long, LHM_NEEDED.cpu.short)
    const gpuNeeded = missing(LHM_NEEDED.gpu.long, LHM_NEEDED.gpu.short)
    const now = this.deps.now()
    try {
      if (!this.lhm || (!this.lhm.present && now - this.lhm.at >= LHM_RECHECK_MS)) {
        this.lhm = { at: now, present: await this.deps.lhmPresent() }
      }
      if (!this.lhm.present) return { cpu: null, gpu: null, cpuWhy: cpuNeeded, gpuWhy: gpuNeeded }
      if (!this.lhmSensors || now - this.lhmSensors.at >= LHM_REUSE_MS) {
        this.lhmSensors = { at: now, sensors: await this.deps.lhmSensors() }
      }
      const sensors = this.lhmSensors.sensors
      const cpu = pickLhmCpuTemp(sensors)
      const gpu = pickLhmGpuTemp(sensors)
      const noCpu = missing('LibreHardwareMonitor is running but reports no CPU temperature. Run it as administrator, or this CPU has no sensor it can read.', 'LHM: run as admin')
      const noGpu = missing('LibreHardwareMonitor is running but reports no GPU temperature. Run it as administrator.', 'LHM: run as admin')
      return { cpu, gpu, cpuWhy: noCpu, gpuWhy: noGpu }
    } catch (err) {
      this.tell(`Temperatures (LibreHardwareMonitor): ${(err as Error).message}`)
      const m = missing(`LibreHardwareMonitor could not be read: ${(err as Error).message}`, 'LHM unreadable')
      return { cpu: null, gpu: null, cpuWhy: m, gpuWhy: m }
    }
  }
}
