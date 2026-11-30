/**
 * The app mixer: the volume of each app that is making sound, and a per-game rule such as
 * "when this game runs: Discord 60%, browser muted". Types, the mixer.json schema and the small
 * pure helpers the page and the main process share. No Electron, no audio, no Node here.
 *
 * mixer.json has its own version. It holds the rules (what the owner asked for) and `held`: the
 * volume and mute an app had BEFORE this app changed it, written down before the change is made so
 * a crash is repaired at the next start.
 */
import { z } from 'zod'
import type { Translate } from './i18n'

// mixer: begin
export const MIXER_FILE = 'mixer.json'
export const MIXER_FILE_VERSION = 1

export const MIXER_MAX_RULES = 100
export const MIXER_MAX_ENTRIES_PER_RULE = 20
export const MIXER_MAX_HELD = 200
export const MIXER_MAX_SESSIONS_SHOWN = 100

/** Programs the mixer never lists as adjustable and never changes (Windows' own audio and system processes). */
export const MIXER_PROTECTED_EXES: readonly string[] = [
  'audiodg.exe',
  'system.exe',
  'svchost.exe',
  'csrss.exe',
  'services.exe',
  'smss.exe',
  'wininit.exe',
  'winlogon.exe',
  'lsass.exe',
  'dwm.exe',
  'audiosrv.exe',
  'systemsounds'
]

