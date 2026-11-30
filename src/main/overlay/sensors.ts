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
import { fmt, t } from '../i18n'
import { CpuUtilitySampler, GpuEngineSampler } from './counters'
// bottleneck: begin
import { CoreLoadSampler } from './core-counters'
// bottleneck: end

// throttle: begin
import { parseActiveScheme } from '../doctor/checks'
import {
  combineReasons,
  emptyReading,
  GPU_REASON_BITS,
  GPU_REASON_IDS,
  parseReasonFlag,
  parseReasonMask,
  type GpuReasonId,
  type ThReading,
  type ThrottleSensor
} from '../../shared/throttle'
import type { CpuFreqReading } from './core-counters'
// throttle: end

export type { Metric, SensorReading }

// throttle: begin
/** The query field names of the throttle reasons; drivers know them as clocks_throttle_reasons.* or (newer) clocks_event_reasons.*. */
const REASON_PREFIXES = ['clocks_throttle_reasons.', 'clocks_event_reasons.'] as const
const PLAIN_FIELDS = ['power.draw', 'power.limit', 'temperature.gpu.tlimit', 'fan.speed'] as const

/**
 * The extra --query-gpu fields this driver supports, parsed from `nvidia-smi --help-query-gpu`
 * (read once). Fields it does not list are simply left out: asking for an unknown field would make
 * nvidia-smi fail for the whole query, losing load and temperature too.
 */
export function pickThrottleFields(helpText: string): string[] {
  const listed = new Set<string>()
  for (const m of helpText.matchAll(/"([a-z0-9_.]+)"/gi)) listed.add(m[1] as string)
  const out: string[] = []
  const pickReason = (suffix: string): void => {
    for (const p of REASON_PREFIXES) {
      if (listed.has(p + suffix)) {
        out.push(p + suffix)
        return
      }
    }
  }
  pickReason('active')
  for (const id of GPU_REASON_IDS) pickReason(id)
  for (const f of PLAIN_FIELDS) if (listed.has(f)) out.push(f)
  return out
}

/** `clocks_event_reasons.sw_power_cap` -> `sw_power_cap`; other names stay as they are. */
function fieldKey(name: string): string {
  for (const p of REASON_PREFIXES) if (name.startsWith(p)) return name.slice(p.length)
  return name
}

export interface NvidiaThrottle {
  gpuReasons: number | null
  gpuReasonsKnown: number
  notReported: GpuReasonId[]
  gpuTLimit: number | null
  gpuPowerW: number | null
  gpuPowerLimitW: number | null
  gpuFanPct: number | null
}

/** Parse the columns that follow the four base fields (load, temp, clock, max clock) for the extra fields asked for. */
export function parseNvidiaThrottle(text: string, extraFields: readonly string[]): NvidiaThrottle {
  const line = text.split(/\r?\n/).find((l) => l.trim() !== '')
  if (!line) throw new Error('nvidia-smi printed nothing')
  const cols = line.split(',').map((s) => s.trim()).slice(4)
  const get = new Map<string, string | undefined>()
  extraFields.forEach((f, i) => get.set(fieldKey(f), cols[i]))
  const num = (k: string): number | null => {
    const s = get.get(k)
    if (s === undefined || s === '' || /N\/A|not supported/i.test(s)) return null
    const v = Number(s)
    if (!Number.isFinite(v)) throw new Error(`unexpected nvidia-smi value "${s}" for ${k}`)
    return v
  }
  const flags: Partial<Record<GpuReasonId, boolean | null>> = {}
  for (const id of GPU_REASON_IDS) flags[id] = get.has(id) ? parseReasonFlag(get.get(id)) : null
  const r = combineReasons(get.has('active') ? parseReasonMask(get.get('active')) : null, flags)
  const notReported = GPU_REASON_IDS.filter((id) => (r.known & GPU_REASON_BITS[id]) === 0)
  return { gpuReasons: r.mask, gpuReasonsKnown: r.known, notReported, gpuTLimit: num('temperature.gpu.tlimit'), gpuPowerW: num('power.draw'), gpuPowerLimitW: num('power.limit'), gpuFanPct: num('fan.speed') }
}
// throttle: end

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


