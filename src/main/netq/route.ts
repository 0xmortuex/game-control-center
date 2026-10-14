/**
 * The route doctor: parses the hop tables of Windows' tracert.exe and pathping.exe and turns them
 * into a plain verdict. Read-only; the only thing it ever starts is one tracert.exe or one
 * pathping.exe (never through a shell).
 *
 * Parsing is locale tolerant: it relies on digits, "ms" (or any unit word), "*", "/" "=" "%" and
 * IP addresses, not on the English wording. A table it cannot read raises RouteParseError; it
 * never becomes made-up hops.
 *
 * The honest rule: routers in the middle of the route rate-limit ICMP, so loss or delay on a
 * middle hop proves nothing. Only loss/delay that continues to the destination is reported as real.
 */
// isp: begin
import net from 'node:net'
import {
  ROUTE_CAVEAT,
  type AddressClass,
  type RouteHop,
  type RouteResult,
  type RouteTool,
  type RouteVerdict,
  type RouteZone
} from '../../shared/isp'
import { hostSchema } from '../../shared/schemas'
import { ExecError, runFile } from '../exec'

export class RouteParseError extends Error {
  override name = 'RouteParseError'
}
export class RouteCancelledError extends Error {
  override name = 'RouteCancelledError'
}

/** Limits the verdict uses (percent, ms). Pinned by tests. */
export const ROUTE_LIMITS = {
  /** pathping: "Source to here" loss at or above this at the destination is real loss (same as the Quality page). */
  lossPercent: 2,
  /** tracert: one lost probe of three is 33%: only a hint. */
  tracertHintPercent: 33,
  /** Delay that jumps by at least this many ms between two answering hops is a step. */
  latencyStepMs: 40,
  /** A step is persistent when every later hop stays above this share of the jump. */
  persistShare: 0.6
} as const

// ---- address classes -----------------------------------------------------------------------

function ipv4Parts(ip: string): number[] | null {
  if (net.isIPv4(ip) === false) return null
  return ip.split('.').map(Number)
}

/** What kind of address a hop has. IPv6: fe80::/10 link-local, fc00::/7 private, ::1 loopback, the rest public. */
export function classifyAddress(ip: string): AddressClass {
  const v4 = ipv4Parts(ip)
  if (v4) {
    const [a, b] = v4 as [number, number, number, number]
    if (a === 127) return 'loopback'
    if (a === 10) return 'private'
    if (a === 172 && b >= 16 && b <= 31) return 'private'
    if (a === 192 && b === 168) return 'private'
    if (a === 169 && b === 254) return 'linklocal'
    if (a === 100 && b >= 64 && b <= 127) return 'cgnat'
    return 'public'
  }
  if (net.isIPv6(ip)) {
    const t = ip.toLowerCase()
    if (t === '::1') return 'loopback'
    if (/^fe[89ab]/.test(t)) return 'linklocal'
    if (/^f[cd]/.test(t)) return 'private'
    return 'public'
  }
  throw new RangeError(`"${ip}" is not an IP address`)
}

/**
 * Where each hop probably is. Heuristic, never certain: addresses before the first non-private one
 * are "your network" (router, modem, mesh nodes); 100.64.0.0/10 is carrier-grade NAT, which is the
 * ISP's; the first two public hops are usually the ISP's own edge; further hops are the internet.
 */
export function assignZones(addresses: readonly (string | null)[]): RouteZone[] {
  let outside = false
  let publicSeen = 0
  return addresses.map((a): RouteZone => {
    if (a === null) return 'unknown'
    const c = classifyAddress(a)
    if (c === 'private' || c === 'linklocal' || c === 'loopback') return outside ? 'isp' : 'home'
    outside = true
    if (c === 'cgnat') return 'isp'
    publicSeen++
    return publicSeen <= 2 ? 'isp' : 'internet'
  })
}

// ---- tracert parsing -------------------------------------------------------------------------

/** The first IPv4 or IPv6 address in a line: one in [brackets] wins, then any whole word that is an address. */
function findAddress(text: string): string | null {
  const scoped = (s: string): string => s.split('%')[0] as string
  const bracket = /\[([^\]\s]+)\]/.exec(text)
  if (bracket && net.isIP(scoped(bracket[1] as string)) !== 0) return scoped(bracket[1] as string)
  for (const word of text.split(/[\s[\](),;]+/)) {
    const w = scoped(word)
    if (w !== '' && net.isIP(w) !== 0) return w
  }
  return null
}

/** The address a trace is heading for, from its "Tracing route to ..." header (any language). */
function destinationOf(lines: readonly string[], firstHopIndex: number): string | null {
  for (let i = 0; i < firstHopIndex; i++) {
    const a = findAddress(lines[i] as string)
    if (a) return a
  }
  return null
}

