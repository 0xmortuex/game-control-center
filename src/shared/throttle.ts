/**
 * Throttle and power-limit view: why clocks fell during a game, in plain words. Pure: no clock, no
 * files, no Electron. The main process feeds one reading per second (GPU throttle reasons from
 * nvidia-smi, CPU frequency/limit counters, AC/battery, the active power plan); the renderer and
 * the Bottleneck coach classify it with the same function, so there is ONE mechanism.
 *
 * Honesty rules:
 *  - A reading that was not reported is `null`, never zero and never "not throttled". A driver
 *    that lacks a field is reported as "not reported by this driver".
 *  - Low clocks at low load are power saving, not a problem.
 *  - Advice is text only. GCC never changes GPU, BIOS or power settings.
 */
import { z } from 'zod'

// throttle: begin

// ---- GPU throttle reasons (NVML bitmask) ------------------------------------------------------

export const GPU_REASON_IDS = [
  'gpu_idle',
  'applications_clocks_setting',
  'sw_power_cap',
  'hw_slowdown',
  'sync_boost',
  'sw_thermal_slowdown',
  'hw_thermal_slowdown',
  'hw_power_brake_slowdown'
] as const
export type GpuReasonId = (typeof GPU_REASON_IDS)[number]

/** NVML `clocksThrottleReason*` bits (nvml.h). `display_clock_setting` (0x100) is not a limit and is ignored. */
export const GPU_REASON_BITS: Readonly<Record<GpuReasonId, number>> = {
  gpu_idle: 0x1,
  applications_clocks_setting: 0x2,
  sw_power_cap: 0x4,
  hw_slowdown: 0x8,
  sync_boost: 0x10,
  sw_thermal_slowdown: 0x20,
  hw_thermal_slowdown: 0x40,
  hw_power_brake_slowdown: 0x80
}
export const ALL_REASON_BITS = GPU_REASON_IDS.reduce((a, id) => a | GPU_REASON_BITS[id], 0)

export const REASON_LABEL: Readonly<Record<GpuReasonId, string>> = {
  gpu_idle: 'GPU idle (nothing to do)',
  applications_clocks_setting: 'clocks set by an application or vendor tool',
  sw_power_cap: 'power cap',
  hw_slowdown: 'hardware slowdown',
  sync_boost: 'sync boost',
  sw_thermal_slowdown: 'software thermal slowdown',
  hw_thermal_slowdown: 'hardware thermal slowdown',
  hw_power_brake_slowdown: 'external power brake'
}

/** The reasons whose bit is set in `mask`, in a fixed order. */
export function decodeGpuReasons(mask: number | null): GpuReasonId[] {
  if (mask === null) return []
  return GPU_REASON_IDS.filter((id) => (mask & GPU_REASON_BITS[id]) !== 0)
}

/** nvidia-smi prints the mask as "0x0000000000000004"; N/A and blanks are "not reported" (null). Garbage raises. */
export function parseReasonMask(text: string | undefined): number | null {
  if (text === undefined) return null
  const t = text.trim()
  if (t === '' || /^\[?N\/A\]?$/i.test(t) || /not supported/i.test(t)) return null
  if (!/^(0x[0-9a-f]+|\d+)$/i.test(t)) throw new Error(`unexpected throttle-reason mask "${t}"`)
  return Number(BigInt(t) & 0xffffffffn)
}

/** "Active" / "Not Active"; N/A and blanks are null. */
export function parseReasonFlag(text: string | undefined): boolean | null {
  if (text === undefined) return null
  const t = text.trim()
  if (t === '' || /^\[?N\/A\]?$/i.test(t) || /not supported/i.test(t)) return null
  if (/^not active$/i.test(t)) return false
  if (/^active$/i.test(t)) return true
  throw new Error(`unexpected throttle-reason flag "${t}"`)
}

/**
 * Combine the `active` mask and the individual flags (each may be missing). `known` has a bit for
 * every reason whose state the driver reported; `mask` is null only when nothing was reported.
 */
export function combineReasons(active: number | null, flags: Partial<Record<GpuReasonId, boolean | null>>): { mask: number | null; known: number } {
  let mask = active === null ? 0 : active & ALL_REASON_BITS
  let known = active === null ? 0 : ALL_REASON_BITS
  for (const id of GPU_REASON_IDS) {
    const f = flags[id]
    if (f === null || f === undefined) continue
    known |= GPU_REASON_BITS[id]
    if (f) mask |= GPU_REASON_BITS[id]
    else if (active === null) mask &= ~GPU_REASON_BITS[id]
  }
  return { mask: known === 0 ? null : mask, known }
}

