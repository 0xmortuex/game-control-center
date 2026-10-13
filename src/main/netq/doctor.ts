/**
 * The plain-English network doctor. It only reads: it finds the default
 * gateway, pings it, tries a TCP connect to a neutral internet host, looks up
 * a few names with the system's DNS servers and fetches one neutral HTTPS
 * page. Then `diagnose` turns the numbers into ranked advice. It never
 * changes anything and never applies a suggestion.
 */
import http from 'node:http'
import https from 'node:https'
import type { DoctorCheck, NetDoctorReport, DoctorSeverity, DoctorSuggestion, DnsBenchResult, NetqTargetData } from '../../shared/netq'
import { ipv4Schema } from '../../shared/schemas'
import { runPowerShell } from '../exec'
import { percentile } from './stats'

export const DOCTOR_PROBES = 5
/** A neutral page built for connectivity checks. HEAD only: nothing is downloaded. */
export const DOCTOR_HTTPS_URL = 'https://connectivitycheck.gstatic.com/generate_204'
export const DOCTOR_INTERNET_HOST = { host: '1.1.1.1', port: 443 } as const
export const DOCTOR_DNS_NAMES = ['www.google.com', 'www.cloudflare.com', 'www.wikipedia.org', 'discord.com', 'store.steampowered.com'] as const

/** Limits the advice uses (ms, percent). */
export const DOCTOR_LIMITS = {
  gatewayJitterMs: 10,
  gatewaySlowMs: 20,
  internetSlowMs: 100,
  lossWarnPercent: 2,
  dnsSlowMs: 100,
  dnsBetterFactor: 1.5,
  dnsBetterByMs: 15
} as const

export interface ProbeSeries {
  /** ms per probe, null = lost */
  probes: (number | null)[]
}

export interface DoctorInputs {
  gateway: { address: string } & ProbeSeries | null
  /** null when the gateway could not be read; the reason. */
  gatewayError: string | null
  internet: { host: string } & ProbeSeries
  internetError: string | null
  dns: { servers: string[]; ok: number; failed: number; times: number[]; error: string | null }
  https: { ok: boolean; status: number | null; ms: number | null; error: string | null }
  /** Targets the live monitor has measured (may be empty). */
  monitor: Pick<NetqTargetData, 'label' | 'stats' | 'source'>[]
  bench: DnsBenchResult | null
}

const received = (p: ProbeSeries): number[] => p.probes.filter((v): v is number => v !== null)
const lossPct = (p: ProbeSeries): number => (p.probes.length === 0 ? 0 : ((p.probes.length - received(p).length) / p.probes.length) * 100)
const median = (v: number[]): number | null => percentile(v, 50)
function jitter(v: number[]): number | null {
  if (v.length < 2) return null
  let s = 0
  for (let i = 1; i < v.length; i++) s += Math.abs((v[i] as number) - (v[i - 1] as number))
  return s / (v.length - 1)
}
const f0 = (v: number | null): string => (v === null ? 'n/a' : `${Math.round(v)} ms`)

const RANK: Record<DoctorSeverity, number> = { problem: 0, warning: 1, info: 2, ok: 3 }

