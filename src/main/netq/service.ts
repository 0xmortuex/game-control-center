/**
 * The network quality service: the live monitor, the DNS benchmark and the
 * doctor, plus the user's targets and settings (netq.json).
 *
 * Probing starts only on demand (the Network page subscribed, or "monitor
 * while a game runs" is on and a game runs). Nothing probes at startup, and
 * nothing here applies a DNS change: "use this preset" in the page goes
 * through the existing network:setDns path.
 */
import dns from 'node:dns'
import {
  DEFAULT_NETQ_IDS,
  NETQ_MAX_GAME_SERVERS,
  NETQ_MAX_TARGETS,
  NETQ_WINDOW,
  defaultNetqFile,
  type DnsBenchResult,
  type NetDoctorReport,
  type NetqFile,
  type NetqGameServer,
  type NetqSettings,
  type NetqSnapshot,
  type NetqTargetInput
} from '../../shared/netq'
import { ipv4Schema } from '../../shared/schemas'
import { t } from '../i18n'
import { DNS_PRESETS, type AdapterDns } from '../network/dns'
import type { Scheduler } from '../processes/watcher'
import { BENCH_DEFAULT_RUNS, BENCH_NAMES, benchmarkDns, type BenchDeps, type BenchPresetInput } from './dns-bench'
import {
  DOCTOR_DNS_NAMES,
  DOCTOR_INTERNET_HOST,
  DOCTOR_PROBES,
  diagnose,
  type DoctorInputs,
  type HttpsResult
} from './doctor'
import { QualityMonitor, type MonitorTarget } from './monitor'
import { NetqStore } from './store'

export interface NetqDeps {
  dataDir: string
  scheduler: Scheduler
  probe: (t: MonitorTarget) => Promise<number | null>
  games: () => { id: string; name: string }[]
  runningGames: () => { gameId: string; name: string }[]
  readAdapters: () => Promise<AdapterDns[]>
  bench: BenchDeps
  systemDnsServers: () => string[]
  readGateway: () => Promise<string | null>
  icmp: (host: string) => Promise<number | null>
  tcp: (host: string, port: number) => Promise<number | null>
  https: () => Promise<HttpsResult>
  /** Servers behind the three public presets (the real ones unless a test fixture says otherwise). */
  presetServers?: { cloudflare: string[]; google: string[]; quad9: string[] }
  /** Replaces the DHCP-provided servers read from the adapters (test fixture only). */
  ispServers?: string[]
  internetHost?: { host: string; port: number }
  dnsNames?: readonly string[]
  now?: () => number
  send: (snapshot: NetqSnapshot) => void
  reportError: (message: string) => void
  // blackbox: begin (what the doctor and the benchmark concluded; a failure there never blocks them)
  onDoctor?: (report: NetDoctorReport) => void
  onBench?: (result: DnsBenchResult) => void
  // blackbox: end
}

function slug(text: string): string {
  const s = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  return s === '' ? 'target' : s
}

export class NetqService {
  private readonly store: NetqStore
  private file: NetqFile | null = null
  private loadErrorReported = false
  private pageSubscribed = false
  private focusGameId: string | null = null
  private lastBench: DnsBenchResult | null = null
  readonly monitor: QualityMonitor

  constructor(private readonly deps: NetqDeps) {
    this.store = new NetqStore(deps.dataDir)
    this.monitor = new QualityMonitor({ probe: deps.probe, scheduler: deps.scheduler, now: deps.now, maxSamples: NETQ_WINDOW })
    this.monitor.on('update', () => {
      if (this.pageSubscribed && this.file) deps.send(this.snapshot())
    })
  }

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  /** Reads netq.json once; a file that cannot be read raises every time until it is fixed. */
  private load(): NetqFile {
    if (this.file) return this.file
    this.file = this.store.read()
    return this.file
  }

  private save(next: NetqFile): void {
    this.store.write(next)
    this.file = next
    this.refresh()
  }

