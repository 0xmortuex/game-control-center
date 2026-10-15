/**
 * The Audio page: one place for the microphone and the soundboard. Pure helpers the page and the
 * main process share (tab names, the old page ids that still land on the right tab, per-sound
 * routing, volume normalising). No Electron, no audio here.
 */
import type { SoundRoute, SoundsSettings } from './sounds'

// ---- tabs and page ids ------------------------------------------------------------------

export const AUDIO_TABS = ['microphone', 'soundboard', 'mixer', 'routing', 'hotkeys'] as const
export type AudioTab = (typeof AUDIO_TABS)[number]

export const AUDIO_TAB_LABELS: Record<AudioTab, string> = {
  microphone: 'Microphone',
  soundboard: 'Soundboard',
  mixer: 'App volumes',
  routing: 'Routing and devices',
  hotkeys: 'Hotkeys'
}

export const AUDIO_PAGE = 'audio' as const

/**
 * The page ids that existed before the Audio page ("microphone", "sounds") and the new one.
 * Old deep links, tray entries and quick actions keep working: each lands on the right tab.
 * `audio:hotkeys` style ids name a tab directly. Returns null for any other page id.
 */
export function resolveAudioPage(page: string): { page: typeof AUDIO_PAGE; tab: AudioTab | null } | null {
  if (page === AUDIO_PAGE) return { page: AUDIO_PAGE, tab: null }
  if (page === 'microphone') return { page: AUDIO_PAGE, tab: 'microphone' }
  if (page === 'sounds') return { page: AUDIO_PAGE, tab: 'soundboard' }
  const m = /^audio[:/](.+)$/.exec(page)
  const tab = m?.[1]
  if (tab !== undefined && (AUDIO_TABS as readonly string[]).includes(tab)) return { page: AUDIO_PAGE, tab: tab as AudioTab }
  return null
}

// ---- per-sound routing ------------------------------------------------------------------

export const SOUND_ROUTE_LABELS: Record<SoundRoute, string> = {
  both: 'Headphones and microphone cable',
  headphones: 'Headphones only (you hear it, the call does not)',
  mic: 'Microphone cable only (the call hears it, you do not)'
}

/**
 * The settings one sound plays with: the route narrows the outputs the settings have on. It never
 * turns an output on that the settings have off, so "mic only" with the cable off plays nowhere
 * (and the player says so) instead of quietly using the headphones.
 */
export function routeSettings(settings: SoundsSettings, route: SoundRoute): SoundsSettings {
  if (route === 'both') return settings
  if (route === 'headphones') return { ...settings, cable: { ...settings.cable, enabled: false } }
  return { ...settings, headphones: { ...settings.headphones, enabled: false } }
}

// ---- one cable, two writers -------------------------------------------------------------

export interface CablePathCheck {
  ok: boolean
  /** same = both name the cable; different = they name different devices; note = one side is not set, so there is nothing to compare. */
  kind: 'same' | 'different' | 'note'
  /** One plain sentence for the Routing tab. */
  message: string
}

const WASAPI_PREFIX = /^\s*\[[^\]]*\]\s*/

/**
 * Your voice (the microphone engine) and your sounds (the soundboard player) are two separate
 * writers into the same virtual cable; Windows mixes them there. They must name the same cable, or
 * the call hears only one of them. Compares the device the engine sends to with the one the
 * soundboard resolved. Names differ in style between the two ("[Windows WASAPI] CABLE Input (...)"
 * vs "CABLE Input (...)"), so the prefix and the case are ignored.
 */
export function compareCablePaths(micOutputName: string | null, soundsCableLabel: string | null): CablePathCheck {
  if (micOutputName === null || micOutputName === '') {
    return { ok: true, kind: 'note', message: 'Your voice is sent to the engine’s default output. Choose the virtual cable under Send your voice to so the call hears you.' }
  }
  if (soundsCableLabel === null) {
    return { ok: true, kind: 'note', message: 'The soundboard has no cable output right now, so sounds are not sent to the call.' }
  }
  const norm = (s: string): string => s.replace(WASAPI_PREFIX, '').trim().toLowerCase().replace(/\s+/g, ' ')
  const a = norm(micOutputName)
  const b = norm(soundsCableLabel)
  if (a === b) return { ok: true, kind: 'same', message: `Your voice and your sounds both go to ${b === '' ? 'the same device' : soundsCableLabel.replace(WASAPI_PREFIX, '').trim()}, so the call hears them mixed.` }
  const cable = (s: string): boolean => s.includes('cable input') || s.includes('vb-audio virtual cable')
  if (cable(a) && cable(b)) return { ok: true, kind: 'same', message: 'Your voice and your sounds go to virtual cable devices, so the call hears them mixed.' }
  return {
    ok: false,
    kind: 'different',
    message: `Your voice goes to "${micOutputName.replace(WASAPI_PREFIX, '').trim()}" but your sounds go to "${soundsCableLabel.replace(WASAPI_PREFIX, '').trim()}". The call can only listen to one microphone, so it will not hear both. Pick the same cable for both.`
  }
}

// ---- normalising ------------------------------------------------------------------------

/** Where the loudest moment of a normalised sound lands, as a fraction of full scale (-3 dBFS). */
export const NORMALISE_TARGET_PEAK = 0.708

export interface NormaliseResult {
  /** The volume to store, 0..2, two decimals. */
  volume: number
  /** The file's loudest sample, 0..1. */
  peak: number
  /** True when the wanted volume was above the 200% limit and was cut to it. */
  limited: boolean
}

/**
 * A volume that puts the sound's loudest moment at the target peak, from the peaks the player
 * already measured (one number per slice of the file, 0..1). Throws when the file is silent: there
 * is nothing to scale and a made-up number would be a lie.
 */
export function normaliseVolume(peaks: readonly number[], target = NORMALISE_TARGET_PEAK): NormaliseResult {
  if (peaks.length === 0) throw new Error('There are no measurements for this sound yet.')
  let peak = 0
  for (const p of peaks) if (Number.isFinite(p) && Math.abs(p) > peak) peak = Math.abs(p)
  if (peak < 0.0005) throw new Error('This sound is silent, so there is no volume that would make it louder.')
  const wanted = target / peak
  const limited = wanted > 2
  return { volume: Math.round(Math.min(2, Math.max(0, wanted)) * 100) / 100, peak: Math.min(1, peak), limited }
}
