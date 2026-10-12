/**
 * The helper has no app connection when it starts the bypass at logon, so it
 * reads the stored bypass profiles straight from data.json. Only the
 * bypassProfiles part is read (other versions of the file keep working), and
 * every argument is validated against the winws allow-list before use.
 */
import path from 'node:path'
import { z } from 'zod'
import { DATA_FILE } from '../../shared/app'
import { bypassProfileSchema, type BypassProfile } from '../../shared/schemas'
import { readJsonFile } from '../json-file'

const profilesOnlySchema = z.object({ bypassProfiles: z.array(bypassProfileSchema).max(30) })

export function readStoredProfiles(dataDir: string): BypassProfile[] {
  const file = path.join(dataDir, DATA_FILE)
  const data = readJsonFile(file, profilesOnlySchema)
  if (!data) throw new Error(`${file} does not exist, so there are no stored bypass profiles`)
  return data.bypassProfiles
}
