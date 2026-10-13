/**
 * Test fixture for the network quality tooling (GCC_NETQ_FIXTURE=<json file>).
 * It points the DNS benchmark, the doctor's gateway/internet/HTTPS checks at
 * loopback fakes, so a safe-mode run can be driven without touching real
 * servers. It is refused outside safe mode, like the other fixtures.
 */
import fs from 'node:fs'
import { z } from 'zod'
import { hostSchema } from '../../shared/schemas'

const serverList = z.array(z.string().min(1).max(60)).min(1).max(4)

export const netqFixtureSchema = z
  .object({
    presetServers: z.object({ cloudflare: serverList, google: serverList, quad9: serverList }).strict().optional(),
    systemDns: serverList.optional(),
    /** Stands in for the DHCP-provided servers of the adapters. */
    ispServers: serverList.optional(),
    /** An IPv4 address, or null for "this PC has no default gateway". */
    gateway: z.union([z.ipv4(), z.null()]).optional(),
    internet: z.object({ host: hostSchema, port: z.number().int().min(1).max(65535) }).strict().optional(),
    /** Plain http is accepted here only (the real check is always https). */
    httpsUrl: z.string().url().optional(),
    dnsNames: z.array(hostSchema).min(1).max(10).optional()
  })
  .strict()
export type NetqFixture = z.infer<typeof netqFixtureSchema>

export function loadNetqFixture(env: NodeJS.ProcessEnv, safeMode: boolean): NetqFixture | null {
  const file = env['GCC_NETQ_FIXTURE']
  if (file === undefined || file === '') return null
  if (!safeMode) throw new Error('GCC_NETQ_FIXTURE only works together with GCC_SAFE_MODE=1.')
  let raw: unknown
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (err) {
    throw new Error(`GCC_NETQ_FIXTURE ${file} could not be read: ${(err as Error).message}`, { cause: err })
  }
  return netqFixtureSchema.parse(raw)
}