export function diagnose(i: DoctorInputs, at: number): NetDoctorReport {
  const L = DOCTOR_LIMITS
  const checks: DoctorCheck[] = []
  const s: DoctorSuggestion[] = []
  const add = (id: string, severity: DoctorSeverity, title: string, detail: string): void => {
    s.push({ id, severity, title, detail })
  }

  // ---- gateway ----
  const gwOk = i.gateway ? received(i.gateway) : []
  const gwLoss = i.gateway ? lossPct(i.gateway) : 0
  const gwAnswers = i.gateway !== null && gwOk.length > 0
  if (i.gateway === null) {
    checks.push({
      id: 'gateway',
      title: 'Router (default gateway)',
      status: 'unknown',
      detail: i.gatewayError ?? 'No default gateway is set: this PC has no route to a router.'
    })
  } else if (!gwAnswers) {
    checks.push({ id: 'gateway', title: 'Router (default gateway)', status: 'fail', detail: `${i.gateway.address} did not answer ${i.gateway.probes.length} pings.` })
  } else {
    const med = median(gwOk)
    const jit = jitter(gwOk)
    const bad = gwLoss >= L.lossWarnPercent || (jit !== null && jit >= L.gatewayJitterMs) || (med !== null && med >= L.gatewaySlowMs)
    checks.push({
      id: 'gateway',
      title: 'Router (default gateway)',
      status: bad ? 'warn' : 'pass',
      detail: `${i.gateway.address}: typical ${f0(med)}, jitter ${f0(jit)}, ${gwLoss.toFixed(0)}% lost of ${i.gateway.probes.length}.`
    })
  }

  // ---- internet ----
  const netOk = received(i.internet)
  const netLoss = lossPct(i.internet)
  const netAnswers = netOk.length > 0
  if (i.internetError !== null) {
    checks.push({ id: 'internet', title: 'Internet (TCP to a neutral host)', status: 'unknown', detail: i.internetError })
  } else if (!netAnswers) {
    checks.push({ id: 'internet', title: 'Internet (TCP to a neutral host)', status: 'fail', detail: `No answer from ${i.internet.host} in ${i.internet.probes.length} tries.` })
  } else {
    const med = median(netOk)
    const jit = jitter(netOk)
    const bad = netLoss >= L.lossWarnPercent || (med !== null && med >= L.internetSlowMs)
    checks.push({
      id: 'internet',
      title: 'Internet (TCP to a neutral host)',
      status: bad ? 'warn' : 'pass',
      detail: `${i.internet.host}: typical ${f0(med)}, jitter ${f0(jit)}, ${netLoss.toFixed(0)}% lost of ${i.internet.probes.length}.`
    })
  }

  // ---- DNS ----
  const dnsMed = median(i.dns.times)
  const dnsTotal = i.dns.ok + i.dns.failed
  const dnsWorks = i.dns.ok > 0
  if (i.dns.error !== null) {
    checks.push({ id: 'dns', title: 'DNS lookups', status: 'unknown', detail: i.dns.error })
  } else if (!dnsWorks) {
    checks.push({ id: 'dns', title: 'DNS lookups', status: 'fail', detail: `0 of ${dnsTotal} lookups worked using ${i.dns.servers.join(', ') || 'the system DNS servers'}.` })
  } else {
    const slow = dnsMed !== null && dnsMed >= L.dnsSlowMs
    checks.push({
      id: 'dns',
      title: 'DNS lookups',
      status: slow || i.dns.failed > 0 ? 'warn' : 'pass',
      detail: `${i.dns.ok} of ${dnsTotal} worked, typical ${f0(dnsMed)} (servers: ${i.dns.servers.join(', ')}).`
    })
  }

  // ---- HTTPS ----
  if (i.https.ok) {
    checks.push({ id: 'https', title: 'HTTPS to a neutral site', status: 'pass', detail: `Reached it (HTTP ${i.https.status}) in ${f0(i.https.ms)}.` })
  } else {
    checks.push({ id: 'https', title: 'HTTPS to a neutral site', status: 'fail', detail: i.https.error ?? 'It did not answer.' })
  }

  // ---- advice, in rough order of importance ----
  const gatewayDown = i.gateway !== null && !gwAnswers
  if (i.gateway === null && i.gatewayError === null && !netAnswers) {
    add('no-route', 'problem', 'This PC is not connected to a network', 'There is no default gateway and nothing on the internet answered. Check the cable or Wi-Fi and that the adapter is enabled.')
  } else if (!netAnswers && !dnsWorks && !i.https.ok) {
    if (gatewayDown || i.gateway === null) {
      add('router-down', 'problem', 'Your router is not answering', 'Neither the router nor the internet answered. Check the cable or Wi-Fi, then restart the router. If other devices are online, restart this PC\'s network adapter.')
    } else {
      add('internet-down', 'problem', 'Your router is fine, but the internet is not reachable', 'The router answers, yet nothing beyond it does. That points to the modem or your provider: restart the modem, then check your provider\'s status page.')
    }
  } else {
    // Something got through; look for quality problems, nearest hop first.
    if (gwAnswers) {
      const jit = jitter(gwOk)
      const med = median(gwOk)
      if (gwLoss >= L.lossWarnPercent || (jit !== null && jit >= L.gatewayJitterMs) || (med !== null && med >= L.gatewaySlowMs)) {
        add(
          'local-link',
          'warning',
          'The link between this PC and your router is unsteady',
          `Pings to the router show ${gwLoss.toFixed(0)}% loss and ${f0(jit)} jitter. The router is one hop away, so this is Wi-Fi interference, a weak signal or a bad cable. Use a cable if you can, or move closer to the router.`
        )
      }
    } else if (gatewayDown && netAnswers) {
      add('gateway-silent', 'info', 'Your router does not answer ping, but the internet works', 'Many routers ignore ping on purpose. This is not a problem by itself; the router check just cannot tell you about the Wi-Fi/cable link.')
    }
    if (netAnswers) {
      const localBad = gwAnswers && (gwLoss >= L.lossWarnPercent || (jitter(gwOk) ?? 0) >= L.gatewayJitterMs)
      if (netLoss >= L.lossWarnPercent && !localBad) {
        add(
          'beyond-router',
          'warning',
          'Packets are lost beyond your router',
          `${netLoss.toFixed(0)}% of probes to the internet were lost while the router link looks fine. That is the provider or the route, not your home network. Try again later; if it persists, tell your provider.`
        )
      }
      const med = median(netOk)
      if (med !== null && med >= L.internetSlowMs && netLoss < L.lossWarnPercent) {
        add('far', 'info', 'The internet answers slowly', `A neutral host took about ${f0(med)}. Check for a VPN or a download using the line.`)
      }
    }
    // DNS advice, with the benchmark when it was run.
    if (!dnsWorks && i.dns.error === null) {
      add('dns-broken', 'problem', 'DNS lookups fail although the connection works', 'Names do not resolve, so sites and game services will not open. Try another DNS in the DNS benchmark below, then use it with "Use this preset".')
    } else if (dnsWorks && dnsMed !== null && dnsMed >= L.dnsSlowMs) {
      const best = i.bench?.rows.find((r) => r.rank === 1 && r.presetId !== null && r.median !== null)
      const better = best !== undefined && best.median !== null && best.median * L.dnsBetterFactor <= dnsMed && dnsMed - best.median >= L.dnsBetterByMs
      if (better && best) {
        add(
          'dns-slow-try',
          'warning',
          `Your DNS is slow: try ${best.label}`,
          `Your DNS servers took about ${f0(dnsMed)} per lookup. In the benchmark ${best.label} took about ${f0(best.median)}. The router is fine, so a faster DNS is the cheapest fix. Nothing was changed: use "Use this preset" in the DNS benchmark if you agree.`
        )
      } else {
        add(
          'dns-slow',
          'warning',
          'Your DNS is slow',
          `Your DNS servers took about ${f0(dnsMed)} per lookup${gwAnswers && !gatewayDown ? ' while the router is fine' : ''}. Run the DNS benchmark to see whether Cloudflare, Google or Quad9 is faster from here.`
        )
      }
    } else if (dnsWorks && i.dns.failed > 0) {
      add('dns-flaky', 'info', 'A few DNS lookups failed', `${i.dns.failed} of ${dnsTotal} lookups did not answer. If it keeps happening, try another DNS server.`)
    }
    if (!i.https.ok && netAnswers && dnsWorks) {
      add(
        'https-blocked',
        'warning',
        'The connection works but a secure web request failed',
        `${i.https.error ?? 'No answer'}. A VPN, proxy, firewall, antivirus web shield or a sign-in page (Wi-Fi portal) can cause this. Note this check does not use the Windows proxy setting.`
      )
    }
  }

  // Monitor evidence, if the user has been measuring.
  const monitored = i.monitor.filter((m) => m.stats.count >= 10)
  const worst = monitored.filter((m) => m.stats.lossPercent >= L.lossWarnPercent).sort((a, b) => b.stats.lossPercent - a.stats.lossPercent)[0]
  if (worst) {
    add(
      'monitor-loss',
      'warning',
      `The live monitor sees loss to ${worst.label}`,
      `${worst.stats.lossPercent.toFixed(1)}% of the last ${worst.stats.count} probes to ${worst.label} were lost.`
    )
  }

  if (s.length === 0) {
    add('all-good', 'ok', 'No problems found', 'The router, the internet, DNS and HTTPS all answered normally. If a game still lags, the server itself or its route is the likely cause: add its address to "This game\'s server" and watch the live monitor.')
  }
  s.sort((a, b) => RANK[a.severity] - RANK[b.severity])
  return { at, checks, suggestions: s }
}

