import { describe, expect, it } from 'vitest'
import { ExecError } from '../src/main/exec'
import { WifiParseError, createMasker, parseInterfaces, parseNetworks } from '../src/main/netq/wifi-parse'
import { WifiShield, type WifiDeps } from '../src/main/netq/wifi-service'
import type { NetqTargetData } from '../src/shared/netq'
import {
  WIFI_IDLE_RECHECK_MS,
  WIFI_READ_INTERVAL_MS,
  congestionScore,
  correlateSpikes,
  rssiFromQuality,
  spikeSamples,
  wifiEvents,
  wifiSummaryText,
  type WifiNeighbor,
  type WifiReading
} from '../src/shared/wifi'
import type { PingSample } from '../src/shared/types'
import { i18nFor } from '../src/shared/i18n'

const en = i18nFor('en')

const EN = `There is 1 interface on the system: 

    Name                   : Wi-Fi
    Description            : Intel(R) Wi-Fi 6 AX201 160MHz
    GUID                   : 11111111-2222-3333-4444-555555555555
    Physical address       : aa:bb:cc:dd:ee:ff
    Interface type         : Primary
    State                  : connected
    SSID                   : HomeNet-Secret
    BSSID                  : 11:22:33:44:55:66
    Network type           : Infrastructure
    Radio type             : 802.11ax
    Authentication         : WPA2-Personal
    Cipher                 : CCMP
    Connection mode        : Auto Connect
    Band                   : 5 GHz
    Channel                : 44
    Receive rate (Mbps)    : 866.7
    Transmit rate (Mbps)   : 780
    Signal                 : 91%
    Profile                : HomeNet-Secret
`

const TR = `Sistemde 1 arabirim var: 

    Ad                     : Wi-Fi
    Açıklama               : Intel(R) Wi-Fi 6 AX201
    GUID                   : 11111111-2222-3333-4444-555555555555
    Fiziksel adres         : aa:bb:cc:dd:ee:ff
    Arabirim türü          : Birincil
    Durum                  : bağlandı
    SSID                   : EvAgi
    BSSID                  : 11:22:33:44:55:77
    Ağ türü                : Altyapı
    Radyo türü             : 802.11n
    Kimlik doğrulaması     : WPA2-Kişisel
    Şifre                  : CCMP
    Bağlantı modu          : Otomatik Bağlan
    Bant                   : 2,4 GHz
    Kanal                  : 6
    Alma hızı (Mbps)       : 144,4
    İletim hızı (Mbps)     : 130
    Sinyal                 : %72
    Profil                 : EvAgi
`

const DISCONNECTED = `There is 1 interface on the system: 

    Name                   : Wi-Fi
    Description            : Intel(R) Wi-Fi 6 AX201 160MHz
    GUID                   : 11111111-2222-3333-4444-555555555555
    Physical address       : aa:bb:cc:dd:ee:ff
    Interface type         : Primary
    State                  : disconnected
    Radio status           : Hardware On
                             Software On
    Hosted network status  : Not available
`

const NO_ADAPTER = 'The Wireless AutoConfig Service (wlansvc) is not running.\n'
const GARBLED = 'Name \u0000 : \nxx yy zz\n:::: Signal ???\n    a : b\n    c : d\n'

const NETWORKS_EN = `Interface name : Wi-Fi 
There are 4 networks currently visible. 

SSID 1 : HomeNet-Secret
    Network type            : Infrastructure
    Authentication          : WPA2-Personal
    Encryption              : CCMP 
    BSSID 1                 : 11:22:33:44:55:66
         Signal             : 91%  
         Radio type         : 802.11ax
         Band               : 5 GHz  
         Channel            : 44 
         Basic rates (Mbps) : 6 12 24
         Other rates (Mbps) : 9 18 36 48 54

SSID 2 : Neighbor-A
    Network type            : Infrastructure
    BSSID 1                 : aa:00:00:00:00:01
         Signal             : 80%  
         Radio type         : 802.11n
         Band               : 5 GHz  
         Channel            : 44 
    BSSID 2                 : aa:00:00:00:00:02
         Signal             : 60%  
         Band               : 5 GHz  
         Channel            : 100 

SSID 3 : 
    Network type            : Infrastructure
    BSSID 1                 : bb:00:00:00:00:03
         Signal             : 50%  
         Band               : 2.4 GHz  
         Channel            : 6 
`

const mask = createMasker('test-salt')

