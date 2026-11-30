/**
 * Choosing the two output devices (virtual cable + headphones) from the device list Chromium
 * gives. Pure: tested with fake device lists, used by the player and by the page to show what
 * will be used.
 */
import type { OutputSettings, SoundsSettings } from './sounds'
import type { Translate } from './i18n'

export interface OutputDevice {
  /** Chromium's id; usable as a sink id. 'default' and 'communications' are Windows' own picks. */
  deviceId: string
  label: string
}

export type OutputRole = 'cable' | 'headphones'

export interface OutputPreference {
  deviceId: string | null
  deviceLabel: string | null
}

export type Resolution =
  | { ok: true; sinkId: string; label: string; how: 'saved-id' | 'saved-label' | 'auto-cable' | 'system-default' }
  | { ok: false; problem: string }

export interface PlannedTarget {
  role: OutputRole
  sinkId: string
  label: string
  gain: number
}

export interface OutputPlan {
  targets: PlannedTarget[]
  problems: string[]
}

const PSEUDO_IDS = new Set(['default', 'communications'])

/** The virtual cable's playback side: a label with "CABLE Input" or "VB-Audio Virtual Cable" (never its "Output"). */
export function isCableLabel(label: string): boolean {
  const l = label.toLowerCase()
  if (/\boutput\b/.test(l)) return false
  return l.includes('cable input') || l.includes('vb-audio virtual cable')
}

export function findCableDevice(devices: readonly OutputDevice[]): OutputDevice | null {
  const real = devices.filter((d) => !PSEUDO_IDS.has(d.deviceId))
  return real.find((d) => d.label.toLowerCase().includes('cable input')) ?? real.find((d) => isCableLabel(d.label)) ?? null
}

function savedMatch(pref: OutputPreference, devices: readonly OutputDevice[]): { device: OutputDevice; how: 'saved-id' | 'saved-label' } | null {
  if (pref.deviceId !== null) {
    const byId = devices.find((d) => d.deviceId === pref.deviceId)
    if (byId) return { device: byId, how: 'saved-id' }
  }
  if (pref.deviceLabel !== null) {
    const byLabel = devices.find((d) => d.label === pref.deviceLabel && !PSEUDO_IDS.has(d.deviceId))
    if (byLabel) return { device: byLabel, how: 'saved-label' }
  }
  return null
}

export function resolveOutput(role: OutputRole, pref: OutputPreference, devices: readonly OutputDevice[], t: Translate): Resolution {
  const saved = pref.deviceId !== null || pref.deviceLabel !== null
  if (saved) {
    const m = savedMatch(pref, devices)
    if (!m) {
      return {
        ok: false,
        problem: t(role === 'cable' ? 'sounds.dev.cableNotConnected' : 'sounds.dev.phonesNotConnected', { device: pref.deviceLabel ?? pref.deviceId ?? '' })
      }
    }
    if (role === 'headphones' && isCableLabel(m.device.label)) {
      return { ok: false, problem: t('sounds.dev.phonesIsCable') }
    }
    return { ok: true, sinkId: m.device.deviceId, label: m.device.label, how: m.how }
  }
  if (role === 'cable') {
    const cable = findCableDevice(devices)
    if (!cable) {
      return {
        ok: false,
        problem: t('sounds.dev.noCable')
      }
    }
    return { ok: true, sinkId: cable.deviceId, label: cable.label, how: 'auto-cable' }
  }
  const def = devices.find((d) => d.deviceId === 'default')
  if (def && isCableLabel(def.label)) {
    return {
      ok: false,
      problem: t('sounds.dev.defaultIsCable')
    }
  }
  return { ok: true, sinkId: '', label: def?.label ?? t('sounds.dev.systemDefault'), how: 'system-default' }
}

function sameSink(a: string, b: string): boolean {
  const n = (s: string): string => (s === '' ? 'default' : s)
  return n(a) === n(b)
}

/**
 * Which outputs a sound plays on, at which gain (master x output x sound). Problems are things
 * the owner should see; targets can still be non-empty (one output down, the other plays).
 */
export function planOutputs(settings: SoundsSettings, devices: readonly OutputDevice[], soundVolume: number, t: Translate): OutputPlan {
  const targets: PlannedTarget[] = []
  const problems: string[] = []
  if (!settings.cable.enabled && !settings.headphones.enabled) {
    return { targets, problems: [t('sounds.dev.bothOff')] }
  }
  const outputs: [OutputRole, OutputSettings][] = [
    ['cable', settings.cable],
    ['headphones', settings.headphones]
  ]
  for (const [role, out] of outputs) {
    if (!out.enabled) continue
    const r = resolveOutput(role, { deviceId: out.deviceId, deviceLabel: out.deviceLabel }, devices, t)
    if (!r.ok) {
      problems.push(r.problem)
      continue
    }
    const dup = targets.find((t) => sameSink(t.sinkId, r.sinkId))
    if (dup) {
      problems.push(t('sounds.dev.sameDevice', { device: r.label }))
      continue
    }
    targets.push({ role, sinkId: r.sinkId, label: r.label, gain: settings.masterVolume * out.volume * soundVolume })
  }
  return { targets, problems }
}
