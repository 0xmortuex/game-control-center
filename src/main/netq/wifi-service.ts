/**
 * The Wi-Fi shield. It owns no timer and no ping probe: the Quality monitor's `update` event (the
 * one measuring loop the app has, which runs only while the Network page is open or a game runs
 * with "monitor while a game runs" on) calls observe(), and at most one read happens per 5 s.
 * Everything it runs is read-only (netsh wlan show ..., powercfg /query). Readings live in memory
 * only; there is no file. Wired or unreadable setups are re-checked once a minute at most.
 */
import {
  WIFI_IDLE_RECHECK_MS,
  WIFI_LIMITS,
  WIFI_MAX_READINGS,
  WIFI_NEIGHBOR_INTERVAL_MS,
  WIFI_POWER_INTERVAL_MS,
  WIFI_READ_INTERVAL_MS,
  congestionScore,
  correlateSpikes,
  recommend,
  rssiFromQuality,
  type WifiCongestion,
  type WifiCorrelation,
  type WifiNeighbor,
  type WifiPowerSaving,
  type WifiReading,
  type WifiRoam,
  type WifiSnapshot,
  type WifiState
} from '../../shared/wifi'
import type { NetqTargetData } from '../../shared/netq'
import { ExecError } from '../exec'
import { WifiParseError, createMasker, parseInterfaces, parseNetworks, type Masker } from './wifi-parse'

export interface WifiDeps {
  /** Output of `netsh wlan show interfaces`. Rejects with ExecError when netsh exits with an error (no wireless adapter, service off). */
  readInterfaces: () => Promise<string>
  /** Output of `netsh wlan show networks mode=bssid`. */
  readNetworks: () => Promise<string>
  /** The power plan's Wi-Fi power saving mode (AC and DC). */
  readPowerSaving: () => Promise<WifiPowerSaving>
  /** The monitor's targets with their samples; the shield picks the one with most answers. */
  targets: () => NetqTargetData[]
  /** True while the page is open or a game demand keeps the monitor running. */
  measuring: () => boolean
  mask?: Masker
  now?: () => number
  reportError: (message: string) => void
}

const MAX_ROAMS = 20

export class WifiShield {
  private readonly mask: Masker
  private readings: WifiReading[] = []
  private roams: WifiRoam[] = []
  private neighbors: WifiNeighbor[] | null = null
  private neighborNote: string | null = null
  private power: WifiPowerSaving | null = null
  private powerNote: string | null = null
  private state: WifiState = 'waiting'
  private message = ''
  private lastRead = 0
  private lastNeighbors = 0
  private lastPower = 0
  private inFlight = false
  private reported = new Set<string>()

  constructor(private readonly deps: WifiDeps) {
    this.mask = deps.mask ?? createMasker()
  }

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  private reportOnce(key: string, message: string): void {
    if (this.reported.has(key)) return
    this.reported.add(key)
    this.deps.reportError(`Wi-Fi shield: ${message}`)
  }

  /** Called on every monitor update; reads at most once per 5 s (once a minute while wired). */
  observe(): void {
    if (this.inFlight) return
    const now = this.now()
    const gap = this.state === 'connected' || this.state === 'waiting' ? WIFI_READ_INTERVAL_MS : WIFI_IDLE_RECHECK_MS
    if (this.lastRead !== 0 && now - this.lastRead < gap) return
    this.lastRead = now
    this.inFlight = true
    this.readOnce(now)
      .catch((err: unknown) => {
        this.state = 'error'
        this.message = `The Wi-Fi reader failed: ${(err as Error).message}`
        this.reportOnce('read', this.message)
      })
      .finally(() => {
        this.inFlight = false
      })
  }

  private async readOnce(now: number): Promise<void> {
    let text: string
    try {
      text = await this.deps.readInterfaces()
    } catch (err) {
      if (err instanceof ExecError && err.exitCode !== null && !err.timedOut) {
        // netsh exits with an error when there is no wireless adapter or the WLAN service is off.
        this.setIdle('wired', 'No Wi-Fi adapter is active on this PC.')
      } else {
        this.state = 'error'
        this.message = `Could not run netsh: ${(err as Error).message}`
        this.reportOnce('netsh', this.message)
      }
      return
    }
    let parsed
    try {
      parsed = parseInterfaces(text, this.mask)
    } catch (err) {
      if (!(err instanceof WifiParseError)) throw err
      this.state = 'unreadable'
      this.message = 'Could not read this on your Windows language: netsh printed the Wi-Fi status in a form this app does not understand, so nothing is guessed.'
      this.readings = []
      this.reportOnce('parse', err.message)
      return
    }
    if (parsed.kind === 'disconnected') {
      this.setIdle('wired', 'The Wi-Fi adapter is not connected to a network right now.')
      return
    }
    const reading: WifiReading = { at: now, ...parsed.reading }
    const prev = this.readings[this.readings.length - 1]
    if (prev && prev.ssidMask !== reading.ssidMask) {
      // A different network: the old readings describe another link.
      this.readings = []
      this.roams = []
      this.neighbors = null
    } else if (prev && prev.bssidMask !== reading.bssidMask) {
      this.roams = [...this.roams, { at: now, fromMask: prev.bssidMask, toMask: reading.bssidMask }].slice(-MAX_ROAMS)
    }
    this.readings = [...this.readings, reading].slice(-WIFI_MAX_READINGS)
    this.state = 'connected'
    this.message = ''
    await this.readSide(now)
  }

