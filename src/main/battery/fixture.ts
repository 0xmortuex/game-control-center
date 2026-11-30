/**
 * GCC_BATTERY_FIXTURE=<json file> (safe mode only): made-up devices for screenshots and probes, so the page can be
 * shown without asking a real device. The file is `{ "readings": [...] }` and is read again at every round, so a
 * probe can change a level while the app runs.
 */
// battery: begin
import fs from 'node:fs'
import { z } from 'zod'
import { BATTERY_KINDS, type BatteryReading } from '../../shared/battery'
import type { RoundResult } from './drivers'

const readingSchema = z.object({
  id: z.string().min(1).max(80),
  name: z.string().min(1).max(80),
  kind: z.enum(BATTERY_KINDS),
  link: z.string().max(60),
  state: z.enum(['on', 'off', 'silent']),
  percent: z.number().int().min(0).max(100).nullable(),
  charging: z.boolean()
})

const fixtureSchema = z.object({ readings: z.array(readingSchema).max(8) })

/** A reader over the fixture file. A file that is missing or not valid raises (the page then says so). */
export function fixtureBatteryReader(file: string): () => Promise<RoundResult> {
  return () => {
    const parsed = fixtureSchema.safeParse(JSON.parse(fs.readFileSync(file, 'utf8')))
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      return Promise.reject(new Error(`The battery fixture ${file} is not valid: ${issue ? `${issue.path.join('.')}: ${issue.message}` : 'schema mismatch'}`))
    }
    const readings: BatteryReading[] = parsed.data.readings
    return Promise.resolve({ readings, problems: [] })
  }
}
// battery: end