  /** Targets for this moment: the user's list plus the servers of running games (and the game being edited). */
  private currentTargets(file: NetqFile): { targets: MonitorTarget[]; running: string[] } {
    const targets: MonitorTarget[] = file.targets.map((t) => ({
      id: t.id,
      label: t.label,
      host: t.host,
      method: t.method,
      port: t.port,
      source: DEFAULT_NETQ_IDS.includes(t.id) ? 'default' : 'custom',
      gameName: null
    }))
    const running = this.deps.runningGames()
    const names = new Map(this.deps.games().map((g) => [g.id, g.name]))
    const gameIds = new Set<string>(running.map((g) => g.gameId))
    if (this.pageSubscribed && this.focusGameId !== null) gameIds.add(this.focusGameId)
    for (const id of gameIds) {
      const servers = file.gameServers[id] ?? []
      const gameName = names.get(id) ?? running.find((g) => g.gameId === id)?.name ?? id
      servers.forEach((s, n) => {
        targets.push({
          id: `game-${id}-${n}`,
          label: `${gameName}: ${s.host}${s.port === null ? '' : `:${s.port}`}`,
          host: s.host,
          method: s.port === null ? 'icmp' : 'tcp',
          port: s.port,
          source: 'game',
          gameName
        })
      })
    }
    return { targets, running: running.map((g) => g.name) }
  }

  /** Recompute the targets and whether anything should be measured. */
  private refresh(): void {
    const file = this.load()
    const { targets, running } = this.currentTargets(file)
    // A target whose host/port changed under the same id must not carry the old samples.
    this.monitor.setTargets(targets)
    this.monitor.setDemand({ page: this.pageSubscribed, game: file.settings.monitorWhileGame && running.length > 0 })
  }

  /** Called every 2 s by the app: follows the process watcher, which has no hook for this. */
  syncGate(): void {
    try {
      this.dropUnknownGames()
      this.refresh()
    } catch (err) {
      if (!this.loadErrorReported) {
        this.loadErrorReported = true
        this.deps.reportError(`${t('network.settings.title')}: ${(err as Error).message}`)
      }
    }
  }

  snapshot(): NetqSnapshot {
    const file = this.load()
    const { running } = this.currentTargets(file)
    return {
      running: this.monitor.isRunning(),
      reason: this.monitor.reason(),
      intervalMs: this.monitor.intervalMs(),
      windowSize: NETQ_WINDOW,
      targets: this.monitor.data(),
      file,
      runningGames: running
    }
  }

  // ---- page ------------------------------------------------------------------

  /** The Network page opened (true) or left (false). Leaving stops the timer unless a game demand remains. */
  subscribe(on: boolean): NetqSnapshot {
    this.pageSubscribed = on
    if (!on) this.focusGameId = null
    this.refresh()
    return this.snapshot()
  }

  focusGame(gameId: string | null): NetqSnapshot {
    if (gameId !== null && !this.deps.games().some((g) => g.id === gameId)) throw new Error(t('network.svc.noGame', { id: gameId }))
    this.focusGameId = gameId
    this.refresh()
    return this.snapshot()
  }

  get(): NetqSnapshot {
    this.refresh()
    return this.snapshot()
  }

  // ---- user's list --------------------------------------------------------

  addTarget(input: NetqTargetInput): NetqSnapshot {
    const file = this.load()
    if (file.targets.length >= NETQ_MAX_TARGETS) throw new Error(t('network.svc.full', { max: NETQ_MAX_TARGETS }))
    const host = input.host.toLowerCase()
    const same = file.targets.find((t) => t.host.toLowerCase() === host && t.method === input.method && t.port === input.port)
    if (same) throw new Error(input.port === null ? t('network.svc.samePing', { label: same.label, host: input.host }) : t('network.svc.samePort', { label: same.label, host: input.host, port: input.port }))
    const taken = new Set(file.targets.map((t) => t.id))
    const base = slug(input.label)
    let id = base
    for (let n = 2; taken.has(id); n++) id = `${base}-${n}`
    this.save({ ...file, targets: [...file.targets, { id, label: input.label, host: input.host, method: input.method, port: input.port }] })
    return this.snapshot()
  }

