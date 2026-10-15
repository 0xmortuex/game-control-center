/**
 * Test fixture for the network quality tooling (GCC_NETQ_FIXTURE=<json file>).
 * It points the DNS benchmark, the doctor's gateway/internet/HTTPS checks at
 * loopback fakes, so a safe-mode run can be driven without touching real
 * servers. It is refused outside safe mode, like the other fixtures.
 */
import fs from 'node:fs'
import { z } from 'zod'
import { hostSchema } from '../../shared/schemas'
// isp: begin
import { RouteCancelledError, type RouteRunner } from './route'
// isp: end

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
    dnsNames: z.array(hostSchema).min(1).max(10).optional(),
    // wifi: begin
    /** Canned `netsh wlan` output for the Wi-Fi shield. `interfaces` is a list of readings, used one per read in a loop. */
    wifi: z
      .object({
        interfaces: z.array(z.array(z.string().max(300)).min(1).max(60)).min(1).max(120),
        networks: z.array(z.string().max(300)).max(400).optional(),
        powerSaving: z.object({ ac: z.number().int().min(0).max(3), dc: z.number().int().min(0).max(3) }).strict().optional()
      })
      .strict()
      .optional(),
    // wifi: end
    // isp: begin
    /** Canned tracert / pathping output (one string per line) so no real route check runs in a test. */
    route: z
      .object({
        tracert: z.array(z.string().max(300)).min(1).max(80),
        pathping: z.array(z.string().max(300)).min(1).max(200).optional(),
        /** How long the fake pathping takes, so the Cancel button can be tried. */
        pathpingDelayMs: z.number().int().min(0).max(600000).optional()
      })
      .strict()
      .optional()
    // isp: end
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

// isp: begin
/** Stands in for tracert.exe / pathping.exe: prints the fixture's lines (after the delay) and honours Cancel. */
export function fixtureRouteRunner(route: NonNullable<NetqFixture['route']>): RouteRunner {
  return (tool, _host, signal) =>
    new Promise<string>((resolve, reject) => {
      const lines = tool === 'tracert' ? route.tracert : route.pathping
      if (!lines) {
        reject(new Error(`The route fixture has no ${tool} output.`))
        return
      }
      const delay = tool === 'pathping' ? (route.pathpingDelayMs ?? 0) : 0
      const done = (): void => resolve(`${lines.join('\r\n')}\r\n`)
      if (signal.aborted) return reject(new RouteCancelledError('The route check was cancelled.'))
      const timer = setTimeout(done, delay)
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer)
          reject(new RouteCancelledError('The route check was cancelled.'))
        },
        { once: true }
      )
    })
}
// isp: end
