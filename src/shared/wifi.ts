/**
 * Wi-Fi shield: the types the Network page shows, and the pure logic that turns Wi-Fi readings
 * plus the Quality monitor's ping samples into a plain explanation. Nothing here touches the
 * system. Network names (SSID) and access point addresses (BSSID) never get here in clear: the
 * reader replaces them with a short mask first (see src/main/netq/wifi-parse.ts).
 */
import type { PingSample } from './types'
import type { I18n, Translate } from './i18n'

export const WIFI_READ_INTERVAL_MS = 5000
/** The nearby-networks scan is read less often (it is the larger output). */
export const WIFI_NEIGHBOR_INTERVAL_MS = 30_000
/** The Windows power plan setting changes rarely. */
export const WIFI_POWER_INTERVAL_MS = 300_000
/** While the link is wired (or unreadable) the check repeats this slowly, so plugging the cable out is noticed. */
export const WIFI_IDLE_RECHECK_MS = 60_000
/** Readings kept: 30 minutes at one per 5 s. */
export const WIFI_MAX_READINGS = 360
/** Fewer readings than this cannot support a "your spikes line up" statement (2 minutes). */
export const WIFI_MIN_READINGS = 24
/** Fewer lag-spike moments than this are not a pattern. */
export const WIFI_MIN_SPIKES = 3

export type WifiBand = '2.4' | '5' | '6'

/** One read of the connected link. ssidMask/bssidMask are masks, never the real values. */
export interface WifiReading {
  at: number
  ssidMask: string
  bssidMask: string
  band: WifiBand | null
  channel: number
  radio: string | null
  /** Windows' signal quality, 0 to 100. */
  signalPercent: number
  rxMbps: number
  txMbps: number
}

/** One access point seen in the nearby-networks scan (no names, no addresses). */
export interface WifiNeighbor {
  ssidMask: string
  bssidMask: string
  band: WifiBand | null
  channel: number
  signalPercent: number
}

export type CongestionLevel = 'low' | 'moderate' | 'high'
export interface WifiCongestion {
  level: CongestionLevel
  score: number
  /** Other networks' access points on your channel. */
  sameChannel: number
  /** On a channel that overlaps yours (2.4 GHz only). */
  overlapping: number
  /** All other access points seen on your band. */
  onBand: number
}

export interface WifiPowerSaving {
  /** Windows power plan "Wireless Adapter Settings > Power Saving Mode": 0 max performance .. 3 max saving. */
  ac: number
  dc: number
}

export type WifiState = 'waiting' | 'connected' | 'wired' | 'unreadable' | 'error'

export type WifiCauseId = 'signal-drop' | 'roaming' | 'link-rate'
export interface WifiCause {
  id: WifiCauseId
  /** Moments of this kind in the readings. */
  events: number
  /** Lag-spike moments that fell on one of them. */
  lined: number
  text: string
}

export type WifiCorrelationStatus = 'not-enough-data' | 'no-spikes' | 'lines-up' | 'no-link'
export interface WifiCorrelation {
  status: WifiCorrelationStatus
  readings: number
  spikes: number
  causes: WifiCause[]
  text: string
}

export interface WifiRecommendation {
  id: string
  text: string
  /** An existing page of the app that helps; the shield never changes anything itself. */
  link: 'quality' | 'doctor' | null
}

export interface WifiRoam {
  at: number
  fromMask: string
  toMask: string
}

export interface WifiSnapshot {
  state: WifiState
  /** One line for the top of the section. */
  headline: string
  /** Why (wired, unreadable, error) or what is being measured. */
  detail: string
  /** True while the page or a game keeps the reader going. */
  measuring: boolean
  current: WifiReading | null
  /** Approximate dBm from the signal quality (Windows gives a percentage only). */
  rssiDbm: number | null
  trend: { count: number; signalMin: number; signalMax: number; signalAvg: number } | null
  series: { at: number; signal: number; tx: number }[]
  roams: WifiRoam[]
  congestion: WifiCongestion | null
  /** Why the congestion score is missing, when it is. */
  congestionNote: string | null
  powerSaving: WifiPowerSaving | null
  powerSavingNote: string | null
  correlation: WifiCorrelation
  recommendations: WifiRecommendation[]
  /** Words on what Windows does not tell us (channel width, who is on the air). */
  limits: string
}

/** Words on what Windows does not tell us. */
export function wifiLimits(t: Translate): string {
  return t('network.wifi.limits')
}

// ---- small helpers -------------------------------------------------------------

function median(values: readonly number[]): number {
  const s = [...values].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 === 1 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2
}

/** Windows' quality percentage maps to dBm as quality / 2 - 100 (the documented conversion). */
export function rssiFromQuality(percent: number): number {
  return Math.round(percent / 2 - 100)
}

export function bandFromChannel(channel: number): WifiBand | null {
  if (channel >= 1 && channel <= 14) return '2.4'
  if (channel >= 32 && channel <= 177) return '5'
  return null
}

// ---- congestion ----------------------------------------------------------------