// ---- readings ---------------------------------------------------------------------------------

export const THROTTLE_KINDS = ['none', 'thermal', 'power-limit', 'power-saving', 'power-mode', 'driver-managed', 'unknown'] as const
export type ThrottleKind = (typeof THROTTLE_KINDS)[number]

export const KIND_TITLE: Readonly<Record<ThrottleKind, string>> = {
  none: 'Not throttled',
  thermal: 'Thermal throttling',
  'power-limit': 'Power limit',
  'power-saving': 'Power saving (not a problem)',
  'power-mode': 'Battery or Windows power mode',
  'driver-managed': 'Clocks set by an application or driver',
  unknown: 'Clocks low, no reason reported'
}

/** The readings only this view needs, one second. Every member is null when it was not reported. */
export interface ThReading {
  /** 'nvidia' = full reasons possible; 'other' = a non-NVIDIA GPU (Windows counters only). */
  gpuVendor: 'nvidia' | 'other' | null
  /** Active throttle-reason bits, null when the driver reports none of them. */
  gpuReasons: number | null
  /** Bits whose state the driver actually reported. */
  gpuReasonsKnown: number
  /** Degrees C below the GPU's thermal limit (nvidia-smi temperature.gpu.tlimit). */
  gpuTLimit: number | null
  gpuPowerW: number | null
  gpuPowerLimitW: number | null
  gpuFanPct: number | null
  /** `% of Maximum Frequency` (100 = at the maximum Windows allows). */
  cpuFreqPct: number | null
  /** `% Processor Performance` (relative to the base clock, above 100 when boosting). */
  cpuPerfPct: number | null
  /** `% Performance Limit` (100 = nothing is limiting it). */
  cpuPerfLimit: number | null
  onBattery: boolean | null
  powerScheme: string | null
}

/** What the sensor reader hands the page each second: the readings plus what could not be read and why. */
export interface ThrottleSensor {
  reading: ThReading
  /** Reasons this driver does not report (shown as "not reported by this driver", never as not active). */
  notReported: GpuReasonId[]
  gpuNote: string | null
  cpuNote: string | null
}

/** The readings the Bottleneck coach already has, restated for this module (no import cycle). */
export interface ThCore {
  gpuLoad: number | null
  cpuLoad: number | null
  gpuTemp: number | null
  cpuTemp: number | null
  clock: number | null
  clockMax: number | null
}

export const GPU_HIGH_LOAD = 70
/** Under this load clocks are low because there is little to do. */
export const LOW_LOAD = 40
/** Clocks under this share of the maximum, at high load, count as "low". */
export const CLOCK_LOW_RATIO = 0.85
/** A power cap with clocks at or above this share of the maximum is "touching the cap", not limiting. */
export const CAP_MINOR_RATIO = 0.9
export const GPU_HOT_C = 80
export const CPU_AT_LIMIT_C = 98
export const CPU_HOT_C = 90
export const CPU_HIGH_LOAD = 70
export const CPU_FREQ_LOW = 85
export const CPU_LIMIT_BELOW = 95
/** Saturated enough that "clocks should be at maximum" is a fair expectation when no reason is reported. */
export const GPU_SATURATED = 85

export function emptyReading(): ThReading {
  return {
    gpuVendor: null,
    gpuReasons: null,
    gpuReasonsKnown: 0,
    gpuTLimit: null,
    gpuPowerW: null,
    gpuPowerLimitW: null,
    gpuFanPct: null,
    cpuFreqPct: null,
    cpuPerfPct: null,
    cpuPerfLimit: null,
    onBattery: null,
    powerScheme: null
  }
}

// ---- one second -------------------------------------------------------------------------------

export interface ThrottlePart {
  kind: ThrottleKind
  /** True when this is holding performance back (power saving and "none" never are). */
  limiting: boolean
  /** reported = the driver/OS said so; inferred = from clocks and temperature; none = could not be read. */
  basis: 'reported' | 'inferred' | 'none'
  reasons: GpuReasonId[]
}

export interface ThrottleVerdict extends ThrottlePart {
  scope: 'gpu' | 'cpu' | null
  gpu: ThrottlePart | null
  cpu: ThrottlePart | null
}

const RANK: Readonly<Record<ThrottleKind, number>> = {
  thermal: 6,
  'power-limit': 5,
  'power-mode': 4,
  unknown: 3,
  'driver-managed': 2,
  'power-saving': 1,
  none: 0
}
export const kindRank = (k: ThrottleKind): number => RANK[k]

