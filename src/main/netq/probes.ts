/**
 * The two ways the quality monitor measures a round trip.
 *
 *  - TCP connect timing (default targets): time from connect() to the
 *    SYN-ACK. No process is spawned, and it works where ICMP is filtered,
 *    which is common for game servers. A closed port that answers with a
 *    reset is reported as an error ("nothing is listening"), not as a time:
 *    Windows retries a refused connection, so that time is not a round trip.
 *  - The OS ping (ping.exe -n 1, no shell): what players mean by "ping".
 *    Windows prints whole milliseconds and "<1ms" is recorded as 1.
 *
 * "Lost" means the probe got no answer inside the time limit. For TCP that is
 * a lost SYN or SYN-ACK, so it is probe loss, not game-traffic loss.
 *
 * A probe that cannot be understood (an output no known locale produces, a
 * host name that does not resolve) throws. It never becomes a made-up number.
 */
import dns from 'node:dns'
import net from 'node:net'
import { hostSchema } from '../../shared/schemas'
import type { NetqTarget } from '../../shared/netq'
import { ExecError, runFile } from '../exec'

export const PROBE_TIMEOUT_MS = 1000

export class PingParseError extends Error {
  override name = 'PingParseError'
}

export type EchoResult = { kind: 'reply'; ms: number } | { kind: 'lost' }

/**
 * Read the output of `ping.exe -n 1`. Only the language-independent parts are
 * used: a reply line carries "TTL=" and a time written as "=12ms", "<1ms",
 * "=12 ms" (French) or "=12мс" (Russian); the summary carries a percentage.
 *
 *  - reply line with a readable time -> reply
 *  - no reply line but a summary percentage (the run finished) -> lost.
 *    This includes "Destination host unreachable" and "TTL expired", which
 *    are errors from a router, not an echo from the target.
 *  - anything else (name not found, an output in a form we do not know) -> throws
 */
export function parseEchoReply(text: string): EchoResult {
  for (const line of text.split(/\r?\n/)) {
    if (!/TTL=/i.test(line)) continue
    const m = /[=<]\s*(\d+(?:[.,]\d+)?)\s?(?:ms|мс)/iu.exec(line)
    if (!m) throw new PingParseError(`ping.exe printed a reply line whose time could not be read: "${line.trim()}"`)
    return { kind: 'reply', ms: Math.max(0, Number((m[1] as string).replace(',', '.'))) }
  }
  if (/\d+\s*%|%\s*\d+/.test(text)) return { kind: 'lost' }
  const first = text.split(/\r?\n/).find((l) => l.trim() !== '')?.trim() ?? '(no output)'
  throw new PingParseError(`ping.exe output was not recognised (it may not have reached the host name): "${first}"`)
}

/** One echo through ping.exe. Returns ms, or null when it was lost. */
export async function icmpProbe(host: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<number | null> {
  const safeHost = hostSchema.parse(host)
  let stdout: string
  try {
    ;({ stdout } = await runFile('ping.exe', ['-n', '1', '-w', String(timeoutMs), safeHost], timeoutMs + 4000))
  } catch (err) {
    // ping.exe exits with 1 for a lost echo; its output is still the answer.
    if (err instanceof ExecError && err.exitCode === 1) stdout = err.stdout
    else throw err
  }
  const r = parseEchoReply(stdout)
  return r.kind === 'reply' ? r.ms : null
}

export interface TcpDeps {
  connect?: (opts: net.TcpNetConnectOpts) => net.Socket
  lookup?: (host: string) => Promise<string>
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (h: unknown) => void
}

const LOST_CODES = new Set(['ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENETDOWN', 'ECONNRESET', 'EADDRNOTAVAIL'])

/**
 * One TCP connect to ip:port. Returns ms, or null when no answer arrived
 * inside the limit. The host name is resolved before the clock starts, so
 * the time is the round trip only.
 */
export async function tcpProbe(host: string, port: number, timeoutMs = PROBE_TIMEOUT_MS, deps: TcpDeps = {}): Promise<number | null> {
  const safeHost = hostSchema.parse(host)
  const ip = net.isIP(safeHost) ? safeHost : await (deps.lookup ?? defaultLookup)(safeHost)
  const connect = deps.connect ?? ((o) => net.connect(o))
  const now = deps.now ?? (() => performance.now())
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as NodeJS.Timeout))
  return new Promise<number | null>((resolve, reject) => {
    let done = false
    const socket = connect({ host: ip, port })
    const t0 = now()
    const finish = (fn: () => void): void => {
      if (done) return
      done = true
      clearTimer(timer)
      socket.destroy()
      fn()
    }
    const timer = setTimer(() => finish(() => resolve(null)), timeoutMs)
    socket.once('connect', () => {
      const ms = now() - t0
      finish(() => resolve(ms))
    })
    socket.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ECONNREFUSED') finish(() => reject(new Error(`Connection refused: nothing is listening on ${safeHost}:${port}. Pick a port the server answers on, or use ping.`)))
      else if (err.code !== undefined && LOST_CODES.has(err.code)) finish(() => resolve(null))
      else finish(() => reject(new Error(`TCP probe to ${safeHost}:${port} failed: ${err.message}`)))
    })
  })
}

async function defaultLookup(host: string): Promise<string> {
  try {
    const r = await dns.promises.lookup(host, { family: 4 })
    return r.address
  } catch (err) {
    throw new Error(`Could not resolve ${host}: ${(err as Error).message}`, { cause: err })
  }
}

/** The probe the monitor uses for a target. */
export function probeTarget(t: Pick<NetqTarget, 'host' | 'method' | 'port'>): Promise<number | null> {
  if (t.method === 'icmp') return icmpProbe(t.host)
  if (t.port === null) throw new Error(`TCP target ${t.host} has no port`)
  return tcpProbe(t.host, t.port)
}
