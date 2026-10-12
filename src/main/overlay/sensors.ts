/**
 * CPU/GPU load and temperatures from sources that need no driver of our own
 * and touch no game: systeminformation (CPU load), nvidia-smi (NVIDIA GPU
 * load/temp) and LibreHardwareMonitor's WMI namespace when LHM is running
 * (CPU temp). Whatever is unavailable is reported as such, never guessed.
 */
import fs from 'node:fs'
import si from 'systeminformation'
import { runFile, runPowerShell } from '../exec'

export interface Metric {
  value: number | null
  /** Why value is null (shown in the UI). */
  unavailable: string | null
}

export interface SensorReading {
  cpuLoad: Metric
  cpuTemp: Metric
  gpuLoad: Metric
  gpuTemp: Metric
}

const ok = (value: number): Metric => ({ value, unavailable: null })
const missing = (why: string): Metric => ({ value: null, unavailable: why })

/** Parse `nvidia-smi --query-gpu=utilization.gpu,temperature.gpu --format=csv,noheader,nounits` (first GPU). */
export function parseNvidiaSmi(text: string): { load: number | null; temp: number | null } {
  const line = text.split(/\r?\n/).find((l) => l.trim() !== '')
  if (!line) throw new Error('nvidia-smi printed nothing')
  const [load, temp] = line.split(',').map((s) => s.trim())
  const num = (s: string | undefined): number | null => {
    if (s === undefined || s === '' || /N\/A/i.test(s)) return null
    const v = Number(s)
    if (!Number.isFinite(v)) throw new Error(`unexpected nvidia-smi value "${s}"`)
    return v
  }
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

export const NVIDIA_SMI = 'C:\\Windows\\System32\\nvidia-smi.exe'

export class SensorReader {
  private hasNvidia: boolean
  private hasLhm: boolean | null = null

  constructor() {
    this.hasNvidia = fs.existsSync(NVIDIA_SMI)
  }

  async read(): Promise<SensorReading> {
    const [cpuLoad, gpu, cpuTemp] = await Promise.all([this.cpuLoad(), this.gpu(), this.cpuTemp()])
    return { cpuLoad, cpuTemp, gpuLoad: gpu.load, gpuTemp: gpu.temp }
  }

  private async cpuLoad(): Promise<Metric> {
    const load = await si.currentLoad()
    return ok(Math.round(load.currentLoad))
  }

  private async gpu(): Promise<{ load: Metric; temp: Metric }> {
    if (!this.hasNvidia) {
      const why = 'no NVIDIA GPU tool (nvidia-smi) found'
      return { load: missing(why), temp: missing(why) }
    }
    const { stdout } = await runFile(NVIDIA_SMI, ['--query-gpu=utilization.gpu,temperature.gpu', '--format=csv,noheader,nounits'], 5000)
    const r = parseNvidiaSmi(stdout)
    return {
      load: r.load === null ? missing('nvidia-smi reports N/A') : ok(r.load),
      temp: r.temp === null ? missing('nvidia-smi reports N/A') : ok(r.temp)
    }
  }

  private lastTemp: { at: number; metric: Metric } | null = null

  /** CPU temperature costs a PowerShell start, so it is read at most every 5 s. */
  private async cpuTemp(): Promise<Metric> {
    if (this.lastTemp && Date.now() - this.lastTemp.at < 5000) return this.lastTemp.metric
    const metric = await this.readCpuTemp()
    this.lastTemp = { at: Date.now(), metric }
    return metric
  }

  private async readCpuTemp(): Promise<Metric> {
    if (this.hasLhm === null) {
      const out = await runPowerShell(
        "[bool](Get-CimInstance -Namespace root -ClassName __Namespace -Filter \"Name='LibreHardwareMonitor'\")"
      )
      this.hasLhm = /true/i.test(out)
    }
    if (!this.hasLhm) return missing('needs LibreHardwareMonitor running (Windows does not expose CPU temperature to normal apps)')
    const json = await runPowerShell(
      "@(Get-CimInstance -Namespace root/LibreHardwareMonitor -ClassName Sensor -Filter \"SensorType='Temperature'\" | Select-Object Name, Identifier, SensorType, Value) | ConvertTo-Json -Compress"
    )
    const parsed: unknown = JSON.parse(json.trim() || '[]')
    const sensors = (Array.isArray(parsed) ? parsed : [parsed]) as LhmSensor[]
    const t = pickLhmCpuTemp(sensors)
    return t === null ? missing('LibreHardwareMonitor shows no CPU temperature sensor') : ok(Math.round(t))
  }
}