export function clockRatioOf(core: Pick<ThCore, 'clock' | 'clockMax'>): number | null {
  return core.clock !== null && core.clockMax !== null && core.clockMax > 0 ? core.clock / core.clockMax : null
}

const part = (kind: ThrottleKind, limiting: boolean, basis: ThrottlePart['basis'], reasons: GpuReasonId[] = []): ThrottlePart => ({ kind, limiting, basis, reasons })

function gpuPart(core: ThCore, thr: ThReading | null | undefined): ThrottlePart | null {
  const load = core.gpuLoad
  const ratio = clockRatioOf(core)
  const mask = thr?.gpuReasons ?? null
  if (thr && mask !== null) {
    const reasons = decodeGpuReasons(mask)
    const has = (id: GpuReasonId): boolean => reasons.includes(id)
    if (has('sw_thermal_slowdown') || has('hw_thermal_slowdown')) return part('thermal', true, 'reported', reasons)
    if (has('hw_power_brake_slowdown') || has('hw_slowdown')) return part('power-limit', true, 'reported', reasons)
    if (has('sw_power_cap')) {
      const minor = ratio !== null && ratio >= CAP_MINOR_RATIO
      return part('power-limit', !minor, 'reported', reasons)
    }
    if (has('applications_clocks_setting')) return part('driver-managed', false, 'reported', reasons)
    if (has('gpu_idle')) return part('power-saving', false, 'reported', reasons)
    // Reasons were reported and none is active.
    if (ratio !== null && ratio < CLOCK_LOW_RATIO && load !== null && load >= GPU_SATURATED) return part('unknown', true, 'reported', reasons)
    return part('none', false, 'reported', reasons)
  }
  // Nothing from the driver. Clocks and temperature (nvidia-smi or LibreHardwareMonitor) can still say something.
  if (ratio !== null) {
    if (ratio < CLOCK_LOW_RATIO && (load === null || load >= GPU_HIGH_LOAD)) {
      if (core.gpuTemp !== null && core.gpuTemp >= GPU_HOT_C) return part('thermal', true, 'inferred')
      return part('unknown', true, 'inferred')
    }
    if (ratio < CLOCK_LOW_RATIO && load !== null && load < LOW_LOAD) return part('power-saving', false, 'inferred')
    return part('none', false, 'inferred')
  }
  return null
}

function cpuPart(core: ThCore, thr: ThReading | null | undefined): ThrottlePart | null {
  const load = core.cpuLoad
  const freq = thr?.cpuFreqPct ?? null
  const perf = thr?.cpuPerfPct ?? null
  const limit = thr?.cpuPerfLimit ?? null
  if (load !== null && core.cpuTemp !== null && core.cpuTemp >= CPU_AT_LIMIT_C && load >= CPU_HIGH_LOAD) return part('thermal', true, 'reported')
  const haveCounters = freq !== null || perf !== null || limit !== null
  if (!haveCounters || load === null) return null
  if (load >= CPU_HIGH_LOAD) {
    const platformLimited = limit !== null && limit < CPU_LIMIT_BELOW
    const belowMax = freq !== null ? freq < CPU_FREQ_LOW : perf !== null && perf < CPU_FREQ_LOW
    if (platformLimited || belowMax) {
      if (thr?.onBattery === true) return part('power-mode', true, 'reported')
      if (thr?.powerScheme && /saver|efficien|battery/i.test(thr.powerScheme)) return part('power-mode', true, 'reported')
      if (platformLimited) {
        if (core.cpuTemp !== null && core.cpuTemp >= CPU_HOT_C) return part('thermal', true, 'inferred')
        return part('power-limit', true, 'reported')
      }
      return part('unknown', true, 'inferred')
    }
    return part('none', false, 'reported')
  }
  if (load < LOW_LOAD && ((freq !== null && freq < CPU_FREQ_LOW) || (freq === null && perf !== null && perf < CPU_FREQ_LOW))) {
    return part('power-saving', false, 'reported')
  }
  return part('none', false, 'reported')
}

/** Classify one second. Both halves are kept; the top-level verdict is the more severe one (GPU on a tie). */
export function classifyThrottle(core: ThCore, thr: ThReading | null | undefined): ThrottleVerdict {
  let gpu = gpuPart(core, thr)
  const cpu = cpuPart(core, thr)
  // On battery the GPU's own power limits are the battery's doing: say so instead of blaming the card.
  if (gpu && thr?.onBattery === true && gpu.limiting && (gpu.kind === 'power-limit' || gpu.kind === 'unknown')) {
    gpu = { ...gpu, kind: 'power-mode' }
  }
  let top: { p: ThrottlePart; scope: 'gpu' | 'cpu' } | null = null
  for (const [p, scope] of [[gpu, 'gpu'], [cpu, 'cpu']] as const) {
    if (!p) continue
    if (top === null) {
      top = { p, scope }
      continue
    }
    const better = p.limiting !== top.p.limiting ? p.limiting : RANK[p.kind] > RANK[top.p.kind]
    if (better) top = { p, scope }
  }
  if (top === null) return { kind: 'unknown', limiting: false, basis: 'none', reasons: [], scope: null, gpu, cpu }
  return { ...top.p, scope: top.scope, gpu, cpu }
}

