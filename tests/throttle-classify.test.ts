/**
 * Throttle view, part 2: the explainer (per second and per session), CPU below-max-under-load vs
 * idle power saving, battery/AC, advice mapping, the bottleneck classifier consuming it, and the
 * sessions.json 3 -> 4 migration.
 */
import { describe, expect, it } from 'vitest'
import { i18nFor } from '../src/shared/i18n'
import {
  adviceFor,
  classifyThrottle,
  emptyReading,
  evidenceText,
  GPU_REASON_BITS,
  mergeReadings,
  summarizeThrottle,
  summaryLine,
  throttleSummarySchema,
  THROTTLE_KINDS,
  type ThCore,
  type ThReading,
  type ThSecond
} from '../src/shared/throttle'
import { classifyBottleneck, mergeSamples, throttleSeries, type BnSample } from '../src/shared/bottleneck'
import { sessionsFileSchema } from '../src/shared/sessions'
import { SESSIONS_MIGRATIONS } from '../src/main/sessions/service'
import { SESSIONS_FILE_VERSION } from '../src/shared/sessions'

const en = i18nFor('en')

const core = (over: Partial<ThCore> = {}): ThCore => ({ gpuLoad: 98, cpuLoad: 40, gpuTemp: 70, cpuTemp: null, clock: 2400, clockMax: 2520, ...over })
const thr = (over: Partial<ThReading> = {}): ThReading => ({ ...emptyReading(), gpuVendor: 'nvidia', gpuReasons: 0, gpuReasonsKnown: 0xff, ...over })

describe('GPU classification', () => {
  it('thermal reasons win and are limiting', () => {
    for (const id of ['sw_thermal_slowdown', 'hw_thermal_slowdown'] as const) {
      const v = classifyThrottle(core({ clock: 1700 }), thr({ gpuReasons: GPU_REASON_BITS[id] }))
      expect(v.kind).toBe('thermal')
      expect(v.limiting).toBe(true)
      expect(v.scope).toBe('gpu')
      expect(v.basis).toBe('reported')
    }
  })

  it('power brake and hardware slowdown are power limits; a power cap far below max is limiting', () => {
    expect(classifyThrottle(core(), thr({ gpuReasons: GPU_REASON_BITS.hw_power_brake_slowdown })).kind).toBe('power-limit')
    expect(classifyThrottle(core(), thr({ gpuReasons: GPU_REASON_BITS.hw_slowdown })).limiting).toBe(true)
    const cap = classifyThrottle(core({ clock: 1800 }), thr({ gpuReasons: GPU_REASON_BITS.sw_power_cap }))
    expect(cap.kind).toBe('power-limit')
    expect(cap.limiting).toBe(true)
  })

  it('a power cap with clocks near maximum is touching the cap, not limiting', () => {
    const v = classifyThrottle(core({ clock: 2450 }), thr({ gpuReasons: GPU_REASON_BITS.sw_power_cap }))
    expect(v.kind).toBe('power-limit')
    expect(v.limiting).toBe(false)
  })

  it('gpu_idle is power saving, application clocks are driver-managed, neither is limiting', () => {
    const idle = classifyThrottle(core({ gpuLoad: 5, clock: 300 }), thr({ gpuReasons: GPU_REASON_BITS.gpu_idle }))
    expect(idle.kind).toBe('power-saving')
    expect(idle.limiting).toBe(false)
    const apps = classifyThrottle(core({ clock: 1500 }), thr({ gpuReasons: GPU_REASON_BITS.applications_clocks_setting }))
    expect(apps.kind).toBe('driver-managed')
    expect(apps.limiting).toBe(false)
  })

  it('sync_boost alone and no active reason is not throttled', () => {
    expect(classifyThrottle(core(), thr({ gpuReasons: GPU_REASON_BITS.sync_boost })).kind).toBe('none')
    expect(classifyThrottle(core(), thr({ gpuReasons: 0 })).kind).toBe('none')
  })

  it('low clocks under saturation with reasons reported and none active are "unknown" (voltage/reliability)', () => {
    const v = classifyThrottle(core({ clock: 1500, gpuLoad: 99 }), thr({ gpuReasons: 0 }))
    expect(v.kind).toBe('unknown')
    expect(v.limiting).toBe(true)
  })

  it('when the driver reports no reasons, clocks and temperature decide and the basis says inferred', () => {
    const hot = classifyThrottle(core({ clock: 1500, gpuTemp: 84 }), thr({ gpuReasons: null, gpuReasonsKnown: 0 }))
    expect(hot.kind).toBe('thermal')
    expect(hot.basis).toBe('inferred')
    const cool = classifyThrottle(core({ clock: 1500, gpuTemp: 65 }), null)
    expect(cool.kind).toBe('unknown')
    const lowLoad = classifyThrottle(core({ clock: 400, gpuLoad: 10 }), null)
    expect(lowLoad.kind).toBe('power-saving')
    expect(lowLoad.limiting).toBe(false)
  })

  it('nothing readable at all is "unknown" with basis none, never "not throttled"', () => {
    const v = classifyThrottle({ gpuLoad: 90, cpuLoad: null, gpuTemp: 60, cpuTemp: null, clock: null, clockMax: null }, null)
    expect(v.kind).toBe('unknown')
    expect(v.basis).toBe('none')
    expect(v.limiting).toBe(false)
  })
})