function reading(over: Partial<WifiReading> & { at: number }): WifiReading {
  return { ssidMask: 'w-home', bssidMask: 'w-ap1', band: '5', channel: 44, radio: '802.11ax', signalPercent: 90, rxMbps: 800, txMbps: 800, ...over }
}

describe('parseInterfaces', () => {
  it('reads an English connected adapter', () => {
    const r = parseInterfaces(EN, mask)
    expect(r.kind).toBe('connected')
    if (r.kind !== 'connected') return
    expect(r.reading).toMatchObject({ band: '5', channel: 44, signalPercent: 91, rxMbps: 866.7, txMbps: 780, radio: '802.11ax' })
  })

  it('reads a Turkish adapter: %72, 2,4 GHz, comma decimals', () => {
    const r = parseInterfaces(TR, mask)
    expect(r.kind).toBe('connected')
    if (r.kind !== 'connected') return
    expect(r.reading).toMatchObject({ band: '2.4', channel: 6, signalPercent: 72, rxMbps: 144.4, txMbps: 130 })
  })

  it('says disconnected for an adapter with no link', () => {
    expect(parseInterfaces(DISCONNECTED, mask)).toEqual({ kind: 'disconnected' })
  })

  it('throws on garbled output and on the no-adapter message, never a number', () => {
    expect(() => parseInterfaces(GARBLED, mask)).toThrow(WifiParseError)
    expect(() => parseInterfaces(NO_ADAPTER, mask)).toThrow(WifiParseError)
    expect(() => parseInterfaces('', mask)).toThrow(WifiParseError)
  })

  it('throws when the rate lines are not in the usual order', () => {
    const bad = EN.replace('    Channel                : 44\n', '')
    expect(() => parseInterfaces(bad, mask)).toThrow(WifiParseError)
  })

  it('never returns the network name or the access point address', () => {
    const json = JSON.stringify(parseInterfaces(EN, mask))
    expect(json).not.toMatch(/HomeNet|11:22:33|aa:bb:cc/i)
    expect(JSON.stringify(parseInterfaces(TR, mask))).not.toMatch(/EvAgi|11:22:33/i)
  })
})

describe('masking', () => {
  it('is stable inside a run, differs between salts, and hides the input', () => {
    const a = createMasker('s1')
    const b = createMasker('s2')
    expect(a('HomeNet')).toBe(a('homenet '))
    expect(a('HomeNet')).not.toBe(b('HomeNet'))
    expect(a('HomeNet')).not.toContain('Home')
    expect(a('11:22:33:44:55:66')).toMatch(/^w-[0-9a-f]{6}$/)
  })

  it('keeps names and addresses out of the exported summary', () => {
    const s = new WifiShield({
      readInterfaces: async () => EN,
      readNetworks: async () => NETWORKS_EN,
      readPowerSaving: async () => ({ ac: 2, dc: 3 }),
      targets: () => [],
      measuring: () => true,
      mask,
      now: () => 1000,
      reportError: () => undefined
    })
    s.observe()
    return new Promise<void>((resolve) =>
      setTimeout(() => {
        const text = wifiSummaryText(s.snapshot(), en) + JSON.stringify(s.snapshot())
        expect(text).not.toMatch(/HomeNet|Neighbor|11:22:33|aa:00|bb:00|aa:bb:cc/i)
        resolve()
      }, 20)
    )
  })
})

describe('parseNetworks', () => {
  it('reads every access point and masks the names', () => {
    const n = parseNetworks(NETWORKS_EN, mask)
    expect(n).toHaveLength(4)
    expect(n.map((x) => [x.band, x.channel, x.signalPercent])).toEqual([
      ['5', 44, 91],
      ['5', 44, 80],
      ['5', 100, 60],
      ['2.4', 6, 50]
    ])
    expect(n[0]?.ssidMask).toBe(n[0]?.ssidMask)
    expect(n[1]?.ssidMask).toBe(n[2]?.ssidMask)
    expect(JSON.stringify(n)).not.toMatch(/Neighbor|HomeNet|aa:00/)
  })

  it('returns an empty list when nothing is in range, and throws on unreadable entries', () => {
    expect(parseNetworks('There are 0 networks currently visible.\n', mask)).toEqual([])
    expect(() => parseNetworks('SSID 1 : x\n    BSSID 1 : aa:00:00:00:00:09\n      foo : bar\n', mask)).toThrow(WifiParseError)
  })
})