  private setIdle(state: 'wired', message: string): void {
    this.state = state
    this.message = message
    this.readings = []
    this.roams = []
    this.neighbors = null
  }

  /** The nearby networks and the power plan are read less often than the link itself. */
  private async readSide(now: number): Promise<void> {
    if (this.lastNeighbors === 0 || now - this.lastNeighbors >= WIFI_NEIGHBOR_INTERVAL_MS) {
      this.lastNeighbors = now
      try {
        this.neighbors = parseNetworks(await this.deps.readNetworks(), this.mask)
        this.neighborNote = null
      } catch (err) {
        this.neighbors = null
        this.neighborNote =
          err instanceof WifiParseError
            ? 'Could not read this on your Windows language: the nearby network list was not understood.'
            : `Could not read the nearby networks: ${(err as Error).message}`
        this.reportOnce('networks', (err as Error).message)
      }
    }
    if (this.lastPower === 0 || now - this.lastPower >= WIFI_POWER_INTERVAL_MS) {
      this.lastPower = now
      try {
        this.power = await this.deps.readPowerSaving()
        this.powerNote = null
      } catch (err) {
        this.power = null
        this.powerNote = `Could not read the Wi-Fi power saving setting: ${(err as Error).message}`
        this.reportOnce('power', (err as Error).message)
      }
    }
  }

  /** The target with the most answered samples, a game's own server first. */
  private bestSamples(): NetqTargetData['samples'] {
    const targets = this.deps.targets().filter((t) => t.stats.received > 0)
    if (targets.length === 0) return []
    const score = (t: NetqTargetData): number => t.stats.received + (t.source === 'game' ? 1000 : 0)
    return [...targets].sort((a, b) => score(b) - score(a))[0]?.samples ?? []
  }

  snapshot(): WifiSnapshot {
    const measuring = this.deps.measuring()
    const current = this.readings[this.readings.length - 1] ?? null
    const empty: WifiCorrelation = { status: 'not-enough-data', readings: 0, spikes: 0, causes: [], text: 'No Wi-Fi link to compare with the ping.' }
    const base = {
      measuring,
      current: null,
      rssiDbm: null,
      trend: null,
      series: [],
      roams: [],
      congestion: null,
      congestionNote: null,
      powerSaving: null,
      powerSavingNote: null,
      correlation: empty,
      recommendations: [],
      limits: WIFI_LIMITS
    }
    if (this.state === 'wired') {
      return { ...base, state: 'wired', headline: 'You are on a wired connection', detail: `${this.message} Nothing is measured here, so the Wi-Fi shield has nothing to report.` }
    }
    if (this.state === 'unreadable') return { ...base, state: 'unreadable', headline: 'Could not read this on your Windows language', detail: this.message }
    if (this.state === 'error') return { ...base, state: 'error', headline: 'The Wi-Fi status could not be read', detail: this.message }
    if (current === null) {
      return {
        ...base,
        state: 'waiting',
        headline: measuring ? 'Reading the Wi-Fi link...' : 'Open this page or start a monitored game to read the Wi-Fi link',
        detail: 'The first reading arrives within a few seconds.'
      }
    }
    const signals = this.readings.map((r) => r.signalPercent)
    const trend = {
      count: signals.length,
      signalMin: Math.min(...signals),
      signalMax: Math.max(...signals),
      signalAvg: Math.round(signals.reduce((a, b) => a + b, 0) / signals.length)
    }
    const congestion: WifiCongestion | null = this.neighbors === null ? null : congestionScore(this.neighbors, current)
    const correlation = correlateSpikes(this.readings, this.bestSamples())
    const recommendations = recommend({ current, trend, congestion, powerSaving: this.power, correlation })
    const quality = trend.signalAvg >= 70 ? 'strong' : trend.signalAvg >= 45 ? 'fair' : 'weak'
    return {
      state: 'connected',
      headline: `Wi-Fi ${quality}: ${current.signalPercent}% on ${current.band ?? '?'} GHz channel ${current.channel}`,
      detail: `Link speed ${current.rxMbps}/${current.txMbps} Mbps (receive/transmit)${current.radio ? `, ${current.radio}` : ''}.`,
      measuring,
      current,
      rssiDbm: rssiFromQuality(current.signalPercent),
      trend,
      series: this.readings.slice(-120).map((r) => ({ at: r.at, signal: r.signalPercent, tx: r.txMbps })),
      roams: [...this.roams],
      congestion,
      congestionNote: this.neighbors === null ? (this.neighborNote ?? 'The nearby networks have not been read yet.') : null,
      powerSaving: this.power,
      powerSavingNote: this.power === null ? (this.powerNote ?? 'Not read yet.') : null,
      correlation,
      recommendations,
      limits: WIFI_LIMITS
    }
  }
}
