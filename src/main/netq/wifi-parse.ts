/**
 * Readers for `netsh wlan show interfaces` and `netsh wlan show networks mode=bssid`.
 *
 * netsh prints its labels in the Windows display language, so nothing here relies on a label. The
 * parser relies on structure instead: values shaped like "84%", "5 GHz", "802.11ac" and a MAC
 * address, and the fixed order Windows prints the lines in (channel, receive rate, transmit rate,
 * signal). A text that does not have that shape raises WifiParseError; it never becomes made-up
 * numbers. Network names and access point addresses are replaced by a short mask right here, so
 * nothing downstream (the snapshot, the page, an export) ever holds them.
 */
import crypto from 'node:crypto'
import { bandFromChannel, type WifiBand, type WifiNeighbor, type WifiReading } from '../../shared/wifi'

export class WifiParseError extends Error {
  override name = 'WifiParseError'
}

export type Masker = (value: string) => string

/** A masker whose masks differ in every run (random salt) and cannot be turned back into the value. */
export function createMasker(salt: string = crypto.randomBytes(16).toString('hex')): Masker {
  return (value) => `w-${crypto.createHash('sha256').update(`${salt}\n${value.trim().toLowerCase()}`).digest('hex').slice(0, 6)}`
}

const MAC = /^[0-9a-f]{2}([:-][0-9a-f]{2}){5}$/i
/** "84%" (most languages) or "%84" (Turkish). */
const PERCENT = /^(?:(\d{1,3})\s?%|%\s?(\d{1,3}))$/
/** "2.4 GHz" or "2,4 GHz" (comma decimal languages). */
const BAND = /^(2[.,]4|5|6)\s?GHz$/i

function percentOf(v: string): number | null {
  const m = PERCENT.exec(v)
  return m ? Number((m[1] ?? m[2]) as string) : null
}
const RADIO = /^802\.11[a-z]{1,3}(?:\s?\/\s?[a-z]+)*$/i
const NUMBER = /^\d+(?:[.,]\d+)?$/
const INTEGER = /^\d{1,3}$/

interface Kv {
  key: string
  value: string
}

function pairs(lines: readonly string[]): Kv[] {
  const out: Kv[] = []
  for (const line of lines) {
    const m = /^\s*([^:]+?)\s*:\s*(\S.*?)\s*$/.exec(line)
    if (m) out.push({ key: m[1] as string, value: m[2] as string })
  }
  return out
}

function bandOf(v: string): WifiBand | null {
  const m = BAND.exec(v)
  return m ? ((m[1] as string).replace(',', '.') as WifiBand) : null
}

export type InterfacesResult = { kind: 'connected'; reading: Omit<WifiReading, 'at'> } | { kind: 'disconnected' }

/**
 * `netsh wlan show interfaces`. One block per wireless adapter. The first connected one is used; a
 * block with no signal percentage and no access point address is a disconnected adapter.
 */