// ---- text -------------------------------------------------------------------------------------

const f0 = (v: number): string => String(Math.round(v))

/** The numbers behind a verdict as one plain sentence ("GPU at 83 C, clocks 1710 of 2520 MHz, reason: power cap"). */
export function evidenceText(v: ThrottleVerdict, core: ThCore, thr: ThReading | null | undefined): string {
  const bits: string[] = []
  if (v.scope === 'cpu' || (v.scope === null && v.cpu)) {
    if (core.cpuLoad !== null) bits.push(`CPU load ${f0(core.cpuLoad)}%`)
    if (thr?.cpuFreqPct != null) bits.push(`running at ${f0(thr.cpuFreqPct)}% of its maximum frequency`)
    else if (thr?.cpuPerfPct != null) bits.push(`performance ${f0(thr.cpuPerfPct)}% of base`)
    if (thr?.cpuPerfLimit != null && thr.cpuPerfLimit < 100) bits.push(`performance limit ${f0(thr.cpuPerfLimit)}%`)
    if (core.cpuTemp !== null) bits.push(`${f0(core.cpuTemp)} C`)
    if (thr?.onBattery === true) bits.push('on battery')
    else if (thr?.onBattery === false) bits.push('plugged in')
    if (thr?.powerScheme) bits.push(`power plan ${thr.powerScheme}`)
    return bits.length ? `CPU: ${bits.join(', ')}.` : 'No CPU reading.'
  }
  if (core.gpuTemp !== null) bits.push(`GPU at ${f0(core.gpuTemp)} C`)
  if (core.clock !== null && core.clockMax !== null) bits.push(`clocks ${f0(core.clock)} of ${f0(core.clockMax)} MHz`)
  else if (core.clock !== null) bits.push(`clocks ${f0(core.clock)} MHz`)
  if (core.gpuLoad !== null) bits.push(`load ${f0(core.gpuLoad)}%`)
  const active = v.reasons.filter((r) => r !== 'sync_boost')
  if (active.length) bits.push(`reason: ${active.map((r) => REASON_LABEL[r]).join(' + ')}`)
  if (thr?.gpuPowerW != null && thr.gpuPowerLimitW != null) bits.push(`power ${f0(thr.gpuPowerW)} of ${f0(thr.gpuPowerLimitW)} W`)
  else if (thr?.gpuPowerW != null) bits.push(`power ${f0(thr.gpuPowerW)} W`)
  if (thr?.gpuTLimit != null) bits.push(`${f0(thr.gpuTLimit)} C below its thermal limit`)
  if (thr?.gpuFanPct != null) bits.push(`fan ${f0(thr.gpuFanPct)}%`)
  if (thr?.onBattery === true) bits.push('on battery')
  if (v.basis === 'inferred') bits.push('no reason reported, inferred from clocks and temperature')
  return bits.length ? `${bits.join(', ')}.` : 'No GPU reading.'
}

export interface ThrottleAdvice {
  headline: string
  explain: string
  steps: string[]
}

