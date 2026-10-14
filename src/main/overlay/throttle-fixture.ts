/**
 * Safe-mode demo only (GCC_THROTTLE_FIXTURE=1, together with GCC_SAFE_MODE=1): made-up sensor
 * readings that walk through a cool stretch, thermal throttling, a power cap and a light-load
 * stretch, so the Throttling views can be shown without a hot PC. Nothing here reads or writes
 * hardware; it replaces the readings after the real reader ran.
 */
import type { Metric, SensorReading } from '../../shared/types'
import { emptyReading, GPU_REASON_BITS, type ThReading } from '../../shared/throttle'

// throttle: begin

const ok = (value: number): Metric => ({ value, unavailable: null })

/** One cycle is 100 seconds: 0-30 fine, 30-60 hot (thermal), 60-80 power cap, 80-100 light load. */
export const FIXTURE_CYCLE_SEC = 100

export function throttleFixtureReading(tick: number, base: SensorReading): SensorReading {
  const t = tick % FIXTURE_CYCLE_SEC
  const thr: ThReading = { ...emptyReading(), gpuVendor: 'nvidia', gpuReasonsKnown: 0xff, gpuPowerLimitW: 115, gpuFanPct: 62, cpuFreqPct: 100, cpuPerfPct: 130, cpuPerfLimit: 100, onBattery: false, powerScheme: 'Balanced' }
  let gpuLoad = 98
  let gpuTemp = 72
  let clock = 2480
  let tLimit = 15
  let draw = 104
  let reasons = 0
  if (t >= 30 && t < 60) {
    gpuTemp = 83
    clock = 1710
    tLimit = 1
    draw = 92
    thr.gpuFanPct = 100
    reasons = GPU_REASON_BITS.sw_thermal_slowdown
  } else if (t >= 60 && t < 80) {
    gpuTemp = 76
    clock = 1950
    tLimit = 8
    draw = 115
    reasons = GPU_REASON_BITS.sw_power_cap
  } else if (t >= 80) {
    gpuLoad = 12
    gpuTemp = 55
    clock = 420
    tLimit = 30
    draw = 25
    reasons = GPU_REASON_BITS.gpu_idle
  }
  thr.gpuReasons = reasons
  thr.gpuTLimit = tLimit
  thr.gpuPowerW = draw
  return {
    ...base,
    gpuLoad: ok(gpuLoad),
    gpuTemp: ok(gpuTemp),
    gpuClock: ok(clock),
    gpuClockMax: ok(2520),
    throttle: { reading: thr, notReported: [], gpuNote: null, cpuNote: null }
  }
}

// throttle: end