export function parseInterfaces(text: string, mask: Masker): InterfacesResult {
  const blocks = text.split(/\r?\n\s*\r?\n/).map((b) => pairs(b.split(/\r?\n/)))
  const adapters = blocks.filter((b) => b.length >= 5)
  if (adapters.length === 0) throw new WifiParseError('The output of netsh wlan show interfaces has no adapter block that could be read.')
  let sawBlockWithoutLink = false
  for (const kv of adapters) {
    const signalAt = kv.map((p) => percentOf(p.value) !== null).lastIndexOf(true)
    const macs = kv.filter((p) => MAC.test(p.value))
    if (signalAt < 0 || macs.length < 2) {
      sawBlockWithoutLink = true
      continue
    }
    const get = (offset: number): Kv | undefined => kv[signalAt - offset]
    const tx = get(1)
    const rx = get(2)
    const ch = get(3)
    if (!tx || !rx || !ch || !NUMBER.test(tx.value) || !NUMBER.test(rx.value) || !INTEGER.test(ch.value)) {
      throw new WifiParseError('The connected adapter block does not have the channel and link rate lines in the usual order.')
    }
    const signal = percentOf((kv[signalAt] as Kv).value) as number
    if (signal > 100) throw new WifiParseError(`The signal reads ${signal}%, which is not a quality percentage.`)
    const channel = Number(ch.value)
    const bssid = (macs[macs.length - 1] as Kv).value
    const ssidKv = kv.find((p) => /^ssid$/i.test(p.key))
    // Fallback when the label is not "SSID": the line that precedes the access point address.
    const bssidAt = kv.lastIndexOf(macs[macs.length - 1] as Kv)
    const ssid = ssidKv?.value ?? kv[bssidAt - 1]?.value
    if (ssid === undefined) throw new WifiParseError('The network name line is missing in the connected adapter block.')
    const bandLine = get(4)
    const band = (bandLine ? bandOf(bandLine.value) : null) ?? bandFromChannel(channel)
    const radio = kv.find((p) => RADIO.test(p.value))?.value ?? null
    return {
      kind: 'connected',
      reading: {
        ssidMask: mask(ssid),
        bssidMask: mask(bssid),
        band,
        channel,
        radio,
        signalPercent: signal,
        rxMbps: Number(rx.value.replace(',', '.')),
        txMbps: Number(tx.value.replace(',', '.'))
      }
    }
  }
  if (sawBlockWithoutLink) return { kind: 'disconnected' }
  throw new WifiParseError('No adapter block could be read.')
}

/** Channel labels in the languages we know; used only when the band line is missing. */
const CHANNEL_KEY = /^(channel|kanal|canal|kan[aá]l|canale|kanaal|канал)$/i

/**
 * `netsh wlan show networks mode=bssid`. A text with no access point lines gives an empty list (no
 * networks in range is a valid answer); access point entries that cannot be read raise.
 */
export function parseNetworks(text: string, mask: Masker): WifiNeighbor[] {
  const out: WifiNeighbor[] = []
  let ssid: string | null = null
  let cur: { bssid: string; signal: number | null; band: WifiBand | null; channel: number | null; afterBand: boolean } | null = null
  let headers = 0
  const close = (): void => {
    if (!cur) return
    if (cur.signal === null || cur.channel === null) throw new WifiParseError('An access point entry in netsh wlan show networks has no signal or no channel.')
    out.push({
      ssidMask: mask(ssid ?? ''),
      bssidMask: mask(cur.bssid),
      band: cur.band ?? bandFromChannel(cur.channel),
      channel: cur.channel,
      signalPercent: cur.signal
    })
    cur = null
  }
  for (const line of text.split(/\r?\n/)) {
    const ssidHead = /^\s*SSID\s+\d+\s*:\s*(.*?)\s*$/.exec(line)
    if (ssidHead) {
      close()
      ssid = ssidHead[1] as string
      continue
    }
    const head = /^\s*BSSID\s+\d+\s*:\s*(\S+)\s*$/i.exec(line)
    if (head && MAC.test(head[1] as string)) {
      close()
      headers++
      cur = { bssid: head[1] as string, signal: null, band: null, channel: null, afterBand: false }
      continue
    }
    if (!cur) continue
    const m = /^\s*([^:]+?)\s*:\s*(\S.*?)\s*$/.exec(line)
    if (!m) continue
    const key = m[1] as string
    const value = m[2] as string
    const pct = percentOf(value)
    if (pct !== null && cur.signal === null) {
      cur.signal = pct
      continue
    }
    const b = bandOf(value)
    if (b) {
      cur.band = b
      cur.afterBand = true
      continue
    }
    if (INTEGER.test(value) && (cur.afterBand || CHANNEL_KEY.test(key)) && cur.channel === null) {
      cur.channel = Number(value)
      cur.afterBand = false
    }
  }
  close()
  if (headers > 0 && out.length === 0) throw new WifiParseError('No access point entry in netsh wlan show networks could be read.')
  return out
}