/** Honest advice per kind. Text only: GCC never changes GPU, BIOS or power settings. */
export function adviceFor(kind: ThrottleKind, scope: 'gpu' | 'cpu' | null, nvidiaOnlyNote = false): ThrottleAdvice {
  const who = scope === 'cpu' ? 'processor' : 'graphics card'
  switch (kind) {
    case 'thermal':
      return {
        headline: `Your ${who} is slowing itself down to stay cool.`,
        explain: `Its temperature reached the point where the ${who} lowers its own speed to protect itself. That costs frame rate while it lasts.`,
        steps:
          scope === 'cpu'
            ? [
                'Clean dust from the CPU cooler and case fans, and check that the cooler is mounted firmly.',
                'Raise the case fan speed or the CPU fan curve in the BIOS or the board maker tool.',
                'On a laptop, use a hard flat surface or a stand, and keep the vents free.',
                'Old thermal paste can be renewed if the machine is several years old.'
              ]
            : [
                'Clean dust from the graphics card fans and the case filters, and check that the case has airflow in and out.',
                "Raise the fan curve in the card maker's tool (for example MSI Afterburner); GCC does not change fan or clock settings.",
                'On a laptop, use a stand or cooling pad and keep the vents free.',
                'Lowering the graphics settings or capping the frame rate also lowers the heat.'
              ]
      }
    case 'power-limit':
      return {
        headline: scope === 'cpu' ? 'The processor is held to a power or platform limit.' : 'Your graphics card is at its power limit.',
        explain:
          scope === 'cpu'
            ? 'Windows reports a performance limit on the processor (a power, current or thermal limit set by the board or laptop). It cannot say which one.'
            : 'The card reached the power it is allowed to draw, so it lowers its clocks. This is how many cards normally behave at full load.',
        steps:
          scope === 'cpu'
            ? ['Plug in the charger and check the Windows power mode.', 'On a laptop, the maker app may have a performance mode.', 'Check the BIOS for a power limit setting only if you know what it does.']
            : [
                "If the card allows it, raise the power limit in the maker's tool (for example MSI Afterburner). GCC never changes it for you.",
                'A hardware slowdown or external power brake points at the power supply or its cables: check the PCIe power connectors.',
                'A frame rate cap or lower settings reduce the power needed.'
              ]
      }
    case 'power-mode':
      return {
        headline: 'Battery or the Windows power mode is holding the hardware back.',
        explain: 'On battery, or in a power-saver mode, Windows and the drivers run the processor and graphics card slower on purpose.',
        steps: [
          'Plug in the charger.',
          'Set Windows Settings > System > Power > Power mode to Best performance while you play.',
          'Check that the active power plan is not a saver plan (GCC shows the plan name it saw).'
        ]
      }
    case 'power-saving':
      return {
        headline: 'Clocks are low because there is little to do. This is normal.',
        explain: 'When the load is low the hardware lowers its clocks to save power and heat. It speeds up again when the game asks for more.',
        steps: ['Nothing to fix.']
      }
    case 'driver-managed':
      return {
        headline: 'Clocks are set by an application or the driver.',
        explain: 'Some program or vendor tool asked the graphics card for fixed application clocks, so it does not boost freely.',
        steps: ['Look in the vendor tool (or a tuning program) for a fixed clock or an "application clocks" setting and reset it if you did not mean it.']
      }
    case 'unknown':
      return {
        headline: 'Clocks are lower than the maximum and the hardware gave no reason.',
        explain: nvidiaOnlyNote
          ? 'Only NVIDIA drivers report why clocks fall; this PC gave no reason. It can still be a normal voltage or reliability limit, where boost clocks are chosen by temperature and voltage.'
          : 'No throttle reason is active. Boost clocks are often below the stated maximum because of voltage, reliability and temperature rules, which is normal.',
        steps: ['If frame rate is fine, there is nothing to do.', 'If it is not, check temperature and the power plan, and make sure the graphics driver is current.']
      }
    default:
      return {
        headline: 'Not throttled.',
        explain: 'Clocks are not being held back by heat or a power limit.',
        steps: []
      }
  }
}

/** One short sentence for the card line and the live row. */
export function verdictSentence(v: ThrottleVerdict): string {
  if (v.basis === 'none' && v.scope === null) return 'Throttling cannot be read on this PC.'
  const where = v.scope === 'cpu' ? 'CPU' : v.scope === 'gpu' ? 'GPU' : ''
  switch (v.kind) {
    case 'none':
      return 'Not throttled.'
    case 'thermal':
      return `${where} is thermal throttling.`
    case 'power-limit':
      return v.limiting ? `${where} is held back by a power limit.` : `${where} is at its power cap with clocks near maximum.`
    case 'power-saving':
      return `${where} clocks are low to save power (low load, normal).`
    case 'power-mode':
      return 'Battery or the Windows power mode is holding performance back.'
    case 'driver-managed':
      return `${where} clocks are set by an application or driver.`
    default:
      return `${where} clocks are low and no reason was reported.`
  }
}

// ---- merging (when long runs are made coarser) --------------------------------------------------

