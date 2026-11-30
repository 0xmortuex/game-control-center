/**
 * Voice commands: a SMALL closed set of existing safe actions, spoken instead of clicked.
 *
 * Everything here is pure (no microphone, no Windows). The main process feeds it what the local
 * Windows speech recogniser heard; this module decides whether that is a command, which one, and
 * whether it is sure enough. The recogniser itself only ever listens for the phrases built here
 * (a closed grammar), so it cannot "hear" anything outside this list.
 *
 * Off by default. Nothing is recorded: the recogniser returns text and a confidence, nothing else.
 */
import { z } from 'zod'
import type { Translate } from './i18n'
import { acceleratorSchema } from './schemas'

export const VOICE_FILE = 'voice.json'
export const VOICE_FILE_VERSION = 1

/** How the app is told to listen. */
export const VOICE_MODES = ['push', 'wake'] as const
export type VoiceMode = (typeof VOICE_MODES)[number]

/** Wake phrases are part of the closed grammar: the user picks one, nothing else is recognised as a wake word. */
export const WAKE_PHRASES = ['hey control', 'hey gcc', 'game control'] as const
export type WakePhrase = (typeof WAKE_PHRASES)[number]

export const MIN_THRESHOLD = 0.5
export const MAX_THRESHOLD = 0.95
export const DEFAULT_THRESHOLD = 0.8
/** One push-to-listen press listens this long, then the microphone is closed again. */
export const PUSH_LISTEN_SECONDS = 8
/** The "heard" log is kept in memory only; this many lines. */
export const VOICE_LOG_MAX = 30
/** A grammar with more sound names than this gets slower and less accurate; the first ones win. */
export const MAX_SOUND_PHRASES = 40

export const voiceFileSchema = z
  .object({
    version: z.literal(VOICE_FILE_VERSION),
    enabled: z.boolean(),
    mode: z.enum(VOICE_MODES),
    /** Push-to-listen key (one press listens for PUSH_LISTEN_SECONDS). null = none chosen yet. */
    pushKey: acceleratorSchema.nullable(),
    wakePhrase: z.enum(WAKE_PHRASES),
    /** Below this recogniser confidence a phrase is refused with "didn't catch that". */
    threshold: z.number().min(MIN_THRESHOLD).max(MAX_THRESHOLD)
  })
  .strict()
export type VoiceFile = z.infer<typeof voiceFileSchema>

export function createDefaultVoiceFile(): VoiceFile {
  return { version: VOICE_FILE_VERSION, enabled: false, mode: 'push', pushKey: null, wakePhrase: 'hey control', threshold: DEFAULT_THRESHOLD }
}

/** What the page may change. */
export const voicePatchSchema = z
  .object({
    enabled: z.boolean(),
    mode: z.enum(VOICE_MODES),
    wakePhrase: z.enum(WAKE_PHRASES),
    threshold: z.number().min(MIN_THRESHOLD).max(MAX_THRESHOLD)
  })
  .partial()
  .strict()
export type VoicePatch = z.infer<typeof voicePatchSchema>

// ---- the command set -------------------------------------------------------------------------

export type VoiceAction =
  | { kind: 'mic-off' }
  | { kind: 'mic-on' }
  | { kind: 'sound-play'; soundId: string; soundName: string }
  | { kind: 'sound-stop' }
  | { kind: 'boost-on' }
  | { kind: 'boost-off' }
  | { kind: 'ping' }

/** A sound the grammar may name. */
export interface VoiceSound {
  id: string
  name: string
}

/** The spoken form of a sound name: lower case words only. Returns '' when nothing speakable is left. */
export function spokenName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const FIXED: { phrase: string; action: VoiceAction }[] = [
  { phrase: 'mute mic', action: { kind: 'mic-off' } },
  { phrase: 'unmute mic', action: { kind: 'mic-on' } },
  { phrase: 'stop sound', action: { kind: 'sound-stop' } },
  { phrase: 'boost on', action: { kind: 'boost-on' } },
  { phrase: 'boost off', action: { kind: 'boost-off' } },
  { phrase: 'what is my ping', action: { kind: 'ping' } }
]

/** Spoken sound names that map to exactly one sound (an ambiguous or unspeakable name is left out). */
export function soundPhrases(sounds: readonly VoiceSound[]): Map<string, VoiceSound> {
  const byPhrase = new Map<string, VoiceSound | null>()
  for (const s of sounds) {
    const spoken = spokenName(s.name)
    if (spoken === '') continue
    byPhrase.set(spoken, byPhrase.has(spoken) ? null : s)
  }
  const out = new Map<string, VoiceSound>()
  for (const [phrase, s] of byPhrase) {
    if (s !== null && out.size < MAX_SOUND_PHRASES) out.set(`play sound ${phrase}`, s)
  }
  return out
}