const HOP_START = /^\s*(\d{1,3})\s+(\S.*)$/u
/** One answer column: "*", "<1 ms", "12 ms", "12ms", "12 мс". */
const ANSWER = /^(?:(\*)|(<)?\s*(\d+(?:[.,]\d+)?)\s*(\p{L}+)?)(?:\s+|$)/u

export interface ParsedTrace {
  destination: string | null
  hops: { hop: number; address: string | null; rtts: (number | null)[] }[]
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null
  const s = [...values].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 === 1 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2
}

/** Read the output of `tracert -d`. */
export function parseTracert(text: string): ParsedTrace {
  const lines = text.split(/\r?\n/)
  const hops: ParsedTrace['hops'] = []
  let firstHop = -1
  for (let i = 0; i < lines.length; i++) {
    const m = HOP_START.exec(lines[i] as string)
    if (!m) continue
    // A header or a status line that merely starts with a number has no answer columns: skip those
    // only before the first hop; once the table started, an unreadable line is an error.
    let rest = m[2] as string
    const rtts: (number | null)[] = []
    let ok = true
    for (let c = 0; c < 3; c++) {
      const a = ANSWER.exec(rest)
      if (!a) {
        ok = false
        break
      }
      if (a[1] === '*') rtts.push(null)
      else {
        const v = Number((a[3] as string).replace(',', '.'))
        rtts.push(a[2] === '<' ? Math.max(1, v) : v)
      }
      rest = rest.slice(a[0].length)
    }
    if (!ok) {
      if (hops.length === 0) continue
      throw new RouteParseError(`tracert printed a hop line that could not be read (the Windows language may print it differently): "${(lines[i] as string).trim().slice(0, 120)}"`)
    }
    const address = findAddress(rest)
    if (address === null && rtts.some((r) => r !== null)) {
      throw new RouteParseError(`tracert printed a hop with answers but no address: "${(lines[i] as string).trim().slice(0, 120)}"`)
    }
    if (firstHop < 0) firstHop = i
    const hopNo = Number(m[1])
    if (hops.length > 0 && hopNo !== (hops[hops.length - 1] as { hop: number }).hop + 1) {
      throw new RouteParseError(`tracert hop numbers are not in order at: "${(lines[i] as string).trim().slice(0, 120)}"`)
    }
    hops.push({ hop: hopNo, address, rtts })
  }
  if (hops.length === 0) {
    const first = lines.find((l) => l.trim() !== '')?.trim() ?? '(no output)'
    throw new RouteParseError(`tracert printed no hop table that could be read. First line: "${first.slice(0, 160)}"`)
  }
  return { destination: destinationOf(lines, firstHop), hops }
}

// ---- pathping parsing ------------------------------------------------------------------------

/**
 * A row of the statistics table: hop, RTT ("12ms" or "---"), "Source to here" lost/sent = pct,
 * "This node/link" lost/sent = pct, address (may be empty for a hop that never answered).
 */
const PATHPING_ROW = /^\s*(\d{1,3})\s+(?:(\d+)\s*(\p{L}+)|-{1,})\s+(\d+)\s*\/\s*(\d+)\s*=\s*(\d+)\s*%\s+(\d+)\s*\/\s*(\d+)\s*=\s*(\d+)\s*%\s*(.*)$/u

export interface ParsedPathping {
  destination: string | null
  hops: { hop: number; address: string | null; rttMs: number | null; lost: number; sent: number; lossPercent: number }[]
}

export function parsePathping(text: string): ParsedPathping {
  const lines = text.split(/\r?\n/)
  const hops: ParsedPathping['hops'] = []
  let firstRow = -1
  for (let i = 0; i < lines.length; i++) {
    const m = PATHPING_ROW.exec(lines[i] as string)
    if (!m) continue
    if (firstRow < 0) firstRow = i
    const lost = Number(m[4])
    const sent = Number(m[5])
    if (sent === 0 || lost > sent) throw new RouteParseError(`pathping printed counts that do not add up: "${(lines[i] as string).trim().slice(0, 120)}"`)
    hops.push({
      hop: Number(m[1]),
      address: findAddress(m[10] as string),
      rttMs: m[2] === undefined ? null : Number(m[2]),
      lost,
      sent,
      // Recomputed from the counts: the printed percentage is rounded.
      lossPercent: (lost / sent) * 100
    })
  }
  if (hops.length === 0) {
    const first = lines.find((l) => l.trim() !== '')?.trim() ?? '(no output)'
    throw new RouteParseError(`pathping printed no statistics table that could be read. First line: "${first.slice(0, 160)}"`)
  }
  // The trace phase above the table names the destination in its header.
  const hopLine = lines.findIndex((l) => /^\s*\d{1,3}\s+\S/.test(l))
  return { destination: destinationOf(lines, hopLine < 0 ? firstRow : hopLine), hops }
}

