/**
 * Game preset schema: one JSON file per game in resources/game-presets/.
 *
 * This file is deliberately self-contained (it imports only zod and has no
 * relative imports) so that scripts/build-presets-index.mjs can load the very
 * same schema with Node, and so the renderer can use it with `import type`.
 *
 * Presets are SUGGESTIONS from public sources. Nothing in here is applied by
 * itself: the owner ticks what they want and clicks "Create profile".
 */
import { z } from 'zod'

const presetId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'id: lowercase letters, digits and dashes')

/** A bare Windows executable file name such as "RobloxPlayerBeta.exe". */
const exeName = z
  .string()
  .max(128)
  .regex(/^[^\\/:*?"<>|\r\n]+\.exe$/i, 'must be an .exe file name without a folder')

/** Host name or bare IPv4 address. Empty strings are NOT valid (the shipped data had a few; they are dropped). */
const host = z
  .string()
  .regex(/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i, 'must be a host name or IPv4 address')

/** Only Windows Settings pages: ms-settings:<page>. Anything else is refused. */
export const MS_SETTINGS_URI_RE = /^ms-settings:[a-z0-9-]+$/
const settingsUri = z.string().regex(MS_SETTINGS_URI_RE, 'must look like ms-settings:gaming-gamemode')

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'a date such as 2026-10-12')
const text = z.string().max(3000)
const shortText = z.string().min(1).max(300)
const sourceIndex = z.number().int().min(0).nullable()

export const PRESET_GENRES = ['fps', 'battle-royale', 'moba', 'mmo', 'sandbox', 'racing', 'sports', 'sim', 'strategy', 'rpg', 'social', 'other'] as const
export const PRESET_PLATFORMS = ['steam', 'epic', 'riot-client', 'battle-net', 'ea', 'ubisoft', 'microsoft-store', 'roblox', 'standalone'] as const

export const presetExeSchema = z.object({
  name: exeName,
  /** Free text from the research ("game", "launcher", "anti-cheat service (BattlEye)" ...). */
  role: z.string().min(1).max(100),
  verified: z.boolean(),
  /** Index into `sources` the program name comes from (absent or null: no source is named). */
  source: sourceIndex.optional()
})

export const gamePresetSchema = z
  .object({
    id: presetId,
    name: z.string().min(1).max(80),
    genre: z.enum(PRESET_GENRES),
    platforms: z.array(z.enum(PRESET_PLATFORMS)).max(10),
    steamAppId: z.number().int().positive().nullable(),
    exes: z.array(presetExeSchema).max(12),
    launcherExes: z.array(z.object({ name: exeName, verified: z.boolean(), source: sourceIndex.optional() })).max(12),
    antiCheat: z
      .object({
        /** null = the sources name no anti-cheat. */
        name: shortText.nullable(),
        /** null = the sources do not say. */
        kernel: z.boolean().nullable(),
        notes: text,
        gccConcerns: z.array(z.enum(['gamma', 'overlay', 'priority', 'suspend'])).max(4)
      })
      .nullable(),
    network: z.object({
      pingTargets: z
        .array(z.object({ label: z.string().min(1).max(80), host, why: text, verified: z.boolean() }))
        .max(12),
      ports: text.nullable(),
      tips: z.array(text).max(20),
      turkey: z.object({
        status: z.enum(['ok', 'throttled', 'blocked', 'unknown']),
        evidence: text.nullable(),
        bypassHint: text.nullable()
      })
    }),
    bypass: z.object({
      recommended: z.boolean(),
      /** Built-in bypass profile id this preset points at (the app checks it exists). */
      profile: z.enum(['roblox', 'discord']).nullable(),
      reason: text.nullable()
    }),
    boost: z.object({
      closeSuggestions: z.array(z.object({ exe: exeName, why: text })).max(40),
      suspendSuggestions: z.array(z.object({ exe: exeName, why: text })).max(40),
      raisePriority: z.boolean(),
      powerPlan: z.enum(['keep', 'high', 'ultimate']),
      notes: text.nullable()
    }),
    gamma: z.object({
      recommended: z.enum(['off', 'light', 'strong']),
      why: text.nullable(),
      concern: text.nullable()
    }),
    overlay: z.object({ ok: z.boolean(), notes: text.nullable() }),
    windowsSettings: z
      .array(
        z.object({
          title: shortText,
          advice: text,
          settingsUri: settingsUri.nullable(),
          impact: z.enum(['low', 'medium', 'high']),
          risk: z.enum(['none', 'low', 'medium']),
          source: sourceIndex
        })
      )
      .max(30),
    inGameTips: z
      .array(
        z.object({
          title: shortText,
          detail: text,
          impact: z.enum(['low', 'medium', 'high']),
          risk: z.enum(['none', 'low', 'medium']),
          /** How the research relates this tip to the Control Center's features (the data only uses "guidance"). Kept, not interpreted. */
          gcc: z.string().max(60).optional(),
          source: sourceIndex
        })
      )
      .max(40),
    knownIssues: z.array(z.object({ issue: text, workaround: text.nullable(), source: sourceIndex })).max(30),
    whatPlayersNeed: z.array(text).max(12),
    sources: z
      .array(
        z.object({
          url: z
            .string()
            .max(600)
            .refine((u) => u.startsWith('https://') && URL.canParse(u), 'must be an https:// URL'),
          title: shortText,
          retrieved: day
        })
      )
      .max(30),
    confidence: z.enum(['high', 'medium', 'low']),
    lastVerified: day,
    /** Free-form research note some files carry (what could not be confirmed). */
    notes: z.string().max(4000).optional()
  })
  .superRefine((p, ctx) => {
    const n = p.sources.length
    const check = (idx: number | null, path: (string | number)[]): void => {
      if (idx !== null && idx >= n) ctx.addIssue({ code: 'custom', path, message: `source index ${idx} is out of range (${n} sources)` })
    }
    p.windowsSettings.forEach((w, i) => check(w.source, ['windowsSettings', i, 'source']))
    p.inGameTips.forEach((t, i) => check(t.source, ['inGameTips', i, 'source']))
    p.knownIssues.forEach((k, i) => check(k.source, ['knownIssues', i, 'source']))
    p.exes.forEach((e, i) => check(e.source ?? null, ['exes', i, 'source']))
    p.launcherExes.forEach((e, i) => check(e.source ?? null, ['launcherExes', i, 'source']))
    if (p.bypass.recommended && p.bypass.profile === null) {
      ctx.addIssue({ code: 'custom', path: ['bypass'], message: 'bypass is recommended but no profile is named' })
    }
  })

export type GamePreset = z.infer<typeof gamePresetSchema>

/** One line per preset in resources/game-presets/index.json. */
export const presetIndexEntrySchema = z.object({
  id: presetId,
  file: z.string().regex(/^[a-z0-9][a-z0-9-]*\.json$/),
  name: z.string(),
  genre: z.enum(PRESET_GENRES),
  confidence: z.enum(['high', 'medium', 'low']),
  generic: z.boolean(),
  /** How many game program names are verified from a source. */
  exesVerified: z.number().int().min(0),
  exesTotal: z.number().int().min(0)
})

export const presetIndexSchema = z.object({
  version: z.literal(1),
  count: z.number().int().min(0),
  presets: z.array(presetIndexEntrySchema)
})
export type PresetIndex = z.infer<typeof presetIndexSchema>