/** A neighbour weaker than this is not counted (it barely reaches you). */
const NEIGHBOR_MIN_SIGNAL = 20

/**
 * How crowded your channel is. `own` access points of your own network are not counted.
 * 2.4 GHz channels are 5 MHz apart and a transmission covers about 20 MHz, so channels up to 4
 * apart overlap; 5 and 6 GHz channels are counted only when they are the same channel.
 */
export function congestionScore(neighbors: readonly WifiNeighbor[], own: { band: WifiBand | null; channel: number; ssidMask: string }): WifiCongestion {
  let score = 0
  let sameChannel = 0
  let overlapping = 0
  let onBand = 0
  for (const n of neighbors) {
    if (n.ssidMask === own.ssidMask) continue
    if (n.band !== own.band) continue
    onBand++
    if (n.signalPercent < NEIGHBOR_MIN_SIGNAL) continue
    const weight = n.signalPercent / 100
    const gap = Math.abs(n.channel - own.channel)
    if (gap === 0) {
      sameChannel++
      score += weight
    } else if (own.band === '2.4' && gap <= 4) {
      overlapping++
      score += weight * (1 - gap / 5)
    }
  }
  score = Math.round(score * 100) / 100
  const level: CongestionLevel = score < 1.5 ? 'low' : score < 3.5 ? 'moderate' : 'high'
  return { level, score, sameChannel, overlapping, onBand }
}

// ---- events and correlation ----------------------------------------------------

export const SIGNAL_DROP_POINTS = 15
export const LINK_RATE_DROP_SHARE = 0.5
const BASELINE_READINGS = 6

export interface WifiEvents {
  signalDrop: boolean[]
  roaming: boolean[]
  linkRate: boolean[]
}

/** Per reading: did the signal fall, did the access point change, did the link rate collapse. */
export function wifiEvents(readings: readonly WifiReading[]): WifiEvents {
  const signalDrop: boolean[] = []
  const roaming: boolean[] = []
  const linkRate: boolean[] = []
  readings.forEach((r, i) => {
    const prev = readings.slice(Math.max(0, i - BASELINE_READINGS), i)
    const last = readings[i - 1]
    roaming.push(last !== undefined && last.bssidMask !== r.bssidMask && last.ssidMask === r.ssidMask)
    if (prev.length < 3) {
      signalDrop.push(false)
      linkRate.push(false)
      return
    }
    signalDrop.push(median(prev.map((p) => p.signalPercent)) - r.signalPercent >= SIGNAL_DROP_POINTS)
    const baseTx = median(prev.map((p) => p.txMbps))
    linkRate.push(baseTx > 0 && r.txMbps <= baseTx * LINK_RATE_DROP_SHARE)
  })
  return { signalDrop, roaming, linkRate }
}

/** A sample is a lag spike when it was lost, or took 3x the usual time and at least 40 ms more. */
export function spikeSamples(samples: readonly PingSample[]): PingSample[] {
  const got = samples.filter((s) => s.ms !== null).map((s) => s.ms as number)
  if (got.length < 5) return []
  const usual = median(got)
  const limit = Math.max(usual * 3, usual + 40)
  return samples.filter((s) => s.ms === null || s.ms > limit)
}


/**
 * Do the lag spikes of the chosen ping target line up with Wi-Fi events? The claim is made only when
 * there are enough readings and spikes, at least half the spikes sit on the event, and spikes are at
 * least twice as common during the event as otherwise. Otherwise the answer is "not enough data" or
 * "no link", never a guess.
 */
