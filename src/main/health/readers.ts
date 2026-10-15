/**
 * Hardware health: where the raw text comes from. The real readers run the fixed read-only scripts in
 * parse.ts with a time limit each; the fixture reader (safe mode only, GCC_HEALTH_FIXTURE=<file>) hands
 * the same parsers canned text so every verdict can be shown without touching this PC's event log.
 */
import fs from 'node:fs'
import { z } from 'zod'
import { runPowerShell } from '../exec'
import { EVENTS_SCRIPT, POWER_SCRIPT, STORAGE_SCRIPT } from './parse'
import type { DriveSpace } from './evaluate'
import type { HealthReaders } from './service'

/** Each PowerShell call is stopped after this long (a hung WMI or event-log query must not hang the app). */
export const HEALTH_QUERY_TIMEOUT_MS = 30_000

export function realReaders(): HealthReaders {
  return {
    source: 'windows',
    storage: () => runPowerShell(STORAGE_SCRIPT, HEALTH_QUERY_TIMEOUT_MS),
    events: () => runPowerShell(EVENTS_SCRIPT, HEALTH_QUERY_TIMEOUT_MS),
    power: () => runPowerShell(POWER_SCRIPT, HEALTH_QUERY_TIMEOUT_MS)
  }
}

const fixtureSchema = z
  .object({
    storage: z.string(),
    events: z.string(),
    power: z.string(),
    /** A section made to fail: "storage" | "events" | "power" -> the reason it should raise with. */
    fail: z.object({ storage: z.string().optional(), events: z.string().optional(), power: z.string().optional() }).strict().optional(),
    drives: z.array(z.object({ drive: z.string().regex(/^[A-Za-z]:$/), freeBytes: z.number().min(0), totalBytes: z.number().min(0), holdsGames: z.boolean() })).optional()
  })
  .strict()

/** Raises when the file is missing or wrong: a fixture that does not load is a mistake to see, not to skip. */
export function fixtureReaders(file: string): HealthReaders {
  let raw: unknown
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (err) {
    throw new Error(`GCC_HEALTH_FIXTURE ${file} could not be read: ${(err as Error).message}`, { cause: err })
  }
  const p = fixtureSchema.safeParse(raw)
  if (!p.success) throw new Error(`GCC_HEALTH_FIXTURE ${file} is not a health fixture: ${p.error.issues[0]?.message ?? 'wrong shape'}`)
  const fx = p.data
  const answer = (which: 'storage' | 'events' | 'power'): Promise<string> => {
    const why = fx.fail?.[which]
    return why !== undefined ? Promise.reject(new Error(why)) : Promise.resolve(fx[which])
  }
  const drives: DriveSpace[] | null = fx.drives ? fx.drives : null
  return {
    source: 'fixture',
    storage: () => answer('storage'),
    events: () => answer('events'),
    power: () => answer('power'),
    spaceOverride: () => drives
  }
}