describe('CPU classification', () => {
  const cpu = (load: number, over: Partial<ThReading> = {}, c: Partial<ThCore> = {}): ReturnType<typeof classifyThrottle> =>
    classifyThrottle({ gpuLoad: null, cpuLoad: load, gpuTemp: null, cpuTemp: null, clock: null, clockMax: null, ...c }, { ...emptyReading(), ...over })

  it('below its maximum frequency under high load is flagged', () => {
    const v = cpu(90, { cpuFreqPct: 60 })
    expect(v.scope).toBe('cpu')
    expect(v.limiting).toBe(true)
    expect(v.kind).toBe('unknown')
  })

  it('below maximum at LOW load is idle power saving and must not be flagged', () => {
    const v = cpu(8, { cpuFreqPct: 30, cpuPerfLimit: 100 })
    expect(v.kind).toBe('power-saving')
    expect(v.limiting).toBe(false)
  })

  it('at maximum under load is fine', () => {
    const v = cpu(95, { cpuFreqPct: 100, cpuPerfLimit: 100 })
    expect(v.kind).toBe('none')
    expect(v.limiting).toBe(false)
  })

  it('a performance limit under load is a power limit, and thermal when the CPU is hot (LibreHardwareMonitor)', () => {
    expect(cpu(90, { cpuFreqPct: 100, cpuPerfLimit: 70 }).kind).toBe('power-limit')
    expect(cpu(90, { cpuFreqPct: 100, cpuPerfLimit: 70 }, { cpuTemp: 93 }).kind).toBe('thermal')
  })

  it('at the CPU temperature limit under load is thermal', () => {
    expect(cpu(85, {}, { cpuTemp: 99 }).kind).toBe('thermal')
  })

  it('on battery or a saver plan, low CPU clocks under load are the power mode', () => {
    expect(cpu(90, { cpuFreqPct: 60, onBattery: true }).kind).toBe('power-mode')
    expect(cpu(90, { cpuFreqPct: 60, onBattery: false, powerScheme: 'Power saver' }).kind).toBe('power-mode')
    expect(cpu(90, { cpuFreqPct: 60, onBattery: false, powerScheme: 'Balanced' }).kind).toBe('unknown')
  })

  it('falls back to % Processor Performance when % of Maximum Frequency is missing', () => {
    expect(cpu(90, { cpuPerfPct: 60 }).limiting).toBe(true)
    expect(cpu(90, { cpuPerfPct: 140 }).limiting).toBe(false)
  })

  it('on battery the GPU power limit is attributed to the power mode', () => {
    const v = classifyThrottle(core({ clock: 1500 }), thr({ gpuReasons: GPU_REASON_BITS.sw_power_cap, onBattery: true }))
    expect(v.kind).toBe('power-mode')
    expect(v.limiting).toBe(true)
  })

  it('no CPU counters leaves the CPU half out', () => {
    const v = classifyThrottle(core(), thr())
    expect(v.cpu).toBeNull()
  })
})