describe('congestionScore', () => {
  const own = { band: '5' as const, channel: 44, ssidMask: 'w-home' }
  const n = (over: Partial<WifiNeighbor>): WifiNeighbor => ({ ssidMask: 'w-x', bssidMask: 'w-b', band: '5', channel: 44, signalPercent: 80, ...over })

  it('does not count your own network or other bands', () => {
    const c = congestionScore([n({ ssidMask: 'w-home' }), n({ band: '2.4' })], own)
    expect(c).toMatchObject({ level: 'low', score: 0, sameChannel: 0 })
  })

  it('counts the same channel and, on 2.4 GHz only, overlapping channels', () => {
    const five = congestionScore([n({}), n({ channel: 48 })], own)
    expect(five.sameChannel).toBe(1)
    expect(five.overlapping).toBe(0)
    const two = congestionScore([n({ band: '2.4', channel: 7 }), n({ band: '2.4', channel: 6 }), n({ band: '2.4', channel: 11 })], { band: '2.4', channel: 6, ssidMask: 'w-home' })
    expect(two.sameChannel).toBe(1)
    expect(two.overlapping).toBe(1)
  })

  it('rates a pile of strong networks as high', () => {
    const many = Array.from({ length: 5 }, () => n({ signalPercent: 90 }))
    expect(congestionScore(many, own).level).toBe('high')
  })
})

describe('events and correlation', () => {
  const steady = (count: number): WifiReading[] => Array.from({ length: count }, (_, i) => reading({ at: 100_000 + i * WIFI_READ_INTERVAL_MS }))

  /** One answered sample per second at 20 ms, with extra 400 ms samples at the given reading indexes. */
  function pings(rs: WifiReading[], spikeAt: number[]): PingSample[] {
    const out: PingSample[] = []
    const start = (rs[0] as WifiReading).at - 2500
    const end = (rs[rs.length - 1] as WifiReading).at + 2500
    for (let t = start; t < end; t += 1000) out.push({ at: t, ms: 20 })
    for (const i of spikeAt) out.push({ at: (rs[i] as WifiReading).at, ms: 400 })
    return out.sort((a, b) => a.at - b.at)
  }

  it('spike samples are lost ones and ones far above the usual', () => {
    const s: PingSample[] = [...Array.from({ length: 10 }, (_, i) => ({ at: i, ms: 20 })), { at: 11, ms: null }, { at: 12, ms: 300 }, { at: 13, ms: 35 }]
    expect(spikeSamples(s).map((x) => x.at)).toEqual([11, 12])
  })

  it('flags signal drops, roaming and link rate collapses', () => {
    const rs = steady(12)
    rs[8] = { ...(rs[8] as WifiReading), signalPercent: 60 }
    rs[9] = { ...(rs[9] as WifiReading), bssidMask: 'w-ap2' }
    rs[10] = { ...(rs[10] as WifiReading), bssidMask: 'w-ap2', txMbps: 100 }
    const ev = wifiEvents(rs)
    expect(ev.signalDrop[8]).toBe(true)
    expect(ev.roaming[9]).toBe(true)
    expect(ev.linkRate[10]).toBe(true)
    expect(ev.roaming.filter(Boolean)).toHaveLength(2) // there and back
  })

  it('says not enough data with few readings', () => {
    const rs = steady(5)
    expect(correlateSpikes(rs, pings(rs, [1, 2, 3]), en.t).status).toBe('not-enough-data')
  })

  it('says there is nothing to explain without spikes', () => {
    const rs = steady(40)
    expect(correlateSpikes(rs, pings(rs, []), en.t).status).toBe('no-spikes')
  })

  it('links spikes to signal drops when they line up', () => {
    const rs = steady(60)
    const drops = [10, 20, 30, 40, 50]
    for (const i of drops) rs[i] = { ...(rs[i] as WifiReading), signalPercent: 55 }
    const c = correlateSpikes(rs, pings(rs, drops), en.t)
    expect(c.status).toBe('lines-up')
    expect(c.causes[0]).toMatchObject({ id: 'signal-drop' })
    expect(c.text).toContain('line up')
  })

  it('links spikes to roaming', () => {
    const rs = steady(60)
    const at = [12, 24, 36, 48]
    let ap = 1
    for (let i = 0; i < rs.length; i++) {
      if (at.includes(i)) ap = ap === 1 ? 2 : 1
      rs[i] = { ...(rs[i] as WifiReading), bssidMask: `w-ap${ap}` }
    }
    const c = correlateSpikes(rs, pings(rs, at), en.t)
    expect(c.causes.map((x) => x.id)).toContain('roaming')
  })

  it('does not claim a link when the spikes are elsewhere', () => {
    const rs = steady(60)
    for (const i of [10, 30]) rs[i] = { ...(rs[i] as WifiReading), signalPercent: 55 }
    const c = correlateSpikes(rs, pings(rs, [4, 16, 22, 40, 46, 55]), en.t)
    expect(c.status).toBe('no-link')
    expect(c.causes).toEqual([])
  })
})