// ---- read-only checks (spawned/networked; injected in tests) ---------------

export function parseGatewayOutput(text: string): string | null {
  const t = text.trim()
  if (t === '') return null
  const first = t.split(/\r?\n/)[0]?.trim() ?? ''
  const parsed = ipv4Schema.safeParse(first)
  if (!parsed.success) throw new Error(`The gateway lookup printed something that is not an IPv4 address: "${first.slice(0, 80)}"`)
  return parsed.data
}

const GATEWAY_SCRIPT = `$ErrorActionPreference = 'Stop'
$cfg = Get-NetIPConfiguration | Where-Object { $_.IPv4DefaultGateway -ne $null -and $_.NetAdapter.Status -eq 'Up' } | Select-Object -First 1
if ($cfg) { [string]$cfg.IPv4DefaultGateway.NextHop }`

/** The default IPv4 gateway of the first connected adapter that has one; null when there is none. */
export async function readDefaultGateway(): Promise<string | null> {
  return parseGatewayOutput(await runPowerShell(GATEWAY_SCRIPT, 15000))
}

export interface HttpsResult {
  ok: boolean
  status: number | null
  ms: number | null
  error: string | null
}

/**
 * HEAD request to the neutral URL. Any HTTP answer below 500 means "reached".
 * Plain http is accepted only so a test can point it at a loopback fake; the
 * service never passes an http URL outside the fixture mode.
 */
export function httpsHead(url: string, timeoutMs = 5000, now: () => number = () => performance.now()): Promise<HttpsResult> {
  return new Promise((resolve) => {
    const u = new URL(url)
    const t0 = now()
    const mod = u.protocol === 'http:' ? http : https
    const req = mod.request({ method: 'HEAD', host: u.hostname, port: u.port || (u.protocol === 'http:' ? 80 : 443), path: `${u.pathname}${u.search}`, timeout: timeoutMs }, (res) => {
      res.resume()
      const status = res.statusCode ?? 0
      resolve({ ok: status > 0 && status < 500, status, ms: now() - t0, error: status >= 500 ? `The site answered HTTP ${status}.` : null })
    })
    req.on('timeout', () => {
      req.destroy()
      resolve({ ok: false, status: null, ms: null, error: `No answer within ${timeoutMs / 1000} s.` })
    })
    req.on('error', (err) => resolve({ ok: false, status: null, ms: null, error: err.message }))
    req.end()
  })
}