export function correlateSpikes(readings: readonly WifiReading[], samples: readonly PingSample[], t: Translate): WifiCorrelation {
  const base = { readings: readings.length, spikes: 0, causes: [] as WifiCause[] }
  if (readings.length < WIFI_MIN_READINGS) {
    return {
      ...base,
      status: 'not-enough-data',
      text: t('network.wifi.corr.fewReadings', { readings: readings.length, needed: WIFI_MIN_READINGS, minutes: Math.ceil((WIFI_MIN_READINGS * WIFI_READ_INTERVAL_MS) / 60000) })
    }
  }
  const first = (readings[0] as WifiReading).at - WIFI_READ_INTERVAL_MS / 2
  const last = (readings[readings.length - 1] as WifiReading).at + WIFI_READ_INTERVAL_MS / 2
  const inSpan = samples.filter((s) => s.at >= first && s.at < last)
  const got = inSpan.filter((s) => s.ms !== null).length
  if (got < 10) {
    return { ...base, status: 'not-enough-data', text: t('network.wifi.corr.fewSamples') }
  }
  const spikes = spikeSamples(inSpan)
  // One bucket per reading, centred on it.
  const spiked = readings.map((r) => spikes.some((s) => s.at >= r.at - WIFI_READ_INTERVAL_MS / 2 && s.at < r.at + WIFI_READ_INTERVAL_MS / 2))
  const spikeBuckets = spiked.filter(Boolean).length
  if (spikeBuckets < WIFI_MIN_SPIKES) {
    return { ...base, spikes: spikeBuckets, status: 'no-spikes', text: spikeBuckets === 0 ? t('network.wifi.corr.noSpikes') : t('network.wifi.corr.fewSpikes', { count: spikeBuckets }) }
  }
  const ev = wifiEvents(readings)
  const causes: WifiCause[] = []
  const check = (id: WifiCauseId, flags: boolean[]): void => {
    // An event shows up in the reading after it began, so it may explain this bucket or the one before.
    const on = flags.map((_, i) => flags[i] === true || flags[i + 1] === true)
    const events = flags.filter(Boolean).length
    const onBuckets = on.filter(Boolean).length
    const offBuckets = on.length - onBuckets
    if (events < 2 || onBuckets === 0) return
    const lined = spiked.filter((s, i) => s && on[i] === true).length
    const spikeOff = spiked.filter((s, i) => s && on[i] !== true).length
    const rateOn = lined / onBuckets
    const rateOff = offBuckets === 0 ? 0 : spikeOff / offBuckets
    if (lined / spikeBuckets < 0.5 || lined < 2) return
    if (rateOn < Math.max(2 * rateOff, 0.2)) return
    causes.push({ id, events, lined, text: t(`network.wifi.cause.${id}`, { events, lined, spikes: spikeBuckets }) })
  }
  check('signal-drop', ev.signalDrop)
  check('roaming', ev.roaming)
  check('link-rate', ev.linkRate)
  causes.sort((a, b) => b.lined - a.lined)
  if (causes.length === 0) {
    return { ...base, spikes: spikeBuckets, status: 'no-link', text: t('network.wifi.corr.noLink', { count: spikeBuckets }) }
  }
  return { ...base, spikes: spikeBuckets, causes, status: 'lines-up', text: [t('network.wifi.corr.linesUp'), ...causes.map((c) => c.text)].join(' ') }
}

// ---- recommendations -----------------------------------------------------------

/** Windows' names of the four Wi-Fi power saving modes (as Windows shows them in each language). */
export function powerSavingText(v: number, t: Translate): string {
  return v === 0 || v === 1 || v === 2 || v === 3 ? t(`network.wifi.power.${v}`) : t('network.wifi.power.other', { value: v })
}

export function recommend(
  i: {
  current: WifiReading | null
  trend: { signalAvg: number } | null
  congestion: WifiCongestion | null
  powerSaving: WifiPowerSaving | null
  correlation: WifiCorrelation
  },
  t: Translate
): WifiRecommendation[] {
  const out: WifiRecommendation[] = []
  const has = (id: WifiCauseId): boolean => i.correlation.causes.some((c) => c.id === id)
  if (has('roaming')) {
    out.push({
      id: 'roaming',
      text: t('network.wifi.rec.roaming'),
      link: 'quality'
    })
  }
  if (has('signal-drop') || (i.trend !== null && i.trend.signalAvg <= 40)) {
    out.push({
      id: 'signal',
      text: t('network.wifi.rec.signal'),
      link: 'quality'
    })
  }
  if (i.congestion && i.congestion.level !== 'low') {
    const ghz = i.current?.band === '2.4'
    out.push({
      id: 'congestion',
      text: t(i.congestion.level === 'high' ? (ghz ? 'network.wifi.rec.crowded24' : 'network.wifi.rec.crowded') : ghz ? 'network.wifi.rec.busy24' : 'network.wifi.rec.busy', {
        count: i.congestion.sameChannel,
        overlapping: i.congestion.overlapping
      }),
      link: null
    })
  }
  if (i.current?.band === '2.4' && !out.some((r) => r.id === 'congestion')) {
    out.push({ id: 'band', text: t('network.wifi.rec.band'), link: null })
  }
  if (i.powerSaving && (i.powerSaving.ac > 0 || i.powerSaving.dc > 0)) {
    out.push({
      id: 'power',
      text: t('network.wifi.rec.power', { ac: powerSavingText(i.powerSaving.ac, t), dc: powerSavingText(i.powerSaving.dc, t) }),
      link: null
    })
  }
  return out
}

/** Plain-text summary with masked names only; safe to copy or export. */
export function wifiSummaryText(s: WifiSnapshot, l: Pick<I18n, 't' | 'fmt'>): string {
  const { t, fmt } = l
  const lines = [s.headline, s.detail]
  if (s.current) {
    const c = s.current
    lines.push(
      t('network.wifi.sum.link', {
        ssid: c.ssidMask,
        bssid: c.bssidMask,
        band: c.band ?? '?',
        channel: c.channel,
        signal: fmt.percent(c.signalPercent),
        dbm: String(s.rssiDbm),
        rx: fmt.number(c.rxMbps),
        tx: fmt.number(c.txMbps)
      })
    )
  }
  if (s.congestion) lines.push(t('network.wifi.sum.crowding', { level: t(`network.wifi.sum.level.${s.congestion.level}`), score: fmt.number(s.congestion.score) }))
  lines.push(s.correlation.text)
  return lines.join('\n')
}