/** What the reader needs from the outside; the defaults are the real thing, tests pass fakes. */
export interface SensorDeps {
  cpu: Pick<CpuUtilitySampler, 'start' | 'stop' | 'read' | 'failure'> & { readRaw?: () => number | null }
  gpu: Pick<GpuEngineSampler, 'tick' | 'stop' | 'read' | 'failure' | 'hasNoEngines'>
  hasNvidia: boolean
  // bottleneck: begin
  cores?: Pick<CoreLoadSampler, 'start' | 'stop' | 'readMaxCore' | 'readDisk' | 'failure' | 'diskWhy'> & Partial<Pick<CoreLoadSampler, 'readFreq' | 'freqWhy'>> // throttle
  // bottleneck: end
  // throttle: begin
  /** The extra --query-gpu fields this driver supports (probed once from --help-query-gpu); [] = none. */
  nvidiaFields?: () => Promise<readonly string[]>
  /** True on battery, false on AC, null when unknown. */
  onBattery?: () => boolean | null
  /** The active Windows power plan name, null when it cannot be read. */
  powerScheme?: () => Promise<string | null>
  // throttle: end
  /** The older "% Processor Time" estimate, used only when the counter cannot be read. */
  legacyCpuLoad: () => Promise<number>
  nvidiaSmi: (extraFields?: readonly string[]) => Promise<string> // throttle: extra fields
  lhmPresent: () => Promise<boolean>
  lhmSensors: () => Promise<LhmSensor[]>
  now: () => number
  /** A reading failed or fell back: said once per distinct message. */
  onProblem: (message: string) => void
}