  removeTarget(id: string): NetqSnapshot {
    const file = this.load()
    if (!file.targets.some((x) => x.id === id)) throw new Error(t('network.svc.noTarget', { id }))
    if (file.targets.length <= 1) throw new Error(t('network.svc.keepOne'))
    this.save({ ...file, targets: file.targets.filter((t) => t.id !== id) })
    this.monitor.resetTarget(id)
    return this.snapshot()
  }

  restoreDefaultTargets(): NetqSnapshot {
    const file = this.load()
    const defaults = defaultNetqFile().targets
    const keep = file.targets.filter((t) => !defaults.some((d) => d.id === t.id))
    this.save({ ...file, targets: [...defaults, ...keep].slice(0, NETQ_MAX_TARGETS) })
    return this.snapshot()
  }

  setGameServers(gameId: string, servers: NetqGameServer[]): NetqSnapshot {
    if (!this.deps.games().some((g) => g.id === gameId)) throw new Error(t('network.svc.noGame', { id: gameId }))
    if (servers.length > NETQ_MAX_GAME_SERVERS) throw new Error(t('network.svc.maxServers', { max: NETQ_MAX_GAME_SERVERS }))
    const file = this.load()
    const gameServers = Object.fromEntries(Object.entries(file.gameServers).filter(([id]) => id !== gameId))
    if (servers.length > 0) gameServers[gameId] = servers
    // Old samples of this game's slots are about other hosts now.
    for (let n = 0; n < NETQ_MAX_GAME_SERVERS; n++) this.monitor.resetTarget(`game-${gameId}-${n}`)
    this.focusGameId = this.pageSubscribed ? gameId : this.focusGameId
    this.save({ ...file, gameServers })
    return this.snapshot()
  }

  setSettings(settings: NetqSettings): NetqSnapshot {
    const file = this.load()
    this.save({ ...file, settings })
    return this.snapshot()
  }

  /** Games that were deleted no longer need their servers. Called when data.json changes. */
  dropUnknownGames(): void {
    const file = this.load()
    const known = new Set(this.deps.games().map((g) => g.id))
    const kept = Object.entries(file.gameServers).filter(([id]) => known.has(id))
    if (kept.length === Object.keys(file.gameServers).length) return
    this.save({ ...file, gameServers: Object.fromEntries(kept) })
  }

  // ---- DNS benchmark ---------------------------------------------------------

  async runDnsBench(): Promise<DnsBenchResult> {
    const adapters = await this.deps.readAdapters()
    const servers = this.deps.presetServers ?? {
      cloudflare: DNS_PRESETS.cloudflare.servers,
      google: DNS_PRESETS.google.servers,
      quad9: DNS_PRESETS.quad9.servers
    }
    const ispServers =
      this.deps.ispServers ?? [...new Set(adapters.filter((a) => !a.isStatic).flatMap((a) => a.servers))].filter((s) => ipv4Schema.safeParse(s).success)
    const current = this.deps.systemDnsServers().filter((s) => ipv4Schema.safeParse(s.replace(/:\d+$/, '')).success)
    const presets: BenchPresetInput[] = [
      { id: 'cloudflare', label: DNS_PRESETS.cloudflare.label, servers: servers.cloudflare, presetId: 'cloudflare' },
      { id: 'google', label: DNS_PRESETS.google.label, servers: servers.google, presetId: 'google' },
      { id: 'quad9', label: DNS_PRESETS.quad9.label, servers: servers.quad9, presetId: 'quad9' },
      {
        id: 'isp',
        label: t('network.svc.ispLabel'),
        servers: ispServers,
        presetId: 'isp',
        note: t('network.svc.ispNote')
      }
    ]
    const sameSet = (a: string[], b: string[]): boolean => a.length === b.length && [...a].sort().join() === [...b].sort().join()
    if (current.length > 0) {
      const dup = presets.find((p) => sameSet(p.servers, current))
      if (dup) dup.label = t('network.svc.inUse', { label: dup.label })
      else presets.push({ id: 'current', label: t('network.svc.current'), servers: current, presetId: null })
    }
    this.lastBench = await benchmarkDns(presets, this.deps.dnsNames ?? BENCH_NAMES, BENCH_DEFAULT_RUNS, this.deps.bench, this.now())
    this.tell(() => this.deps.onBench?.(this.lastBench as DnsBenchResult)) // blackbox
    return this.lastBench
  }