describe('evidence text and advice', () => {
  it('puts the numbers in a sentence', () => {
    const c = core({ gpuTemp: 83, clock: 1710, clockMax: 2520 })
    const t = thr({ gpuReasons: GPU_REASON_BITS.sw_power_cap, gpuPowerW: 115, gpuPowerLimitW: 115 })
    const s = evidenceText(classifyThrottle(c, t), c, t, en.t)
    expect(s).toMatch(/GPU at 83 C/)
    expect(s).toMatch(/clocks 1710 of 2520 MHz/)
    expect(s).toMatch(/reason: power cap/)
    expect(s).toMatch(/power 115 of 115 W/)
  })

  it('every kind has advice; only the problem kinds list steps; no advice claims GCC changes settings', () => {
    for (const k of THROTTLE_KINDS) {
      const a = adviceFor(k, 'gpu', en.t)
      expect(a.headline.length).toBeGreaterThan(5)
      expect(a.explain.length).toBeGreaterThan(5)
      expect(JSON.stringify(a)).not.toMatch(/GCC will (set|change|raise|lower)/i)
    }
    expect(adviceFor('thermal', 'gpu', en.t).steps.join(' ')).toMatch(/dust/i)
    expect(adviceFor('thermal', 'gpu', en.t).steps.join(' ')).toMatch(/fan curve/i)
    expect(adviceFor('power-limit', 'gpu', en.t).steps.join(' ')).toMatch(/power limit/i)
    expect(adviceFor('power-mode', 'cpu', en.t).steps.join(' ')).toMatch(/Plug in/i)
    expect(adviceFor('power-mode', 'cpu', en.t).steps.join(' ')).toMatch(/Power mode/i)
    expect(adviceFor('power-saving', null, en.t).steps).toEqual(['Nothing to fix.'])
    expect(adviceFor('none', null, en.t).steps).toEqual([])
  })
})

const sec = (n: number, c: Partial<ThCore>, t: ThReading | null, play = true): ThSecond[] =>
  Array.from({ length: n }, () => ({ w: 1, play, core: core(c), thr: t }))

