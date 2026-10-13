import { describe, expect, it } from 'vitest'
import { computeStats, parsePingOutput, pingOnce, pushSample, type PingSample } from '../src/main/network/ping'
import {
  buildResetDnsScript,
  buildSetDnsScript,
  parseDnsJson,
  presetAction,
  restoreActions,
  type DnsSnapshot
} from '../src/main/network/dns'

describe('parsePingOutput', () => {
  it('reads an English reply', () => {
    const out = 'Pinging 1.1.1.1 with 32 bytes of data:\r\nReply from 1.1.1.1: bytes=32 time=4ms TTL=56\r\n'
    expect(parsePingOutput(out)).toBe(4)
  })
  it('reads "<1ms" as 1', () => {
    expect(parsePingOutput('Reply from 127.0.0.1: bytes=32 time<1ms TTL=128')).toBe(1)
  })
  it('reads a Russian reply, whose unit is "мс" (it used to count every reply as lost)', () => {
    expect(parsePingOutput('Ответ от 1.1.1.1: число байт=32 время=7мс TTL=57')).toBe(7)
  })
  it('reads a Turkish reply', () => {
    expect(parsePingOutput('1.1.1.1 yanıtı: bayt=32 süre=12ms TTL=57')).toBe(12)
  })
  it('returns null for a timeout or unreachable', () => {
    expect(parsePingOutput('Request timed out.')).toBeNull()
    expect(parsePingOutput('Reply from 192.168.1.1: Destination host unreachable.')).toBeNull()
  })
})

describe('pingOnce input validation', () => {
  it('rejects hosts that are not host names before running anything', async () => {
    await expect(pingOnce('1.1.1.1 & calc')).rejects.toThrow()
    await expect(pingOnce('-t')).rejects.toThrow()
  })
})

describe('computeStats', () => {
  const s = (ms: number | null, at = 0): PingSample => ({ at, ms })

  it('computes avg, jitter and loss', () => {
    const st = computeStats([s(10), s(20), s(null), s(14)])
    expect(st.avg).toBeCloseTo(44 / 3)
    expect(st.jitter).toBeCloseTo((10 + 6) / 2)
    expect(st.lossPercent).toBe(25)
    expect(st.min).toBe(10)
    expect(st.max).toBe(20)
    expect(st.last).toBe(14)
  })

  it('handles empty and all-lost buffers', () => {
    expect(computeStats([]).count).toBe(0)
    const lost = computeStats([s(null), s(null)])
    expect(lost.lossPercent).toBe(100)
    expect(lost.avg).toBeNull()
  })

  it('pushSample keeps the newest N', () => {
    let buf: PingSample[] = []
    for (let i = 0; i < 5; i++) buf = pushSample(buf, s(i, i), 3)
    expect(buf.map((x) => x.ms)).toEqual([2, 3, 4])
  })
})

describe('DNS', () => {
  it('parses the PowerShell JSON', () => {
    const rows = parseDnsJson('[{"interfaceIndex":3,"alias":"Ethernet","description":"Realtek","servers":["8.8.8.8","9.9.9.9"],"isStatic":true}]')
    expect(rows[0]?.servers).toEqual(['8.8.8.8', '9.9.9.9'])
    expect(parseDnsJson('')).toEqual([])
    expect(() => parseDnsJson('[{"interfaceIndex":"x"}]')).toThrow()
  })

  it('builds set/reset scripts only from validated values', () => {
    expect(buildSetDnsScript(3, ['1.1.1.1', '1.0.0.1'])).toContain("Set-DnsClientServerAddress -InterfaceIndex 3 -ServerAddresses '1.1.1.1','1.0.0.1'")
    expect(buildResetDnsScript(9)).toContain('-InterfaceIndex 9 -ResetServerAddresses')
    expect(() => buildSetDnsScript(3, ["1.1.1.1'; Remove-Item C:\\ -Recurse; '"])).toThrow()
    expect(() => buildSetDnsScript(-1, ['1.1.1.1'])).toThrow()
    expect(() => buildSetDnsScript(3, [])).toThrow()
  })

  it('maps presets to actions', () => {
    expect(presetAction(3, 'cloudflare')).toEqual({ kind: 'set', interfaceIndex: 3, servers: ['1.1.1.1', '1.0.0.1'] })
    expect(presetAction(3, 'isp')).toEqual({ kind: 'reset', interfaceIndex: 3 })
  })

  it('restores static servers as static and DHCP adapters as automatic', () => {
    const snap: DnsSnapshot = {
      takenAt: '',
      adapters: [
        { interfaceIndex: 3, alias: 'Ethernet', description: '', servers: ['8.8.8.8', '9.9.9.9', 'fe80::1'], isStatic: true },
        { interfaceIndex: 9, alias: 'Wi-Fi', description: '', servers: ['192.168.1.1'], isStatic: false },
        { interfaceIndex: 12, alias: 'v6 only', description: '', servers: ['fe80::1'], isStatic: true }
      ]
    }
    expect(restoreActions(snap)).toEqual([
      { kind: 'set', interfaceIndex: 3, servers: ['8.8.8.8', '9.9.9.9'] },
      { kind: 'reset', interfaceIndex: 9 },
      { kind: 'reset', interfaceIndex: 12 }
    ])
  })
})