/** A program's file name, as Windows reports it: no folder, no wildcard characters. Compared in lower case. */
export const mixerExeSchema = z
  .string()
  .min(1)
  .max(80)
  .regex(/^[^\\/:*?"<>|\r\n\t]+$/, 'a program file name, such as discord.exe, without a folder')
  .transform((s) => s.trim().toLowerCase())
  .refine((s) => s.length > 0, 'a program file name')

export const mixerRuleEntrySchema = z
  .object({
    app: mixerExeSchema,
    /** 0 to 100, or absent to leave the volume alone. */
    volume: z.number().int().min(0).max(100).optional(),
    /** true = mute, false = make sure it is not muted, absent = leave the mute alone. */
    mute: z.boolean().optional()
  })
  .strict()
  .refine((e) => e.volume !== undefined || e.mute !== undefined, 'a rule line must set a volume, a mute, or both')

export const mixerRuleSchema = z
  .object({ entries: z.array(mixerRuleEntrySchema).max(MIXER_MAX_ENTRIES_PER_RULE) })
  .strict()

/** What one app (one audio session) had before the mixer changed it. */
export const mixerHeldSchema = z
  .object({
    /** The session's own instance id: stable while the app keeps that session. */
    id: z.string().min(1).max(600),
    exe: mixerExeSchema,
    name: z.string().max(120),
    /** 0..1, exactly as Windows reported it. */
    volume: z.number().min(0).max(1),
    muted: z.boolean(),
    /** "game:<gameId>" for a game's rule, "manual" for a slider the owner moved. */
    owners: z.array(z.string().min(1).max(100)).min(1).max(12),
    at: z.string().max(40)
  })
  .strict()

export const mixerFileSchema = z
  .object({
    version: z.number().int().min(1),
    rules: z.record(z.string().min(1).max(100), mixerRuleSchema).refine((r) => Object.keys(r).length <= MIXER_MAX_RULES, `at most ${MIXER_MAX_RULES} games can have a rule`),
    held: z.array(mixerHeldSchema).max(MIXER_MAX_HELD),
    /** game id -> name, for the games a held record or a journal line belongs to (so a crash can still name them). */
    games: z.record(z.string().min(1).max(100), z.string().max(120)).default({})
  })
  .strict()

export type MixerRuleEntry = z.infer<typeof mixerRuleEntrySchema>
export type MixerRule = z.infer<typeof mixerRuleSchema>
export type MixerHeld = z.infer<typeof mixerHeldSchema>
export type MixerFile = z.infer<typeof mixerFileSchema>

export function createDefaultMixerFile(): MixerFile {
  return { version: MIXER_FILE_VERSION, rules: {}, held: [], games: {} }
}

/** One audio session as the backend reports it (one app can have several, on several devices). */
export interface MixerSession {
  id: string
  pid: number
  /** Lower-case program file name, "" when Windows would not say. */
  exe: string
  name: string
  /** 0..1 */
  volume: number
  muted: boolean
  /** 0 = quiet (open, nothing playing), 1 = playing. Expired sessions are never listed. */
  state: 0 | 1
  /** A Windows system-sounds session. */
  system: boolean
}

/** One row of the mixer on the page: all sessions of one program together. */
export interface MixerApp {
  exe: string
  name: string
  /** 0 to 100 */
  volume: number
  muted: boolean
  playing: boolean
  sessions: number
  /** The mixer cannot change this one, and says why. */
  protectedReason: string | null
  /** Its volume or mute was changed by this app and has not been put back. */
  changed: boolean
}

export interface MixerSnapshot {
  /** Is app volume control possible on this PC at all. */
  supported: boolean
  /** Plain English reason when it is not, or when the list could not be read. */
  problem: string | null
  apps: MixerApp[]
  rules: Record<string, MixerRule>
  /** Names of the games whose rule is in effect now. */
  activeGames: string[]
  /** How many apps are still changed and can be put back. */
  changedCount: number
  safeMode: boolean
}

export function percentOf(volume: number): number {
  return Math.round(Math.min(1, Math.max(0, volume)) * 100)
}

export function isProtectedExe(exe: string, ownExe: string | null, t: Translate): { protected: boolean; reason: string | null } {
  const e = exe.toLowerCase()
  if (e === '') return { protected: true, reason: t('audio.mixer.protected.unknown') }
  if (MIXER_PROTECTED_EXES.includes(e)) return { protected: true, reason: t('audio.mixer.protected.system') }
  if (ownExe !== null && e === ownExe.toLowerCase()) return { protected: true, reason: t('audio.mixer.protected.self') }
  return { protected: false, reason: null }
}

/** Group sessions into one row per program. System-sounds sessions and protected programs are shown as protected rows. */
export function groupSessions(sessions: readonly MixerSession[], changedIds: ReadonlySet<string>, ownExe: string | null, t: Translate): MixerApp[] {
  const byKey = new Map<string, MixerSession[]>()
  for (const s of sessions) {
    const key = s.system ? 'systemsounds' : s.exe
    const list = byKey.get(key)
    if (list) list.push(s)
    else byKey.set(key, [s])
  }
  const apps: MixerApp[] = []
  for (const [key, list] of byKey) {
    const first = list[0] as MixerSession
    const p = isProtectedExe(key, ownExe, t)
    apps.push({
      exe: key,
      name: key === 'systemsounds' ? t('audio.mixer.systemSounds') : first.name !== '' ? first.name : key === '' ? t('audio.mixer.unknownProgram') : key,
      volume: percentOf(Math.max(...list.map((s) => s.volume))),
      muted: list.every((s) => s.muted),
      playing: list.some((s) => s.state === 1),
      sessions: list.length,
      protectedReason: p.reason,
      changed: list.some((s) => changedIds.has(s.id))
    })
  }
  apps.sort((a, b) => Number(b.playing) - Number(a.playing) || a.name.localeCompare(b.name))
  return apps.slice(0, MIXER_MAX_SESSIONS_SHOWN)
}

/** "Discord 60%, Chrome muted": one plain line for the history. Stays English: it is the change journal's before/after text, which the Change history compares as exact text. */
export function describeEntries(entries: readonly { name: string; volume?: number | undefined; mute?: boolean | undefined }[]): string {
  if (entries.length === 0) return 'no app'
  return entries
    .map((e) => {
      const parts: string[] = []
      if (e.volume !== undefined) parts.push(`${e.volume}%`)
      if (e.mute === true) parts.push('muted')
      if (e.mute === false) parts.push('not muted')
      return `${e.name} ${parts.join(', ')}`
    })
    .join('; ')
}
// mixer: end

// mixer: begin
export interface MixerRestoreOutcome {
  restored: number
  gone: number
  problems: string[]
  snapshot: MixerSnapshot
}
// mixer: end