export function realSensorDeps(localPath: (english: string) => string, onProblem: (message: string) => void, onBattery?: () => boolean | null): SensorDeps {
  const now = (): number => Date.now()
  // throttle: begin
  let fields: Promise<string[]> | null = null
  // throttle: end
  return {
    cpu: new CpuUtilitySampler({ localPath, now }),
    gpu: new GpuEngineSampler({ localPath, now }),
    cores: new CoreLoadSampler({ localPath, now }), // bottleneck
    hasNvidia: fs.existsSync(NVIDIA_SMI),
    legacyCpuLoad: async () => (await si.currentLoad()).currentLoad,
    nvidiaSmi: async (extra = []) =>
      (await runFile(NVIDIA_SMI, [`--query-gpu=${['utilization.gpu', 'temperature.gpu', 'clocks.sm', 'clocks.max.sm', ...extra].join(',')}`, '--format=csv,noheader,nounits'], 5000)).stdout, // throttle: extra fields
    // throttle: begin
    nvidiaFields: () => {
      fields ??= runFile(NVIDIA_SMI, ['--help-query-gpu'], 10_000).then((r) => pickThrottleFields(r.stdout))
      return fields
    },
    onBattery,
    powerScheme: async () => parseActiveScheme((await runFile('powercfg.exe', ['/getactivescheme'], 5000)).stdout)?.name ?? null,
    // throttle: end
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
    return { cpuLoad, cpuTemp, gpuLoad: gpu.load, gpuTemp, ...this.coachReadings(gpu.clock), throttle: await this.throttleReading(gpu) } // bottleneck, throttle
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
          : missing(why === null ? t('overlay.sensor.coreStarting') : t('overlay.sensor.coreFailed', { why }), why === null ? t('overlay.sensor.starting') : t('overlay.sensor.counterError'))
      const disk = cores.readDisk()
      out.diskBusy =
        disk !== null
          ? ok(disk)
          : missing(cores.diskWhy ?? (why === null ? t('overlay.sensor.diskStarting') : t('overlay.sensor.diskFailed', { why })), t('overlay.sensor.notRead'))
    }
    const noClock = missing(t('overlay.sensor.noClock'), t('overlay.sensor.needsNvidia'))
    out.gpuClock = clocks && clocks.clock !== null ? ok(clocks.clock) : noClock
    out.gpuClockMax = clocks && clocks.clockMax !== null ? ok(clocks.clockMax) : noClock
    return out
  }
  // bottleneck: end

  // throttle: begin
  private scheme: { at: number; name: string | null } | null = null

  /** The active power plan name, read at most once a minute; null when it cannot be read (said once). */
  private async schemeName(): Promise<string | null> {
    const read = this.deps.powerScheme
    if (!read) return null
    const now = this.deps.now()
    if (this.scheme && now - this.scheme.at < 60_000) return this.scheme.name
    let name: string | null = null
    try {
      name = await read()
    } catch (err) {
      this.tell(t('overlay.sensor.powerPlan', { message: (err as Error).message }))
    }
    this.scheme = { at: now, name }
    return name
  }

  /** GPU throttle reasons, CPU frequency counters, AC/battery and the power plan for the Throttle view. */
  private async throttleReading(gpu: {
    th?: NvidiaThrottle | null
    thNote?: string | null
    vendor?: 'nvidia' | 'other' | null
  }): Promise<ThrottleSensor> {
    const reading: ThReading = emptyReading()
    reading.gpuVendor = gpu.vendor ?? null
    let gpuNote: string | null = gpu.thNote ?? null
    if (gpu.vendor === 'other') {
      gpuNote = t('overlay.sensor.thOtherGpu')
    } else if (gpu.vendor === null || gpu.vendor === undefined) {
      gpuNote = gpuNote ?? t('overlay.sensor.thNoGpu')
    }
    let notReported: GpuReasonId[] = []
    if (gpu.th) {
      reading.gpuReasons = gpu.th.gpuReasons
      reading.gpuReasonsKnown = gpu.th.gpuReasonsKnown
      reading.gpuTLimit = gpu.th.gpuTLimit
      reading.gpuPowerW = gpu.th.gpuPowerW
      reading.gpuPowerLimitW = gpu.th.gpuPowerLimitW
      reading.gpuFanPct = gpu.th.gpuFanPct
      notReported = gpu.th.notReported
      if (gpu.th.gpuReasons === null) gpuNote = t('overlay.sensor.thNotReported')
    }
    let cpuNote: string | null = null
    const cores = this.deps.cores
    if (cores?.readFreq) {
      const f: CpuFreqReading | null = cores.readFreq()
      if (f) {
        reading.cpuFreqPct = f.freqPct
        reading.cpuPerfPct = f.perfPct
        reading.cpuPerfLimit = f.limitPct
      } else {
        cpuNote = cores.failure ? t('overlay.sensor.freqFailed', { why: cores.failure }) : t('overlay.sensor.freqStarting')
      }
      if (cores.freqWhy) cpuNote = cores.freqWhy
    } else {
      cpuNote = t('overlay.sensor.freqUnavailable')
    }
    try {
      reading.onBattery = this.deps.onBattery ? this.deps.onBattery() : null
    } catch (err) {
      this.tell(t('overlay.sensor.powerSource', { message: (err as Error).message }))
    }
    reading.powerScheme = await this.schemeName()
    return { reading, notReported, gpuNote, cpuNote }
  }
  // throttle: end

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
        return ok(v, t('overlay.sensor.cpuCapped', { raw: fmt().percent(raw) }))
      }
      return ok(v)
    }
    const why = this.deps.cpu.failure
    if (why === null) return missing(t('overlay.sensor.cpuStarting'), t('overlay.sensor.starting'))
    this.tell(t('overlay.sensor.cpuFallback', { why }))
    try {
      const old = await this.deps.legacyCpuLoad()
      return ok(Math.round(old), t('overlay.sensor.cpuOldEstimate', { why }))
    } catch (err) {
      return missing(t('overlay.sensor.cpuFallbackFailed', { why, message: (err as Error).message }), t('overlay.sensor.unreadable'))
    }
  }

  /** `temp` is null when LibreHardwareMonitor should be asked. */
  private async gpu(): Promise<{ load: Metric; temp: Metric | null; clock: { clock: number | null; clockMax: number | null } | null; th?: NvidiaThrottle | null; thNote?: string | null; vendor?: 'nvidia' | 'other' | null }> {
    if (this.deps.hasNvidia) {
      try {
        // throttle: begin (field names are probed once; a probe that fails is said once and the base query still runs)
        let extra: readonly string[] = []
        let thNote: string | null = null
        if (this.deps.nvidiaFields) {
          try {
            extra = await this.deps.nvidiaFields()
          } catch (err) {
            thNote = t('overlay.sensor.thFieldsFailed', { message: (err as Error).message })
            this.tell(t('overlay.sensor.thFieldsProblem', { message: (err as Error).message }))
          }
          if (extra.length === 0 && thNote === null) thNote = t('overlay.sensor.thNoFields')
        }
        const text = await this.deps.nvidiaSmi(extra)
        const r = parseNvidiaSmi(text)
        let th: NvidiaThrottle | null = null
        if (extra.length > 0) {
          try {
            th = parseNvidiaThrottle(text, extra)
          } catch (err) {
            thNote = t('overlay.sensor.thReasonsFailed', { message: (err as Error).message })
            this.tell(t('overlay.sensor.thReasonsProblem', { message: (err as Error).message }))
          }
        }
        // throttle: end
        const na = missing(t('overlay.sensor.nvidiaNa'), t('overlay.sensor.nvidiaNaShort'))
        const load = r.load === null ? na : ok(r.load)
        const temp = r.temp === null ? na : ok(r.temp)
        return { load, temp, clock: { clock: r.clock ?? null, clockMax: r.clockMax ?? null }, th, thNote, vendor: 'nvidia' } // throttle
      } catch (err) {
        this.tell(t('overlay.sensor.nvidiaProblem', { message: (err as Error).message }))
        const m = missing(t('overlay.sensor.nvidiaFailed', { message: (err as Error).message }), t('overlay.sensor.nvidiaFailedShort'))
        return { load: m, temp: m, clock: null }
      }
    }
    this.deps.gpu.tick()
    const v = this.deps.gpu.read()
    if (v !== null) return { load: ok(v), temp: null, clock: null, vendor: 'other' } // throttle
    const why = this.deps.gpu.failure
    if (why !== null) {
      this.tell(t('overlay.sensor.gpuLoadFailed', { why }))
      return { load: missing(t('overlay.sensor.gpuLoadFailed', { why }), t('overlay.sensor.counterError')), temp: null, clock: null }
    }
    if (this.deps.gpu.hasNoEngines) {
      return { load: missing(t('overlay.sensor.gpuNoEngines'), t('overlay.sensor.noGpuCounters')), temp: null, clock: null }
    }
    return { load: missing(t('overlay.sensor.gpuStarting'), t('overlay.sensor.starting')), temp: null, clock: null }
  }

  /** Temperatures from LibreHardwareMonitor, with the reason for each missing one. */
  private async lhmReading(): Promise<{ cpu: number | null; gpu: number | null; cpuWhy: Metric; gpuWhy: Metric }> {
    const cpuNeeded = missing(t('overlay.sensor.lhmCpu'), t('overlay.sensor.lhmShort'))
    const gpuNeeded = missing(t('overlay.sensor.lhmGpu'), t('overlay.sensor.lhmShort'))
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
      const noCpu = missing(t('overlay.sensor.lhmNoCpu'), t('overlay.sensor.lhmRunAsAdmin'))
      const noGpu = missing(t('overlay.sensor.lhmNoGpu'), t('overlay.sensor.lhmRunAsAdmin'))
      return { cpu, gpu, cpuWhy: noCpu, gpuWhy: noGpu }
    } catch (err) {
      this.tell(t('overlay.sensor.lhmProblem', { message: (err as Error).message }))
      const m = missing(t('overlay.sensor.lhmFailed', { message: (err as Error).message }), t('overlay.sensor.lhmUnreadable'))
      return { cpu: null, gpu: null, cpuWhy: m, gpuWhy: m }
    }
  }
}