describe('WifiShield service', () => {
  function make(over: Partial<WifiDeps> & { interfaces?: () => Promise<string> } = {}) {
    const clock = { t: 10_000 }
    const calls = { interfaces: 0, networks: 0, power: 0 }
    const errors: string[] = []
    const targets: NetqTargetData[] = []
    const deps: WifiDeps = {
      readInterfaces: async () => {
        calls.interfaces++
        return (over.interfaces ?? (async () => EN))()
      },
      readNetworks: async () => {
        calls.networks++
        return NETWORKS_EN
      },
      readPowerSaving: async () => {
        calls.power++
        return { ac: 2, dc: 0 }
      },
      targets: () => targets,
      measuring: () => true,
      mask,
      now: () => clock.t,
      reportError: (m) => errors.push(m),
      ...over
    }
    return { shield: new WifiShield(deps), clock, calls, errors }
  }
  const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 15))

  it('reads at most once per 5 seconds and reads the side data rarely', async () => {
    const { shield, clock, calls } = make()
    shield.observe()
    shield.observe()
    shield.observe()
    await settle()
    expect(calls.interfaces).toBe(1)
    clock.t += 1000
    shield.observe()
    await settle()
    expect(calls.interfaces).toBe(1)
    clock.t += WIFI_READ_INTERVAL_MS
    shield.observe()
    await settle()
    expect(calls.interfaces).toBe(2)
    expect(calls.networks).toBe(1)
    expect(calls.power).toBe(1)
    const snap = shield.snapshot()
    expect(snap.state).toBe('connected')
    expect(snap.current?.channel).toBe(44)
    expect(snap.rssiDbm).toBe(rssiFromQuality(91))
    expect(snap.congestion?.sameChannel).toBe(1)
    expect(snap.powerSaving).toEqual({ ac: 2, dc: 0 })
    expect(snap.recommendations.some((r) => r.id === 'power')).toBe(true)
    expect(snap.correlation.status).toBe('not-enough-data')
  })

  it('on a wired connection says so, measures nothing and re-checks only once a minute', async () => {
    const err = new ExecError('netsh failed', 1, NO_ADAPTER, '')
    const { shield, clock, calls } = make({
      interfaces: async () => {
        throw err
      }
    })
    shield.observe()
    await settle()
    const snap = shield.snapshot()
    expect(snap.state).toBe('wired')
    expect(snap.headline).toBe('You are on a wired connection')
    expect(snap.current).toBeNull()
    expect(snap.recommendations).toEqual([])
    expect(calls.networks + calls.power).toBe(0)
    clock.t += 10_000
    shield.observe()
    await settle()
    expect(calls.interfaces).toBe(1)
    clock.t += WIFI_IDLE_RECHECK_MS
    shield.observe()
    await settle()
    expect(calls.interfaces).toBe(2)
  })

  it('says it could not read the language instead of guessing, and reports once', async () => {
    const { shield, errors } = make({ interfaces: async () => GARBLED })
    shield.observe()
    await settle()
    const snap = shield.snapshot()
    expect(snap.state).toBe('unreadable')
    expect(snap.headline).toBe('Could not read this on your Windows language')
    expect(snap.current).toBeNull()
    expect(errors).toHaveLength(1)
  })

  it('treats a netsh that cannot start as an error, not as wired', async () => {
    const { shield, errors } = make({
      interfaces: async () => {
        throw new ExecError('spawn netsh ENOENT', null, '', '')
      }
    })
    shield.observe()
    await settle()
    expect(shield.snapshot().state).toBe('error')
    expect(errors).toHaveLength(1)
  })

  it('counts an access point change as a roam and drops history when the network changes', async () => {
    const outputs = [EN, EN.replace('11:22:33:44:55:66', '11:22:33:44:55:99'), TR]
    let n = 0
    const { shield, clock } = make({ interfaces: async () => outputs[n++] as string })
    for (let i = 0; i < 3; i++) {
      shield.observe()
      await settle()
      if (i === 1) expect(shield.snapshot().roams).toHaveLength(1)
      clock.t += WIFI_READ_INTERVAL_MS
    }
    const snap = shield.snapshot()
    expect(snap.roams).toHaveLength(0)
    expect(snap.trend?.count).toBe(1)
    expect(snap.current?.band).toBe('2.4')
  })
})