describe('session summary', () => {
  it('computes the share, the worst stretch with its time and cause, and a timeline', () => {
    const seconds = [
      ...sec(60, {}, thr({ gpuReasons: 0 })),
      ...sec(20, { gpuTemp: 84, clock: 1700 }, thr({ gpuReasons: GPU_REASON_BITS.sw_thermal_slowdown })),
      ...sec(40, {}, thr({ gpuReasons: 0 })),
      ...sec(10, { clock: 1800 }, thr({ gpuReasons: GPU_REASON_BITS.sw_power_cap })),
      ...sec(30, { gpuLoad: 8, clock: 300 }, thr({ gpuReasons: GPU_REASON_BITS.gpu_idle }))
    ]
    const s = summarizeThrottle(seconds, en.t)
    expect(s).not.toBeNull()
    expect(throttleSummarySchema.safeParse(s).success).toBe(true)
    expect(s?.playSec).toBe(160)
    expect(s?.throttledSec).toBe(30)
    expect(s?.share).toBe(0.19)
    expect(s?.bySec.thermal).toBe(20)
    expect(s?.bySec.powerLimit).toBe(10)
    expect(s?.bySec.powerSaving).toBe(30)
    expect(s?.dominant).toBe('thermal')
    expect(s?.worst).toMatchObject({ atSec: 60, durSec: 20, kind: 'thermal', scope: 'gpu' })
    expect(s?.worst?.text).toMatch(/GPU at 84 C/)
    expect(s?.timeline).toMatch(/^[tpbudsn-]+$/)
    expect(s?.timeline).toContain('t')
    expect(s?.timeline).toContain('s')
    expect(summaryLine(s as NonNullable<typeof s>, en.t)).toMatch(/19%.*heat/)
  })

  it('idle power saving alone gives zero throttled time', () => {
    const s = summarizeThrottle(sec(100, { gpuLoad: 5, cpuLoad: 5, clock: 300 }, thr({ gpuReasons: GPU_REASON_BITS.gpu_idle, cpuFreqPct: 30 })), en.t)
    expect(s?.throttledSec).toBe(0)
    expect(s?.dominant).toBeNull()
    expect(summaryLine(s as NonNullable<typeof s>, en.t)).toMatch(/No throttling/)
  })

  it('menus and loading (play=false) are not counted; too little play gives null', () => {
    expect(summarizeThrottle(sec(100, { clock: 1000 }, thr({ gpuReasons: GPU_REASON_BITS.sw_thermal_slowdown }), false), en.t)).toBeNull()
    expect(summarizeThrottle(sec(10, {}, thr()), en.t)).toBeNull()
    expect(summarizeThrottle([], en.t)).toBeNull()
  })

  it('unreadable seconds are counted apart, and a missing reason field is listed', () => {
    const s = summarizeThrottle([
      ...sec(40, { clock: null, clockMax: null, gpuTemp: null }, null),
      ...sec(40, { clock: null, clockMax: null }, thr({ gpuReasons: null, gpuReasonsKnown: 0 }))
    ], en.t)
    expect(s?.unreadSec).toBe(80)
    expect(s?.missing).toContain('gpu-clocks')
    expect(s?.missing).toContain('cpu-counters')
  })

  it('non-NVIDIA is recorded as NVIDIA-only', () => {
    const s = summarizeThrottle(sec(60, { clock: null, clockMax: null }, { ...emptyReading(), gpuVendor: 'other' }), en.t)
    expect(s?.gpuVendor).toBe('other')
    expect(s?.missing).toContain('gpu-nvidia-only')
  })
})

describe('mergeReadings', () => {
  it('keeps active reasons from either side and the extremes', () => {
    const m = mergeReadings(thr({ gpuReasons: 0x4, gpuPowerW: 100 }), thr({ gpuReasons: 0x20, gpuPowerW: 110, onBattery: true }))
    expect(m?.gpuReasons).toBe(0x24)
    expect(m?.gpuPowerW).toBe(110)
    expect(m?.onBattery).toBe(true)
    expect(mergeReadings(null, null)).toBeNull()
  })
})

// ---- the Bottleneck coach consumes the explainer ---------------------------------------------

function run(sec: number, over: Partial<BnSample>): BnSample[] {
  return Array.from({ length: sec }, () => ({
    w: 1,
    frames: 90,
    meanMs: 11.1,
    p99Ms: 14,
    cv: 0.12,
    cpu: 40,
    maxCore: 60,
    gpu: 98,
    ramFreePct: 40,
    commitPct: 50,
    disk: 10,
    gpuTemp: 66,
    cpuTemp: 58,
    clockMhz: 2450,
    clockMaxMhz: 2520,
    ping: null,
    ...over
  }))
}