/** The phrase a command is spoken as, with the wake phrase in front when waking by voice. */
function withWake(phrase: string, file: Pick<VoiceFile, 'mode' | 'wakePhrase'>): string {
  return file.mode === 'wake' ? `${file.wakePhrase} ${phrase}` : phrase
}

/** Every phrase the recogniser is allowed to listen for. This is the whole closed grammar. */
export function buildGrammar(file: Pick<VoiceFile, 'mode' | 'wakePhrase'>, sounds: readonly VoiceSound[]): string[] {
  const phrases = [...FIXED.map((f) => f.phrase), ...soundPhrases(sounds).keys()]
  return phrases.map((p) => withWake(p, file))
}

/** The commands as the page lists them (what you can say). */
export function describeCommands(file: Pick<VoiceFile, 'mode' | 'wakePhrase'>, sounds: readonly VoiceSound[]): string[] {
  return buildGrammar(file, sounds)
}

/** Map one heard phrase to its action, or null when it is not in the grammar. */
export function phraseToAction(heard: string, file: Pick<VoiceFile, 'mode' | 'wakePhrase'>, sounds: readonly VoiceSound[]): VoiceAction | null {
  const text = spokenName(heard)
  const want = (p: string): boolean => withWake(p, file) === text
  for (const f of FIXED) if (want(f.phrase)) return f.action
  for (const [phrase, s] of soundPhrases(sounds)) {
    if (want(phrase)) return { kind: 'sound-play', soundId: s.id, soundName: s.name }
  }
  return null
}

// ---- deciding what to do with a recognition -----------------------------------------------------

export interface Heard {
  text: string
  /** 0..1 from the recogniser. */
  confidence: number
}

export type VoiceDecision =
  | { kind: 'run'; action: VoiceAction }
  | { kind: 'low-confidence'; message: string }
  | { kind: 'unknown'; message: string }
  | { kind: 'refused'; message: string }

export interface DecideInput {
  heard: Heard
  file: VoiceFile
  sounds: readonly VoiceSound[]
  /** Is the microphone supposed to be open right now (push window or wake listening)? A late result is refused. */
  listening: boolean
  /** Safe mode: commands are not carried out. */
  safeMode: boolean
}

export function decide(i: DecideInput, t: Translate): VoiceDecision {
  if (!i.file.enabled) return { kind: 'refused', message: t('assist.voice.dec.off') }
  if (!i.listening) return { kind: 'refused', message: t('assist.voice.dec.notListening') }
  if (i.safeMode) return { kind: 'refused', message: t('assist.voice.dec.safeMode') }
  if (!Number.isFinite(i.heard.confidence)) return { kind: 'low-confidence', message: t('assist.voice.dec.didntCatch') }
  if (i.heard.confidence < i.file.threshold) {
    return { kind: 'low-confidence', message: t('assist.voice.dec.lowConfidence', { sure: Math.round(i.heard.confidence * 100), needed: Math.round(i.file.threshold * 100) }) }
  }
  const action = phraseToAction(i.heard.text, i.file, i.sounds)
  if (!action) return { kind: 'unknown', message: t('assist.voice.dec.unknown', { phrase: spokenName(i.heard.text) }) }
  return { kind: 'run', action }
}

/** A short label for the log. */
export function actionLabel(a: VoiceAction, t: Translate): string {
  switch (a.kind) {
    case 'mic-off':
      return t('assist.voice.action.micOff')
    case 'mic-on':
      return t('assist.voice.action.micOn')
    case 'sound-play':
      return t('assist.voice.action.soundPlay', { name: a.soundName })
    case 'sound-stop':
      return t('assist.voice.action.soundStop')
    case 'boost-on':
      return t('assist.voice.action.boostOn')
    case 'boost-off':
      return t('assist.voice.action.boostOff')
    case 'ping':
      return t('assist.voice.action.ping')
  }
}


// ---- state sent to the page ---------------------------------------------------------------------

export interface VoiceLogEntry {
  at: string
  /** What the recogniser heard, verbatim lower-case text ('' when nothing was understood). */
  heard: string
  confidence: number | null
  outcome: 'done' | 'failed' | 'low-confidence' | 'unknown' | 'refused'
  /** Plain-English result, e.g. the ping answer or the reason it failed. */
  message: string
}

export interface VoiceState {
  file: VoiceFile
  /** Why the recogniser cannot be used on this PC (no Windows speech recogniser / language pack), or null. */
  unavailable: string | null
  /** True exactly while the microphone is open for the recogniser. */
  listening: boolean
  /** Why the push key is not active, or null. */
  keyProblem: string | null
  /** The phrases the recogniser listens for right now. */
  commands: string[]
  log: VoiceLogEntry[]
  safeMode: boolean
  /** Only true when the test recogniser (GCC_VOICE_FAKE) replaces the real one. */
  simulated: boolean
  loadError: string | null
}
