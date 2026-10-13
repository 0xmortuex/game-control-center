/**
 * DNS benchmark: how long each DNS server takes to answer, measured from this
 * PC right now. It asks the servers directly with a private resolver
 * (dns.Resolver + setServers), so it changes nothing on the system.
 *
 * Servers answer popular names from their own cache, so these are the
 * times you see for everyday sites, not the cost of a first-ever lookup.
 * Run on another network or at another hour, the ranking can differ.
 */
import dns from 'node:dns'
import type { DnsBenchResult, DnsBenchRow } from '../../shared/netq'
import type { DnsPresetId } from '../../shared/types'
import { percentile } from './stats'

export const BENCH_NAMES = [
  'www.google.com',
  'www.cloudflare.com',
  'www.wikipedia.org',
  'www.microsoft.com',
  'store.steampowered.com',
  'discord.com',
  'www.roblox.com',
  'www.amazon.com',
  'www.youtube.com',
  'github.com'
] as const

export const BENCH_DEFAULT_RUNS = 3
export const BENCH_MAX_RUNS = 10
/** A server that fails this many lookups in a row is given up on, so a dead server cannot stall the run. */
export const BENCH_GIVE_UP_AFTER = 5
export const BENCH_QUERY_TIMEOUT_MS = 2000
/** A row with at least this share of failed lookups is ranked below every healthy row. */
export const BENCH_UNRELIABLE_SHARE = 0.2

export const BENCH_CAVEAT =
  'These times were measured from this PC, just now, over this connection. Another network, another time of day or a busy line can change the ranking.'

export interface BenchResolver {
  resolve4(name: string): Promise<unknown>
}

export interface BenchPresetInput {
  id: string
  label: string
  servers: string[]
  presetId: DnsPresetId | null
  /** Shown instead of measuring (for example: no adapter is on automatic DNS). */
  note?: string
}

export interface BenchDeps {
  createResolver: (servers: string[]) => BenchResolver
  now: () => number
}

export function realBenchDeps(): BenchDeps {
  return {
    createResolver: (servers) => {
      const r = new dns.promises.Resolver({ timeout: BENCH_QUERY_TIMEOUT_MS, tries: 1 })
      r.setServers(servers) // private to this resolver; the system's DNS is untouched
      return r
    },
    now: () => performance.now()
  }
}

function emptyRow(p: BenchPresetInput, note: string | null): DnsBenchRow {
  return { id: p.id, label: p.label, servers: p.servers, presetId: p.presetId, rank: null, ok: 0, failed: 0, median: null, avg: null, p95: null, min: null, max: null, note }
}

export async function benchmarkDns(
  presets: readonly BenchPresetInput[],
  names: readonly string[],
  runs: number,
  deps: BenchDeps,
  at: number
): Promise<DnsBenchResult> {
  if (!Number.isInteger(runs) || runs < 1 || runs > BENCH_MAX_RUNS) throw new RangeError(`runs must be a whole number from 1 to ${BENCH_MAX_RUNS}, got ${runs}`)
  if (names.length === 0) throw new Error('The DNS benchmark needs at least one name to look up.')
  const rows: DnsBenchRow[] = []
  for (const p of presets) {
    if (p.servers.length === 0) {
      rows.push(emptyRow(p, p.note ?? 'No DNS servers are known for this entry, so it was not measured.'))
      continue
    }
    const resolver = deps.createResolver(p.servers)
    const times: number[] = []
    let failed = 0
    let streak = 0
    let note: string | null = null
    outer: for (let run = 0; run < runs; run++) {
      for (const name of names) {
        const t0 = deps.now()
        try {
          await resolver.resolve4(name)
          times.push(deps.now() - t0)
          streak = 0
        } catch {
          failed++
          streak++
          if (streak >= BENCH_GIVE_UP_AFTER) {
            note = `Stopped after ${BENCH_GIVE_UP_AFTER} failed lookups in a row: these servers did not answer.`
            break outer
          }
        }
      }
    }
    const row = emptyRow(p, note)
    row.ok = times.length
    row.failed = failed
    if (times.length > 0) {
      row.median = percentile(times, 50)
      row.avg = times.reduce((a, b) => a + b, 0) / times.length
      row.p95 = percentile(times, 95)
      row.min = Math.min(...times)
      row.max = Math.max(...times)
    }
    rows.push(row)
  }
  // Rank: healthy rows by median, then rows with many failures, then rows with nothing.
  const sortKey = (r: DnsBenchRow): [number, number] => {
    if (r.median === null) return [2, 0]
    const unreliable = r.failed / (r.ok + r.failed) >= BENCH_UNRELIABLE_SHARE
    return [unreliable ? 1 : 0, r.median]
  }
  const order = [...rows].sort((a, b) => {
    const [ga, ma] = sortKey(a)
    const [gb, mb] = sortKey(b)
    return ga - gb || ma - mb
  })
  order.forEach((r, i) => {
    r.rank = r.median === null ? null : i + 1
  })
  return { at, names: [...names], runs, rows: order, caveat: BENCH_CAVEAT }
}