describe('bottleneck coach uses the explainer', () => {
  it('a reported thermal slowdown makes the verdict thermal even without a hot reading', () => {
    const v = classifyBottleneck(run(300, { clockMhz: 1700, thr: thr({ gpuReasons: GPU_REASON_BITS.sw_thermal_slowdown }) }), { logicalCores: 16 })
    expect(v?.kind).toBe('thermal')
  })

  it('a reported power brake counts as thermal-or-power', () => {
    const v = classifyBottleneck(run(300, { clockMhz: 1700, thr: thr({ gpuReasons: GPU_REASON_BITS.hw_power_brake_slowdown }) }), { logicalCores: 16 })
    expect(v?.kind).toBe('thermal')
  })

  it('the old clock-and-temperature rule still works when the driver reports no reasons', () => {
    const v = classifyBottleneck(run(300, { clockMhz: 1700, gpuTemp: 85 }), { logicalCores: 16 })
    expect(v?.kind).toBe('thermal')
  })

  it('idle power saving never makes a thermal verdict', () => {
    const v = classifyBottleneck(run(300, { gpu: 99, thr: thr({ gpuReasons: GPU_REASON_BITS.gpu_idle }) }), { logicalCores: 16 })
    expect(v?.kind).not.toBe('thermal')
  })

  it('merged samples keep the throttle reasons of both seconds', () => {
    const a = run(1, { thr: thr({ gpuReasons: 0x4 }) })[0] as BnSample
    const b = run(1, { thr: thr({ gpuReasons: 0x20 }) })[0] as BnSample
    expect(mergeSamples(a, b).thr?.gpuReasons).toBe(0x24)
  })

  it('the throttle series marks the same steady-state seconds the verdict uses', () => {
    const samples = [...run(10, { frames: 0, meanMs: null }), ...run(60, {})]
    const series = throttleSeries(samples)
    expect(series.filter((s) => s.play).length).toBe(60 - 10) // first 20 s are warm-up
  })
})

// ---- sessions.json 3 -> 4 ---------------------------------------------------------------------

describe('sessions.json migration to version 4', () => {
  const summary = { frames: 1000, avgFps: 80, low1Fps: 60, low01Fps: null, spikes: 0, maxFrametimeMs: 20, avgCpuLoad: 30, avgGpuLoad: 90, bottleneck: null }
  const rec = {
    id: 's1',
    gameId: 'g',
    gameName: 'Game',
    exe: 'game.exe',
    startedAt: '2026-10-01T10:00:00.000Z',
    endedAt: '2026-10-01T11:00:00.000Z',
    durationMs: 3600000,
    applied: { bypass: null, boost: false, gamma: null, crosshair: false, overlay: true },
    restore: 'clean',
    endReason: 'game-exited',
    problems: [],
    notes: [],
    clockWarning: false,
    summary
  }

  it('is version 5 and the 4 -> 5 step sets throttle to null on summaries only', () => {
    expect(SESSIONS_FILE_VERSION).toBe(5)
    const step = SESSIONS_MIGRATIONS[4]
    expect(step).toBeTypeOf('function')
    const out = step?.({ version: 4, sessions: [rec, { ...rec, id: 's2', summary: null }], active: [], lag: { enabled: true, sensitivity: 'normal' } }) as { version: number; sessions: { summary: { throttle?: unknown } | null }[] }
    expect(out.version).toBe(5)
    expect(out.sessions[0]?.summary?.throttle).toBeNull()
    expect(out.sessions[1]?.summary).toBeNull()
    expect(sessionsFileSchema.safeParse(out).success).toBe(true)
  })

  it('the whole chain 1 -> 5 is intact', () => {
    for (const from of [1, 2, 3, 4]) expect(SESSIONS_MIGRATIONS[from]).toBeTypeOf('function')
    let raw: unknown = { version: 1, sessions: [{ ...rec, summary: undefined }], active: [] }
    for (let v = 1; v < SESSIONS_FILE_VERSION; v++) raw = (SESSIONS_MIGRATIONS[v] as (r: unknown) => unknown)(raw)
    expect((raw as { version: number }).version).toBe(5)
    expect(sessionsFileSchema.safeParse(raw).success).toBe(true)
  })
})