// ---- verdict ---------------------------------------------------------------------------------

const ZONE_TEXT: Record<RouteZone, string> = {
  home: 'in your home network (your router, modem, a mesh node or the Wi-Fi link to it)',
  isp: "in your internet provider's network, as far as the address range suggests (not certain)",
  internet: 'further out on the internet, beyond the first devices of your provider',
  unknown: 'at a hop whose address is not known'
}

const fmtMs = (v: number): string => `${Math.round(v)} ms`

/** Turn hops into the plain verdict. Pure. */
export function judgeRoute(hops: readonly RouteHop[], destination: string | null, tool: RouteTool): RouteVerdict {
  const L = ROUTE_LIMITS
  const confidence: RouteVerdict['confidence'] = tool === 'pathping' ? 'medium' : 'low'
  const lossLimit = tool === 'pathping' ? L.lossPercent : L.tracertHintPercent
  const responding = hops.filter((h) => h.address !== null && h.medianMs !== null && (h.lossPercent ?? 0) < 100)
  const last = hops[hops.length - 1]
  const reached = last !== undefined && last.address !== null && destination !== null && last.address === destination && last.medianMs !== null

  if (responding.length === 0) {
    return {
      kind: 'inconclusive',
      headline: 'No device on the route answered, so nothing can be said about it.',
      detail: ['Either this PC has no working connection right now, or something blocks these probes. Run the Network doctor on the Doctor tab to check the connection itself.'],
      startHop: null,
      zone: null,
      confidence
    }
  }
  if (!reached) {
    const lastAnswer = responding[responding.length - 1] as RouteHop
    return {
      kind: 'inconclusive',
      headline: `The route check did not get an answer from the destination (the last answer came from hop ${lastAnswer.hop}).`,
      detail: [
        'Many servers and routers are set to ignore these probes, so this alone is not a fault. The Quality monitor tests the real connection and is the better evidence.'
      ],
      startHop: null,
      zone: null,
      confidence
    }
  }
  const dest = last as RouteHop
  const destLoss = dest.lossPercent ?? 0

  // 1. Loss that continues to the destination.
  if (destLoss >= lossLimit) {
    // Walk back from the destination over answering hops while they are lossy too; silent hops are skipped.
    let start = dest
    for (let i = responding.length - 2; i >= 0; i--) {
      const h = responding[i] as RouteHop
      if ((h.lossPercent ?? 0) >= lossLimit) start = h
      else break
    }
    const where = ZONE_TEXT[start.zone]
    if (tool === 'pathping') {
      return {
        kind: 'real-loss',
        headline: `Problem starts at hop ${start.hop}, which is ${where}.`,
        detail: [
          `${destLoss.toFixed(0)}% of the probes to the destination were lost, and the loss shows from hop ${start.hop} onward all the way to the end, so it is not just a router ignoring probes.`,
          start.zone === 'home'
            ? 'Look at the Wi-Fi link, the cable to the router and the router itself first.'
            : 'This is the part of the route your internet provider is responsible for or connects through; the report below is meant for them.'
        ],
        startHop: start.hop,
        zone: start.zone,
        confidence
      }
    }
    return {
      kind: 'suspect-loss',
      headline: `Some probes were lost at the destination; the lost answers start at hop ${start.hop}, which is ${where}.`,
      detail: [
        `tracert sends only 3 probes per hop, which is too few to be sure (one lost probe is 33%). Run the longer test (about 5 to 6 minutes) before treating this as evidence.`
      ],
      startHop: start.hop,
      zone: start.zone,
      confidence
    }
  }

  // 2. Loss only in the middle: not a problem.
  const middleLoss = responding.filter((h) => h !== dest && (h.lossPercent ?? 0) >= lossLimit)
  // 3. Delay that steps up and stays up.
  const meds = responding.map((h) => ({ h, m: h.medianMs as number }))
  let step: { at: RouteHop; jump: number } | null = null
  let spike: RouteHop | null = null
  for (let i = 1; i < meds.length; i++) {
    const jump = (meds[i] as { m: number }).m - (meds[i - 1] as { m: number }).m
    if (jump < L.latencyStepMs) continue
    const base = (meds[i - 1] as { m: number }).m
    const persists = meds.slice(i).every((x) => x.m >= base + jump * L.persistShare)
    if (persists) {
      step = { at: (meds[i] as { h: RouteHop }).h, jump }
      break
    }
    spike ??= (meds[i] as { h: RouteHop }).h
  }
  if (step) {
    return {
      kind: 'real-latency',
      headline: `The delay jumps by about ${fmtMs(step.jump)} at hop ${step.at.hop}, which is ${ZONE_TEXT[step.at.zone]}, and stays high to the destination.`,
      detail: [
        'A jump that continues to the end is a real extra delay on that part of the route. It can also simply be distance (a long cable under the sea), so compare it with how far the destination is.'
      ],
      startHop: step.at.hop,
      zone: step.at.zone,
      confidence
    }
  }
  if (middleLoss.length > 0) {
    const first = middleLoss[0] as RouteHop
    return {
      kind: 'transient',
      headline: 'Loss shows only on a middle hop and not at the destination: not a real problem.',
      detail: [
        `Hop ${first.hop} dropped probes but everything after it, including the destination, answered normally. That is a router limiting how many of these probes it answers; your real traffic went through fine.`
      ],
      startHop: null,
      zone: null,
      confidence
    }
  }
  if (spike) {
    return {
      kind: 'transient',
      headline: `Hop ${spike.hop} answered slowly, but later hops did not: not a real problem.`,
      detail: ['A middle router answering these probes slowly is normal; it does not delay your real traffic.'],
      startHop: null,
      zone: null,
      confidence
    }
  }
  return {
    kind: 'fine',
    headline: 'Your line looks fine on this route.',
    detail: [
      `The destination answered with no meaningful loss (${destLoss.toFixed(0)}%) and the delay builds up smoothly along the route.${tool === 'tracert' ? ' This was a quick test with 3 probes per hop; a problem that comes and goes will not show in it.' : ''}`
    ],
    startHop: null,
    zone: null,
    confidence
  }
}