export function mergeReadings(a: ThReading | null | undefined, b: ThReading | null | undefined): ThReading | null {
  if (!a) return b ?? null
  if (!b) return a
  const mx = (x: number | null, y: number | null): number | null => (x === null ? y : y === null ? x : Math.max(x, y))
  const mn = (x: number | null, y: number | null): number | null => (x === null ? y : y === null ? x : Math.min(x, y))
  return {
    gpuVendor: a.gpuVendor ?? b.gpuVendor,
    gpuReasons: a.gpuReasons === null ? b.gpuReasons : b.gpuReasons === null ? a.gpuReasons : a.gpuReasons | b.gpuReasons,
    gpuReasonsKnown: a.gpuReasonsKnown | b.gpuReasonsKnown,
    gpuTLimit: mn(a.gpuTLimit, b.gpuTLimit),
    gpuPowerW: mx(a.gpuPowerW, b.gpuPowerW),
    gpuPowerLimitW: mx(a.gpuPowerLimitW, b.gpuPowerLimitW),
    gpuFanPct: mx(a.gpuFanPct, b.gpuFanPct),
    cpuFreqPct: mn(a.cpuFreqPct, b.cpuFreqPct),
    cpuPerfPct: mn(a.cpuPerfPct, b.cpuPerfPct),
    cpuPerfLimit: mn(a.cpuPerfLimit, b.cpuPerfLimit),
    onBattery: a.onBattery === true || b.onBattery === true ? true : a.onBattery ?? b.onBattery,
    powerScheme: b.powerScheme ?? a.powerScheme
  }
}

// ---- a whole session --------------------------------------------------------------------------

/** One recorded second (or merged seconds): `play` is true for steady-state play (not menus or loading). */
export interface ThSecond {
  w: number
  play: boolean
  core: ThCore
  thr: ThReading | null
}

export const TIMELINE_BUCKETS = 60
/** Fewer play seconds than this and no summary is made. */
export const MIN_PLAY_SEC = 30

const KIND_CHAR: Readonly<Record<ThrottleKind, string>> = {
  none: 'n',
  thermal: 't',
  'power-limit': 'p',
  'power-saving': 's',
  'power-mode': 'b',
  'driver-managed': 'd',
  unknown: 'u'
}
export const TIMELINE_CHARS = 'tpbudsn-'

export const THROTTLE_MISSING = ['gpu-reasons', 'gpu-nvidia-only', 'gpu-clocks', 'cpu-counters'] as const
export type ThrottleMissing = (typeof THROTTLE_MISSING)[number]

export const throttleSummarySchema = z
  .object({
    v: z.literal(1),
    /** Seconds of steady-state play the numbers are based on. */
    playSec: z.number().int().min(0).max(1000000),
    /** Seconds in which something was holding performance back. */
    throttledSec: z.number().int().min(0).max(1000000),
    /** throttledSec / playSec, 0..1. */
    share: z.number().min(0).max(1),
    /** Seconds per kind (limiting seconds for thermal / power-limit / power-mode / unknown). */
    bySec: z
      .object({
        thermal: z.number().int().min(0),
        powerLimit: z.number().int().min(0),
        powerMode: z.number().int().min(0),
        unknown: z.number().int().min(0),
        driverManaged: z.number().int().min(0),
        powerSaving: z.number().int().min(0)
      })
      .strict(),
    /** Seconds where nothing could be read (not counted as throttled or fine). */
    unreadSec: z.number().int().min(0).max(1000000),
    /** The most common limiting kind, or null when nothing limited. */
    dominant: z.enum(['thermal', 'power-limit', 'power-mode', 'unknown']).nullable(),
    worst: z
      .object({
        atSec: z.number().int().min(0).max(1000000),
        durSec: z.number().int().min(1).max(1000000),
        kind: z.enum(THROTTLE_KINDS),
        scope: z.enum(['gpu', 'cpu']).nullable(),
        text: z.string().max(300)
      })
      .strict()
      .nullable(),
    /** One character per bucket: t thermal, p power limit, b battery/power mode, u unknown, d driver, s power saving, n fine, - no play. */
    timeline: z.string().max(TIMELINE_BUCKETS * 2).regex(/^[tpbudsn-]*$/),
    gpuVendor: z.enum(['nvidia', 'other']).nullable(),
    evidence: z
      .object({
        gpuTempMax: z.number().min(0).max(200).nullable(),
        clockRatioMin: z.number().min(0).max(2).nullable(),
        powerDrawMaxW: z.number().min(0).max(5000).nullable(),
        powerLimitW: z.number().min(0).max(5000).nullable(),
        cpuFreqPctMin: z.number().min(0).max(1000).nullable(),
        onBatterySec: z.number().int().min(0).max(1000000),
        powerScheme: z.string().max(80).nullable(),
        reasonsSeen: z.array(z.enum(GPU_REASON_IDS)).max(GPU_REASON_IDS.length)
      })
      .strict(),
    missing: z.array(z.enum(THROTTLE_MISSING)).max(THROTTLE_MISSING.length)
  })
  .strict()
