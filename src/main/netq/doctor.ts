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
import { fmt, t } from '../i18n'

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
const f0 = (v: number | null): string => (v === null ? t('network.ispr.na') : t('network.ms', { value: fmt().number(Math.round(v)) }))
const p0 = (v: number): string => fmt().percent(Math.round(v))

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
      title: t('network.nd.gateway'),
      status: 'unknown',
      detail: i.gatewayError ?? t('network.nd.noGateway')
    })
  } else if (!gwAnswers) {
    checks.push({ id: 'gateway', title: t('network.nd.gateway'), status: 'fail', detail: t('network.nd.gatewaySilent', { address: i.gateway.address, count: i.gateway.probes.length }) })
  } else {
    const med = median(gwOk)
    const jit = jitter(gwOk)
    const bad = gwLoss >= L.lossWarnPercent || (jit !== null && jit >= L.gatewayJitterMs) || (med !== null && med >= L.gatewaySlowMs)
    checks.push({
      id: 'gateway',
      title: t('network.nd.gateway'),
      status: bad ? 'warn' : 'pass',
      detail: t('network.nd.probeLine', { host: i.gateway.address, typical: f0(med), jitter: f0(jit), loss: p0(gwLoss), count: i.gateway.probes.length })
    })
  }

  // ---- internet ----
  const netOk = received(i.internet)
  const netLoss = lossPct(i.internet)
  const netAnswers = netOk.length > 0
  if (i.internetError !== null) {
    checks.push({ id: 'internet', title: t('network.nd.internet'), status: 'unknown', detail: i.internetError })
  } else if (!netAnswers) {
    checks.push({ id: 'internet', title: t('network.nd.internet'), status: 'fail', detail: t('network.nd.internetSilent', { host: i.internet.host, count: i.internet.probes.length }) })
  } else {
    const med = median(netOk)
    const jit = jitter(netOk)
    const bad = netLoss >= L.lossWarnPercent || (med !== null && med >= L.internetSlowMs)
    checks.push({
      id: 'internet',
      title: t('network.nd.internet'),
      status: bad ? 'warn' : 'pass',
      detail: t('network.nd.probeLine', { host: i.internet.host, typical: f0(med), jitter: f0(jit), loss: p0(netLoss), count: i.internet.probes.length })
    })
  }

  // ---- DNS ----
  const dnsMed = median(i.dns.times)
  const dnsTotal = i.dns.ok + i.dns.failed
  const dnsWorks = i.dns.ok > 0
  if (i.dns.error !== null) {
    checks.push({ id: 'dns', title: t('network.nd.dns'), status: 'unknown', detail: i.dns.error })
  } else if (!dnsWorks) {
    checks.push({ id: 'dns', title: t('network.nd.dns'), status: 'fail', detail: t('network.nd.dnsNone', { total: dnsTotal, servers: i.dns.servers.join(', ') || t('network.nd.systemDns') }) })
  } else {
    const slow = dnsMed !== null && dnsMed >= L.dnsSlowMs
    checks.push({
      id: 'dns',
      title: t('network.nd.dns'),
      status: slow || i.dns.failed > 0 ? 'warn' : 'pass',
      detail: t('network.nd.dnsLine', { ok: i.dns.ok, total: dnsTotal, typical: f0(dnsMed), servers: i.dns.servers.join(', ') })
    })
  }

  // ---- HTTPS ----
  if (i.https.ok) {
    checks.push({ id: 'https', title: t('network.nd.https'), status: 'pass', detail: t('network.nd.httpsOk', { status: i.https.status ?? '?', time: f0(i.https.ms) }) })
  } else {
    checks.push({ id: 'https', title: t('network.nd.https'), status: 'fail', detail: i.https.error ?? t('network.nd.httpsNone') })
  }

  // ---- advice, in rough order of importance ----
  const gatewayDown = i.gateway !== null && !gwAnswers
  if (i.gateway === null && i.gatewayError === null && !netAnswers) {
    add('no-route', 'problem', t('network.nd.noRoute.title'), t('network.nd.noRoute.detail'))
  } else if (!netAnswers && !dnsWorks && !i.https.ok) {
    if (gatewayDown || i.gateway === null) {
      add('router-down', 'problem', t('network.nd.routerDown.title'), t('network.nd.routerDown.detail'))
    } else {
      add('internet-down', 'problem', t('network.nd.internetDown.title'), t('network.nd.internetDown.detail'))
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
          t('network.nd.localLink.title'),
          t('network.nd.localLink.detail', { loss: p0(gwLoss), jitter: f0(jit) })
        )
      }
    } else if (gatewayDown && netAnswers) {
      add('gateway-silent', 'info', t('network.nd.gatewayQuiet.title'), t('network.nd.gatewayQuiet.detail'))
    }
    if (netAnswers) {
      const localBad = gwAnswers && (gwLoss >= L.lossWarnPercent || (jitter(gwOk) ?? 0) >= L.gatewayJitterMs)
      if (netLoss >= L.lossWarnPercent && !localBad) {
        add(
          'beyond-router',
          'warning',
          t('network.nd.beyond.title'),
          t('network.nd.beyond.detail', { loss: p0(netLoss) })
        )
      }
      const med = median(netOk)
      if (med !== null && med >= L.internetSlowMs && netLoss < L.lossWarnPercent) {
        add('far', 'info', t('network.nd.far.title'), t('network.nd.far.detail', { time: f0(med) }))
      }
    }
    // DNS advice, with the benchmark when it was run.
    if (!dnsWorks && i.dns.error === null) {
      add('dns-broken', 'problem', t('network.nd.dnsBroken.title'), t('network.nd.dnsBroken.detail'))
    } else if (dnsWorks && dnsMed !== null && dnsMed >= L.dnsSlowMs) {
      const best = i.bench?.rows.find((r) => r.rank === 1 && r.presetId !== null && r.median !== null)
      const better = best !== undefined && best.median !== null && best.median * L.dnsBetterFactor <= dnsMed && dnsMed - best.median >= L.dnsBetterByMs
      if (better && best) {
        add(
          'dns-slow-try',
          'warning',
          t('network.nd.dnsTry.title', { label: best.label }),
          t('network.nd.dnsTry.detail', { time: f0(dnsMed), label: best.label, best: f0(best.median) })
        )
      } else {
        add(
          'dns-slow',
          'warning',
          t('network.nd.dnsSlow.title'),
          gwAnswers && !gatewayDown ? t('network.nd.dnsSlow.detailRouterOk', { time: f0(dnsMed) }) : t('network.nd.dnsSlow.detail', { time: f0(dnsMed) })
        )
      }
    } else if (dnsWorks && i.dns.failed > 0) {
      add('dns-flaky', 'info', t('network.nd.dnsFlaky.title'), t('network.nd.dnsFlaky.detail', { failed: i.dns.failed, total: dnsTotal }))
    }
    if (!i.https.ok && netAnswers && dnsWorks) {
      add(
        'https-blocked',
        'warning',
        t('network.nd.httpsBlocked.title'),
        t('network.nd.httpsBlocked.detail', { error: i.https.error ?? t('network.nd.noAnswer') })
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
      t('network.nd.monitorLoss.title', { label: worst.label }),
      t('network.nd.monitorLoss.detail', { loss: fmt().percent(worst.stats.lossPercent, 1), count: worst.stats.count, label: worst.label })
    )
  }

  if (s.length === 0) {
    add('all-good', 'ok', t('network.nd.allGood.title'), t('network.nd.allGood.detail'))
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
      resolve({ ok: status > 0 && status < 500, status, ms: now() - t0, error: status >= 500 ? t('network.nd.httpStatus', { status }) : null })
    })
    req.on('timeout', () => {
      req.destroy()
      resolve({ ok: false, status: null, ms: null, error: t('network.nd.timeout', { seconds: fmt().number(timeoutMs / 1000) }) })
    })
    req.on('error', (err) => resolve({ ok: false, status: null, ms: null, error: err.message }))
    req.end()
  })
}