// ---- building results -----------------------------------------------------------------------

export function buildTracertResult(text: string, host: string, at: number, seconds: number): RouteResult {
  const p = parseTracert(text)
  const zones = assignZones(p.hops.map((h) => h.address))
  const hops: RouteHop[] = p.hops.map((h, i) => {
    const got = h.rtts.filter((v): v is number => v !== null)
    return {
      hop: h.hop,
      address: h.address,
      rtts: h.rtts,
      medianMs: median(got),
      lossPercent: ((3 - got.length) / 3) * 100,
      probes: 3,
      zone: zones[i] as RouteZone
    }
  })
  return finish('tracert', host, p.destination, hops, at, seconds)
}

export function buildPathpingResult(text: string, host: string, at: number, seconds: number): RouteResult {
  const p = parsePathping(text)
  const zones = assignZones(p.hops.map((h) => h.address))
  const hops: RouteHop[] = p.hops.map((h, i) => ({
    hop: h.hop,
    address: h.address,
    rtts: [],
    medianMs: h.rttMs,
    lossPercent: h.lossPercent,
    probes: h.sent,
    zone: zones[i] as RouteZone
  }))
  return finish('pathping', host, p.destination, hops, at, seconds)
}

function finish(tool: RouteTool, host: string, destination: string | null, rawHops: RouteHop[], at: number, seconds: number): RouteResult {
  // The destination itself is never "your provider": it is the far end, whatever its address range.
  const hops = rawHops.map((h): RouteHop => (destination !== null && h.address === destination ? { ...h, zone: 'internet' } : h))
  // The destination is only trusted from the header; the last hop is not assumed to be it.
  const reached = hops.length > 0 && destination !== null && (hops[hops.length - 1] as RouteHop).address === destination && (hops[hops.length - 1] as RouteHop).medianMs !== null
  return { at, tool, host, destination, reachedDestination: reached, hops, verdict: judgeRoute(hops, destination, tool), caveat: ROUTE_CAVEAT, seconds }
}

// ---- running the tools ----------------------------------------------------------------------

export const TRACERT_ARGS = ['-d', '-h', '20', '-w', '1000'] as const
export const PATHPING_ARGS = ['-n', '-q', '25', '-h', '15'] as const
export const TRACERT_TIMEOUT_MS = 120_000
export const PATHPING_TIMEOUT_MS = 12 * 60_000

export type RouteRunner = (tool: RouteTool, host: string, signal: AbortSignal) => Promise<string>

/** The real runner: one tracert.exe or pathping.exe, no shell, stopped by the signal. */
export const realRouteRunner: RouteRunner = async (tool, host, signal) => {
  const safe = hostSchema.parse(host)
  const file = tool === 'tracert' ? 'tracert.exe' : 'pathping.exe'
  const args = tool === 'tracert' ? [...TRACERT_ARGS, safe] : [...PATHPING_ARGS, safe]
  try {
    const { stdout } = await runFile(file, args, tool === 'tracert' ? TRACERT_TIMEOUT_MS : PATHPING_TIMEOUT_MS, signal)
    return stdout
  } catch (err) {
    if (signal.aborted) throw new RouteCancelledError('The route check was cancelled.')
    // tracert exits 1 for a name it cannot resolve; what it printed says why, and the parser quotes it.
    if (err instanceof ExecError && err.stdout.trim() !== '') return err.stdout
    throw err
  }
}
// isp: end