export type ThrottleSummary = z.infer<typeof throttleSummarySchema>

const r2 = (v: number): number => Math.round(v * 100) / 100

/** The session summary, or null when there was too little play to say anything. */
export function summarizeThrottle(seconds: readonly ThSecond[]): ThrottleSummary | null {
  if (seconds.length === 0) return null
  const bySec = { thermal: 0, powerLimit: 0, powerMode: 0, unknown: 0, driverManaged: 0, powerSaving: 0 }
  let playSec = 0
  let throttled = 0
  let unread = 0
  let onBattery = 0
  let gpuTempMax: number | null = null
  let ratioMin: number | null = null
  let drawMax: number | null = null
  let limitW: number | null = null
  let freqMin: number | null = null
  let scheme: string | null = null
  let vendor: 'nvidia' | 'other' | null = null
  let maskSeen = false
  let clocksSeen = false
  let cpuSeen = false
  let reasons = 0
  const timelineKinds: (ThrottleKind | null)[] = []

  // The worst stretch: the longest run of consecutive limiting seconds.
  interface Run { start: number; dur: number; top: ThrottleKind; scope: 'gpu' | 'cpu' | null; text: string; worstRatio: number }
  let run: Run | null = null
  let best: Run | null = null
  const closeRun = (): void => {
    if (run && (best === null || run.dur > best.dur || (run.dur === best.dur && RANK[run.top] > RANK[best.top]))) best = run
    run = null
  }

  let t = 0
  for (const s of seconds) {
    const start = t
    t += s.w
    const thr = s.thr
    if (thr) {
      if (thr.gpuVendor) vendor = thr.gpuVendor === 'nvidia' || vendor === null ? thr.gpuVendor : vendor
      if (thr.gpuReasons !== null) maskSeen = true
      if (thr.cpuFreqPct !== null || thr.cpuPerfLimit !== null || thr.cpuPerfPct !== null) cpuSeen = true
      if (thr.powerScheme) scheme = thr.powerScheme
      if (thr.gpuPowerW !== null) drawMax = Math.max(drawMax ?? 0, thr.gpuPowerW)
      if (thr.gpuPowerLimitW !== null) limitW = Math.max(limitW ?? 0, thr.gpuPowerLimitW)
    }
    if (s.core.clock !== null && s.core.clockMax !== null) clocksSeen = true
    if (!s.play) {
      timelineKinds.push(null)
      closeRun()
      continue
    }
    playSec += s.w
    if (thr?.onBattery === true) onBattery += s.w
    if (s.core.gpuTemp !== null) gpuTempMax = Math.max(gpuTempMax ?? 0, s.core.gpuTemp)
    const ratio = clockRatioOf(s.core)
    const v = classifyThrottle(s.core, thr)
    if (v.basis === 'none') {
      unread += s.w
      timelineKinds.push(null)
      closeRun()
      continue
    }
    if (ratio !== null && (v.limiting || v.kind === 'power-limit')) ratioMin = Math.min(ratioMin ?? Infinity, ratio)
    if (thr?.cpuFreqPct != null && s.core.cpuLoad !== null && s.core.cpuLoad >= CPU_HIGH_LOAD) freqMin = Math.min(freqMin ?? Infinity, thr.cpuFreqPct)
    if (v.limiting) {
      reasons |= (thr?.gpuReasons ?? 0) & ALL_REASON_BITS
      throttled += s.w
      if (v.kind === 'thermal') bySec.thermal += s.w
      else if (v.kind === 'power-limit') bySec.powerLimit += s.w
      else if (v.kind === 'power-mode') bySec.powerMode += s.w
      else bySec.unknown += s.w
      const text = evidenceText(v, s.core, thr)
      if (run === null) run = { start, dur: s.w, top: v.kind, scope: v.scope, text, worstRatio: ratio ?? 1 }
      else {
        run.dur += s.w
        const worse = RANK[v.kind] > RANK[run.top] || (v.kind === run.top && (ratio ?? 1) < run.worstRatio)
        if (worse) {
          run.top = v.kind
          run.scope = v.scope
          run.text = text
          run.worstRatio = ratio ?? 1
        }
      }
    } else {
      closeRun()
      if (v.kind === 'driver-managed') bySec.driverManaged += s.w
      else if (v.kind === 'power-saving') bySec.powerSaving += s.w
    }
    timelineKinds.push(v.kind === 'unknown' && !v.limiting ? 'none' : v.kind)
    // a merged sample covers several seconds: repeat it so buckets stay proportional to time
    for (let k = 1; k < s.w; k++) timelineKinds.push(timelineKinds[timelineKinds.length - 1] as ThrottleKind | null)
  }
  closeRun()
  if (playSec < MIN_PLAY_SEC) return null

  // Timeline: TIMELINE_BUCKETS buckets over the whole run, each showing its most severe kind.
  const len = Math.max(1, timelineKinds.length)
  const buckets = Math.min(TIMELINE_BUCKETS, len)
  let timeline = ''
  for (let b = 0; b < buckets; b++) {
    const from = Math.floor((b * len) / buckets)
    const to = Math.max(from + 1, Math.floor(((b + 1) * len) / buckets))
    let top: ThrottleKind | null = null
    for (let i = from; i < to && i < timelineKinds.length; i++) {
      const k = timelineKinds[i]
      if (k === null || k === undefined) continue
      if (top === null || RANK[k] > RANK[top]) top = k
    }
    timeline += top === null ? '-' : KIND_CHAR[top]
  }

  let dominant: ThrottleSummary['dominant'] = null
  let domSec = 0
  for (const [k, sec] of [['thermal', bySec.thermal], ['power-limit', bySec.powerLimit], ['power-mode', bySec.powerMode], ['unknown', bySec.unknown]] as const) {
    if (sec > domSec) {
      domSec = sec
      dominant = k
    }
  }

  const missing: ThrottleMissing[] = []
  if (vendor === 'nvidia' && !maskSeen) missing.push('gpu-reasons')
  if (vendor === 'other') missing.push('gpu-nvidia-only')
  if (!clocksSeen) missing.push('gpu-clocks')
  if (!cpuSeen) missing.push('cpu-counters')

  const worst = best as Run | null
  return {
    v: 1,
    playSec: Math.round(playSec),
    throttledSec: Math.round(throttled),
    share: r2(playSec > 0 ? Math.min(1, throttled / playSec) : 0),
    bySec: {
      thermal: Math.round(bySec.thermal),
      powerLimit: Math.round(bySec.powerLimit),
      powerMode: Math.round(bySec.powerMode),
      unknown: Math.round(bySec.unknown),
      driverManaged: Math.round(bySec.driverManaged),
      powerSaving: Math.round(bySec.powerSaving)
    },
    unreadSec: Math.round(unread),
    dominant,
    worst: worst ? { atSec: Math.round(worst.start), durSec: Math.max(1, Math.round(worst.dur)), kind: worst.top, scope: worst.scope, text: worst.text.slice(0, 300) } : null,
    timeline,
    gpuVendor: vendor,
    evidence: {
      gpuTempMax: gpuTempMax === null ? null : Math.round(gpuTempMax * 10) / 10,
      clockRatioMin: ratioMin === null ? null : r2(ratioMin),
      powerDrawMaxW: drawMax === null ? null : Math.round(drawMax * 10) / 10,
      powerLimitW: limitW === null ? null : Math.round(limitW * 10) / 10,
      cpuFreqPctMin: freqMin === null ? null : Math.round(freqMin),
      onBatterySec: Math.round(onBattery),
      powerScheme: scheme === null ? null : scheme.slice(0, 80),
      reasonsSeen: decodeGpuReasons(reasons).filter((r) => r !== 'gpu_idle')
    },
    missing
  }
}

