/**
 * Throttle view, part 1: the NVML bitmask, the individual flags, fields a driver does not have,
 * the nvidia-smi field probe and the sensor reader that feeds the explainer.
 */
import { describe, expect, it } from 'vitest'
import {
  ALL_REASON_BITS,
  combineReasons,
  decodeGpuReasons,
  GPU_REASON_BITS,
  GPU_REASON_IDS,
  parseReasonFlag,
  parseReasonMask
} from '../src/shared/throttle'
import { parseNvidiaThrottle, pickThrottleFields, SensorReader, type SensorDeps } from '../src/main/overlay/sensors'

describe('throttle reason bitmask', () => {
  it('decodes every reason on its own', () => {
    for (const id of GPU_REASON_IDS) expect(decodeGpuReasons(GPU_REASON_BITS[id])).toEqual([id])
  })

  it('decodes combinations in a fixed order and ignores display_clock_setting', () => {
    expect(decodeGpuReasons(0x4 | 0x20)).toEqual(['sw_power_cap', 'sw_thermal_slowdown'])
    expect(decodeGpuReasons(0x100)).toEqual([])
    expect(decodeGpuReasons(ALL_REASON_BITS)).toEqual([...GPU_REASON_IDS])
    expect(decodeGpuReasons(0)).toEqual([])
  })

  it('null means not reported, not "no reason"', () => {
    expect(decodeGpuReasons(null)).toEqual([])
    expect(parseReasonMask('[N/A]')).toBeNull()
    expect(parseReasonMask('N/A')).toBeNull()
    expect(parseReasonMask('')).toBeNull()
    expect(parseReasonMask(undefined)).toBeNull()
    expect(parseReasonFlag('[N/A]')).toBeNull()
    expect(parseReasonFlag(undefined)).toBeNull()
  })

  it('parses nvidia-smi masks and flags, and raises on garbage', () => {
    expect(parseReasonMask('0x0000000000000004')).toBe(4)
    expect(parseReasonMask('0x0000000000000001')).toBe(1)
    expect(parseReasonFlag('Active')).toBe(true)
    expect(parseReasonFlag('Not Active')).toBe(false)
    expect(() => parseReasonMask('banana')).toThrow(/unexpected throttle-reason mask/)
    expect(() => parseReasonFlag('maybe')).toThrow(/unexpected throttle-reason flag/)
  })

  it('combines the mask with individual flags and tracks which were reported', () => {
    const all = combineReasons(0x4, {})
    expect(all.mask).toBe(0x4)
    expect(all.known).toBe(ALL_REASON_BITS)
    const flagsOnly = combineReasons(null, { sw_thermal_slowdown: true, sw_power_cap: false, gpu_idle: null })
    expect(flagsOnly.mask).toBe(GPU_REASON_BITS.sw_thermal_slowdown)
    expect(flagsOnly.known).toBe(GPU_REASON_BITS.sw_thermal_slowdown | GPU_REASON_BITS.sw_power_cap)
    const none = combineReasons(null, {})
    expect(none.mask).toBeNull()
    expect(none.known).toBe(0)
  })
})

const HELP = `
"clocks_event_reasons.active" or "clocks_throttle_reasons.active"
"clocks_event_reasons.gpu_idle" or "clocks_throttle_reasons.gpu_idle"
"clocks_event_reasons.sw_power_cap" or "clocks_throttle_reasons.sw_power_cap"
"clocks_event_reasons.sw_thermal_slowdown" or "clocks_throttle_reasons.sw_thermal_slowdown"
"temperature.gpu.tlimit"
"power.draw"
"power.limit" or "gpu.power.requested_limit"
"fan.speed"
`