  // ---- doctor ----------------------------------------------------------------

  async runDoctor(): Promise<NetDoctorReport> {
    const net = this.deps.internetHost ?? DOCTOR_INTERNET_HOST
    const series = async (probe: () => Promise<number | null>): Promise<(number | null)[]> => {
      const out: (number | null)[] = []
      for (let n = 0; n < DOCTOR_PROBES; n++) out.push(await probe())
      return out
    }
    const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

    const gatewayTask = async (): Promise<Pick<DoctorInputs, 'gateway' | 'gatewayError'>> => {
      let address: string | null
      try {
        address = await this.deps.readGateway()
      } catch (e) {
        return { gateway: null, gatewayError: t('network.svc.gatewayRead', { error: errText(e) }) }
      }
      if (address === null) return { gateway: null, gatewayError: null }
      try {
        return { gateway: { address, probes: await series(() => this.deps.icmp(address as string)) }, gatewayError: null }
      } catch (e) {
        return { gateway: null, gatewayError: t('network.svc.gatewayPing', { address, error: errText(e) }) }
      }
    }
    const internetTask = async (): Promise<Pick<DoctorInputs, 'internet' | 'internetError'>> => {
      try {
        return { internet: { host: net.host, probes: await series(() => this.deps.tcp(net.host, net.port)) }, internetError: null }
      } catch (e) {
        return { internet: { host: net.host, probes: [] }, internetError: t('network.svc.internet', { error: errText(e) }) }
      }
    }
    const dnsTask = async (): Promise<DoctorInputs['dns']> => {
      const serversNow = this.deps.systemDnsServers()
      if (serversNow.length === 0) return { servers: [], ok: 0, failed: 0, times: [], error: t('network.svc.noDns') }
      const resolver = this.deps.bench.createResolver(serversNow)
      const times: number[] = []
      let failed = 0
      for (const name of this.deps.dnsNames ?? DOCTOR_DNS_NAMES) {
        const t0 = this.deps.bench.now()
        try {
          await resolver.resolve4(name)
          times.push(this.deps.bench.now() - t0)
        } catch {
          failed++
        }
      }
      return { servers: serversNow, ok: times.length, failed, times, error: null }
    }

    const [g, n, d, h] = await Promise.all([gatewayTask(), internetTask(), dnsTask(), this.deps.https()])
    const monitor = this.monitor.data().map((t) => ({ label: t.label, stats: t.stats, source: t.source }))
    const report = diagnose({ ...g, ...n, dns: d, https: h, monitor, bench: this.lastBench }, this.now())
    this.tell(() => this.deps.onDoctor?.(report)) // blackbox
    return report
  }

  // blackbox: begin
  private tell(fn: () => void): void {
    try {
      fn()
    } catch (err) {
      this.deps.reportError(`PC Black Box (network verdict): ${(err as Error).message}`)
    }
  }
  // blackbox: end
}

/** What the default dependencies read from the system (no fakes). */
export function systemDnsServers(): string[] {
  return dns.getServers()
}