export const MISSING_TEXT: Readonly<Record<ThrottleMissing, string>> = {
  'gpu-reasons': 'This NVIDIA driver did not report throttle reasons, so heat and power limits are inferred from clocks and temperature only.',
  'gpu-nvidia-only': 'Detailed throttle reasons are NVIDIA-only. For this GPU only what Windows counters give is shown.',
  'gpu-clocks': 'GPU clock speed was not readable (it needs nvidia-smi), so GPU throttling could not be judged from clocks.',
  'cpu-counters': 'The Windows processor frequency counters were not readable, so CPU throttling is not shown.'
}

/** Names of the stored kinds for the page. */
export const SHARE_BAND = { low: 0.05, high: 0.25 } as const

/** Short line for a card: share and the main cause. */
export function summaryLine(s: ThrottleSummary): string {
  if (s.dominant === null) return s.unreadSec >= s.playSec ? 'Throttling could not be read this session.' : 'No throttling was seen during this session.'
  const pct = Math.round(s.share * 100)
  const why: Record<NonNullable<ThrottleSummary['dominant']>, string> = {
    thermal: 'heat',
    'power-limit': 'a power limit',
    'power-mode': 'battery or the Windows power mode',
    unknown: 'a limit the hardware gave no reason for'
  }
  return `Clocks were held back ${pct}% of the session, mostly by ${why[s.dominant]}.`
}

// throttle: end