describe('nvidia-smi field probe and parsing', () => {
  it('lists only the fields the driver knows, in a fixed order', () => {
    const f = pickThrottleFields(HELP)
    expect(f).toContain('clocks_throttle_reasons.active')
    expect(f).toContain('clocks_throttle_reasons.sw_power_cap')
    expect(f).not.toContain('clocks_throttle_reasons.hw_slowdown')
    expect(f).toEqual(expect.arrayContaining(['power.draw', 'power.limit', 'temperature.gpu.tlimit', 'fan.speed']))
  })

  it('falls back to the newer clocks_event_reasons names when the old ones are gone', () => {
    const f = pickThrottleFields('"clocks_event_reasons.active"\n"clocks_event_reasons.hw_slowdown"')
    expect(f).toEqual(['clocks_event_reasons.active', 'clocks_event_reasons.hw_slowdown'])
  })

  it('an empty help text gives no fields (nothing is asked for, nothing is invented)', () => {
    expect(pickThrottleFields('')).toEqual([])
  })

  it('parses a real-looking row; N/A fields become "not reported", not zero', () => {
    const fields = ['clocks_throttle_reasons.active', 'clocks_throttle_reasons.sw_power_cap', 'clocks_throttle_reasons.gpu_idle', 'power.draw', 'power.limit', 'temperature.gpu.tlimit', 'fan.speed']
    const row = '41, 32, 1425, 3105, 0x0000000000000001, Not Active, Active, [N/A], 115.00, 51, 94'
    const t = parseNvidiaThrottle(row, fields)
    expect(t.gpuReasons).toBe(0x1)
    expect(t.gpuPowerW).toBeNull()
    expect(t.gpuPowerLimitW).toBe(115)
    expect(t.gpuTLimit).toBe(51)
    expect(t.gpuFanPct).toBe(94)
    // a reported mask covers every reason bit, so none is "not reported"
    expect(t.notReported).toEqual([])
  })

  it('a driver that gives only N/A for every reason leaves the mask null', () => {
    const t = parseNvidiaThrottle('50, 61, 1400, 2500, [N/A], [N/A]', ['clocks_throttle_reasons.active', 'clocks_throttle_reasons.sw_power_cap'])
    expect(t.gpuReasons).toBeNull()
    expect(t.notReported.length).toBe(GPU_REASON_IDS.length)
  })

  it('raises on an unreadable number instead of guessing', () => {
    expect(() => parseNvidiaThrottle('1, 2, 3, 4, abc', ['power.draw'])).toThrow(/unexpected nvidia-smi value/)
  })
})

describe('SensorReader throttle reading', () => {
  const deps = (over: Partial<SensorDeps> = {}): SensorDeps => ({
    cpu: { start: () => undefined, stop: () => undefined, read: () => 90, failure: null },
    gpu: { tick: () => undefined, stop: () => undefined, read: () => 12, failure: null, hasNoEngines: false },
    hasNvidia: false,
    legacyCpuLoad: async () => 50,
    nvidiaSmi: async () => '',
    lhmPresent: async () => false,
    lhmSensors: async () => [],
    now: () => 1_000_000,
    onProblem: () => undefined,
    ...over
  })

  it('NVIDIA: throttle reasons, power and AC/battery come through; one query for everything', async () => {
    let asked: readonly string[] = []
    const r = await new SensorReader(
      deps({
        hasNvidia: true,
        nvidiaFields: async () => ['clocks_throttle_reasons.active', 'power.draw', 'power.limit'],
        nvidiaSmi: async (extra) => {
          asked = extra ?? []
          return '95, 83, 1710, 2520, 0x0000000000000004, 113.5, 115.00'
        },
        onBattery: () => false,
        powerScheme: async () => 'Balanced'
      })
    ).read()
    expect(asked).toEqual(['clocks_throttle_reasons.active', 'power.draw', 'power.limit'])
    expect(r.throttle?.reading.gpuVendor).toBe('nvidia')
    expect(r.throttle?.reading.gpuReasons).toBe(0x4)
    expect(r.throttle?.reading.gpuPowerW).toBe(113.5)
    expect(r.throttle?.reading.onBattery).toBe(false)
    expect(r.throttle?.reading.powerScheme).toBe('Balanced')
    expect(r.gpuTemp.value).toBe(83)
  })

  it('a driver that lists no throttle fields is said plainly and the base query still works', async () => {
    const r = await new SensorReader(deps({ hasNvidia: true, nvidiaFields: async () => [], nvidiaSmi: async () => '60, 70, 1500, 2500' })).read()
    expect(r.gpuLoad.value).toBe(60)
    expect(r.throttle?.reading.gpuReasons).toBeNull()
    expect(r.throttle?.gpuNote).toMatch(/lists none/)
  })

  it('non-NVIDIA GPUs get the NVIDIA-only sentence', async () => {
    const r = await new SensorReader(deps()).read()
    expect(r.throttle?.reading.gpuVendor).toBe('other')
    expect(r.throttle?.gpuNote).toMatch(/NVIDIA-only/)
  })

  it('CPU frequency counters are read from the existing per-core stream when present', async () => {
    const r = await new SensorReader(
      deps({
        cores: {
          start: () => undefined,
          stop: () => undefined,
          readMaxCore: () => 50,
          readDisk: () => 5,
          failure: null,
          diskWhy: null,
          freqWhy: null,
          readFreq: () => ({ perfPct: 80, freqPct: 70, limitPct: 90 })
        }
      })
    ).read()
    expect(r.throttle?.reading.cpuFreqPct).toBe(70)
    expect(r.throttle?.reading.cpuPerfLimit).toBe(90)
  })
})
