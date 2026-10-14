import { describe, expect, it } from 'vitest'
import {
  RouteParseError,
  assignZones,
  buildPathpingResult,
  buildTracertResult,
  classifyAddress,
  parsePathping,
  parseTracert
} from '../src/main/netq/route'

const ENGLISH = [
  'Tracing route to one.one.one.one [1.1.1.1]',
  'over a maximum of 20 hops:',
  '',
  '  1    <1 ms    <1 ms    <1 ms  192.168.1.1',
  '  2     8 ms     7 ms     9 ms  100.64.0.1',
  '  3     *        *        *     Request timed out.',
  '  4    12 ms    11 ms    13 ms  203.0.113.9',
  '  5    14 ms    13 ms    14 ms  1.1.1.1',
  '',
  'Trace complete.'
].join('\r\n')

const GERMAN = [
  'Routenverfolgung zu one.one.one.one [1.1.1.1]',
  'über maximal 20 Hops:',
  '',
  '  1    <1 ms    <1 ms    <1 ms  192.168.178.1',
  '  2     *        *        *     Zeitüberschreitung der Anforderung.',
  '  3    11 ms    10 ms    12 ms  62.155.1.1',
  '  4    14 ms    13 ms    15 ms  1.1.1.1',
  '',
  'Ablaufverfolgung beendet.'
].join('\r\n')

const RUSSIAN = [
  'Трассировка маршрута к one.one.one.one [1.1.1.1]',
  'с максимальным числом прыжков 20:',
  '',
  '  1    <1 мс    <1 мс    <1 мс  192.168.0.1',
  '  2     5 мс     6 мс     5 мс  10.20.0.1',
  '  3     *        *        *     Превышен интервал ожидания для запроса.',
  '  4    20 мс    21 мс    19 мс  1.1.1.1',
  '',
  'Трассировка завершена.'
].join('\r\n')

describe('parseTracert', () => {
  it('reads an English table: hops, answers, timeouts and the destination', () => {
    const p = parseTracert(ENGLISH)
    expect(p.destination).toBe('1.1.1.1')
    expect(p.hops.map((h) => h.hop)).toEqual([1, 2, 3, 4, 5])
    expect(p.hops[0]).toEqual({ hop: 1, address: '192.168.1.1', rtts: [1, 1, 1] })
    expect(p.hops[2]).toEqual({ hop: 3, address: null, rtts: [null, null, null] })
    expect(p.hops[4]?.rtts).toEqual([14, 13, 14])
  })

  it('reads German and Russian tables (different words, same digits)', () => {
    const de = parseTracert(GERMAN)
    expect(de.destination).toBe('1.1.1.1')
    expect(de.hops.map((h) => h.address)).toEqual(['192.168.178.1', null, '62.155.1.1', '1.1.1.1'])
    const ru = parseTracert(RUSSIAN)
    expect(ru.hops.map((h) => h.address)).toEqual(['192.168.0.1', '10.20.0.1', null, '1.1.1.1'])
    expect(ru.hops[3]?.rtts).toEqual([20, 21, 19])
  })

  it('reads a partly lost hop and an IPv6 hop', () => {
    const p = parseTracert(['Tracing route to 2001:db8::1 over a maximum of 20 hops', '', '  1     2 ms     *        3 ms  fe80::1', '  2    10 ms    11 ms    10 ms  2001:db8::1'].join('\n'))
    expect(p.destination).toBe('2001:db8::1')
    expect(p.hops[0]).toEqual({ hop: 1, address: 'fe80::1', rtts: [2, null, 3] })
  })

  it('raises on text that has no hop table', () => {
    expect(() => parseTracert('hello world\nnothing here')).toThrow(RouteParseError)
    expect(() => parseTracert('')).toThrow(/no hop table/)
    expect(() => parseTracert('Unable to resolve target system name nope.invalid.')).toThrow(/Unable to resolve/)
  })

  it('raises, rather than guessing, when a line inside the table cannot be read', () => {
    const broken = ['Tracing route to 1.1.1.1', '  1    <1 ms    <1 ms    <1 ms  192.168.1.1', '  2   abc   def   ghi   10.0.0.1'].join('\n')
    expect(() => parseTracert(broken)).toThrow(/could not be read/)
    const outOfOrder = ['Tracing route to 1.1.1.1', '  1    1 ms    1 ms    1 ms  192.168.1.1', '  3    1 ms    1 ms    1 ms  10.0.0.1'].join('\n')
    expect(() => parseTracert(outOfOrder)).toThrow(/not in order/)
    const noAddress = ['Tracing route to 1.1.1.1', '  1    1 ms    1 ms    1 ms  somewhere'].join('\n')
    expect(() => parseTracert(noAddress)).toThrow(/no address/)
  })
})

function pathping(rows: { hop: number; rtt: number | null; lost: number; sent: number; node: number; addr: string }[], dest = '1.1.1.1', lang: 'en' | 'ru' = 'en'): string {
  const unit = lang === 'ru' ? 'мс' : 'ms'
  const lines = [
    `Tracing route to ${dest} over a maximum of 15 hops`,
    '',
    '  0  192.168.1.50',
    ...rows.map((r) => `  ${r.hop}  ${r.addr}`),
    '',
    'Computing statistics for 100 seconds...',
    '            Source to Here   This Node/Link',
    'Hop  RTT    Lost/Sent = Pct  Lost/Sent = Pct  Address',
    '  0                                           192.168.1.50',
    '                                0/ 100 =  0%   |'
  ]
  for (const r of rows) {
    const pct = Math.round((r.lost / r.sent) * 100)
    lines.push(`  ${r.hop}  ${r.rtt === null ? '---' : `${String(r.rtt).padStart(4)}${unit}`}   ${String(r.lost).padStart(3)}/${String(r.sent).padStart(4)} =${String(pct).padStart(3)}%   ${String(r.node).padStart(3)}/${String(r.sent).padStart(4)} =${String(r.node).padStart(3)}%  ${r.addr}`)
    lines.push('                                0/ 100 =  0%   |')
  }
  lines.push('', 'Trace complete.')
  return lines.join('\r\n')
}

describe('parsePathping', () => {
  it('reads the statistics table and ignores the trace phase and the | lines', () => {
    const text = pathping([
      { hop: 1, rtt: 1, lost: 0, sent: 100, node: 0, addr: '192.168.1.1' },
      { hop: 2, rtt: null, lost: 100, sent: 100, node: 100, addr: '10.1.1.1' },
      { hop: 3, rtt: 15, lost: 2, sent: 100, node: 2, addr: '1.1.1.1' }
    ])
    const p = parsePathping(text)
    expect(p.destination).toBe('1.1.1.1')
    expect(p.hops).toHaveLength(3)
    expect(p.hops[1]).toMatchObject({ hop: 2, address: '10.1.1.1', rttMs: null, lossPercent: 100 })
    expect(p.hops[2]).toMatchObject({ rttMs: 15, lost: 2, sent: 100, lossPercent: 2 })
  })

  it('reads a localized unit word', () => {
    const p = parsePathping(pathping([{ hop: 1, rtt: 3, lost: 0, sent: 100, node: 0, addr: '192.168.0.1' }], '1.1.1.1', 'ru'))
    expect(p.hops[0]?.rttMs).toBe(3)
  })

  it('raises on garbage and on impossible counts', () => {
    expect(() => parsePathping('nothing\nhere')).toThrow(RouteParseError)
    expect(() => parsePathping('  1   5ms   9/ 5 =100%   9/ 5 =100%  10.0.0.1')).toThrow(/do not add up/)
  })
})

describe('classifyAddress and zones', () => {
  it('knows the private, CGNAT, link-local, loopback and public ranges', () => {
    expect(classifyAddress('10.1.2.3')).toBe('private')
    expect(classifyAddress('172.16.0.1')).toBe('private')
    expect(classifyAddress('172.31.255.255')).toBe('private')
    expect(classifyAddress('172.32.0.1')).toBe('public')
    expect(classifyAddress('172.15.0.1')).toBe('public')
    expect(classifyAddress('192.168.1.1')).toBe('private')
    expect(classifyAddress('100.64.0.1')).toBe('cgnat')
    expect(classifyAddress('100.127.255.255')).toBe('cgnat')
    expect(classifyAddress('100.128.0.1')).toBe('public')
    expect(classifyAddress('100.63.255.255')).toBe('public')
    expect(classifyAddress('169.254.10.1')).toBe('linklocal')
    expect(classifyAddress('127.0.0.1')).toBe('loopback')
    expect(classifyAddress('8.8.8.8')).toBe('public')
    expect(classifyAddress('fe80::1')).toBe('linklocal')
    expect(classifyAddress('fd12:3456::1')).toBe('private')
    expect(classifyAddress('::1')).toBe('loopback')
    expect(classifyAddress('2001:db8::1')).toBe('public')
    expect(() => classifyAddress('not-an-ip')).toThrow(RangeError)
  })

  it('puts the router at home, CGNAT and the first public hops at the provider, the rest on the internet', () => {
    expect(assignZones(['192.168.1.1', '100.64.0.1', '203.0.113.9', '198.51.100.4', '1.1.1.1'])).toEqual(['home', 'isp', 'isp', 'isp', 'internet'])
    expect(assignZones(['192.168.1.1', '192.168.0.1', null, '203.0.113.9'])).toEqual(['home', 'home', 'unknown', 'isp'])
    // A private address after the line left the house is the provider's inside.
    expect(assignZones(['192.168.1.1', '203.0.113.9', '10.9.9.9'])).toEqual(['home', 'isp', 'isp'])
  })
})

describe('route verdicts (pathping)', () => {
  const home = { hop: 1, rtt: 1, lost: 0, sent: 100, node: 0, addr: '192.168.1.1' }
  const edge = { hop: 2, rtt: 9, lost: 0, sent: 100, node: 0, addr: '100.64.0.1' }

  it('a clean route is fine', () => {
    const r = buildPathpingResult(
      pathping([home, edge, { hop: 3, rtt: 12, lost: 0, sent: 100, node: 0, addr: '203.0.113.9' }, { hop: 4, rtt: 14, lost: 0, sent: 100, node: 0, addr: '1.1.1.1' }]),
      '1.1.1.1', 1, 100
    )
    expect(r.reachedDestination).toBe(true)
    expect(r.verdict.kind).toBe('fine')
    expect(r.verdict.headline).toBe('Your line looks fine on this route.')
  })

  it('loss on a middle hop that is gone at the destination is NOT a problem', () => {
    const r = buildPathpingResult(
      pathping([home, edge, { hop: 3, rtt: 12, lost: 40, sent: 100, node: 40, addr: '203.0.113.9' }, { hop: 4, rtt: 14, lost: 0, sent: 100, node: 0, addr: '1.1.1.1' }]),
      '1.1.1.1', 1, 100
    )
    expect(r.verdict.kind).toBe('transient')
    expect(r.verdict.headline).toBe('Loss shows only on a middle hop and not at the destination: not a real problem.')
    expect(r.verdict.startHop).toBeNull()
  })

  it('a hop that never answers while later hops are clean is not a problem either', () => {
    const r = buildPathpingResult(
      pathping([home, { hop: 2, rtt: null, lost: 100, sent: 100, node: 100, addr: '10.1.1.1' }, { hop: 3, rtt: 14, lost: 0, sent: 100, node: 0, addr: '1.1.1.1' }]),
      '1.1.1.1', 1, 100
    )
    expect(r.verdict.kind).toBe('fine')
  })

  it('loss that persists to the destination is real and starts at the first hop that shows it', () => {
    const r = buildPathpingResult(
      pathping([
        home,
        { hop: 2, rtt: 8, lost: 0, sent: 100, node: 0, addr: '192.168.0.1' },
        { hop: 3, rtt: 9, lost: 12, sent: 100, node: 12, addr: '192.168.0.254' },
        { hop: 4, rtt: 20, lost: 13, sent: 100, node: 1, addr: '203.0.113.9' },
        { hop: 5, rtt: 22, lost: 14, sent: 100, node: 1, addr: '1.1.1.1' }
      ]),
      '1.1.1.1', 1, 100
    )
    expect(r.verdict.kind).toBe('real-loss')
    expect(r.verdict.startHop).toBe(3)
    expect(r.verdict.zone).toBe('home')
    expect(r.verdict.headline).toMatch(/^Problem starts at hop 3, which is in your home network/)
  })

  it('loss that starts beyond the first provider hops is reported as further out, with the same rule', () => {
    const r = buildPathpingResult(
      pathping([
        home, edge,
        { hop: 3, rtt: 12, lost: 0, sent: 100, node: 0, addr: '203.0.113.9' },
        { hop: 4, rtt: 14, lost: 0, sent: 100, node: 0, addr: '198.51.100.4' },
        { hop: 5, rtt: 30, lost: 6, sent: 100, node: 6, addr: '192.0.2.77' },
        { hop: 6, rtt: 31, lost: 6, sent: 100, node: 0, addr: '1.1.1.1' }
      ]),
      '1.1.1.1', 1, 100
    )
    expect(r.verdict.kind).toBe('real-loss')
    expect(r.verdict.startHop).toBe(5)
    expect(r.verdict.zone).toBe('internet')
  })

  it('a destination that never answers is inconclusive, not a fault', () => {
    const r = buildPathpingResult(pathping([home, edge, { hop: 3, rtt: null, lost: 100, sent: 100, node: 100, addr: '1.1.1.1' }]), '1.1.1.1', 1, 100)
    expect(r.reachedDestination).toBe(false)
    expect(r.verdict.kind).toBe('inconclusive')
  })

  it('a delay step that stays to the end is real; a slow middle hop alone is not', () => {
    const step = buildPathpingResult(
      pathping([home, edge, { hop: 3, rtt: 70, lost: 0, sent: 100, node: 0, addr: '203.0.113.9' }, { hop: 4, rtt: 72, lost: 0, sent: 100, node: 0, addr: '1.1.1.1' }]),
      '1.1.1.1', 1, 100
    )
    expect(step.verdict.kind).toBe('real-latency')
    expect(step.verdict.startHop).toBe(3)
    const spike = buildPathpingResult(
      pathping([home, edge, { hop: 3, rtt: 150, lost: 0, sent: 100, node: 0, addr: '203.0.113.9' }, { hop: 4, rtt: 14, lost: 0, sent: 100, node: 0, addr: '1.1.1.1' }]),
      '1.1.1.1', 1, 100
    )
    expect(spike.verdict.kind).toBe('transient')
  })

  it('always carries the rate-limit caveat', () => {
    const r = buildPathpingResult(pathping([home, { hop: 2, rtt: 5, lost: 0, sent: 100, node: 0, addr: '1.1.1.1' }]), '1.1.1.1', 1, 100)
    expect(r.caveat).toMatch(/rate|slowly|drop/i)
    expect(r.caveat).toMatch(/destination/)
  })
})

describe('route verdicts (tracert, 3 probes)', () => {
  const make = (lines: string[]): string => ['Tracing route to 1.1.1.1 over a maximum of 20 hops', '', ...lines].join('\r\n')

  it('English sample: timeouts mid-route do not stop the verdict', () => {
    const r = buildTracertResult(ENGLISH, 'one.one.one.one', 5, 12)
    expect(r.destination).toBe('1.1.1.1')
    expect(r.reachedDestination).toBe(true)
    expect(r.verdict.kind).toBe('fine')
    expect(r.hops[0]?.zone).toBe('home')
    expect(r.hops[1]?.zone).toBe('isp')
    expect(r.seconds).toBe(12)
  })

  it('one lost probe at the destination is only a suspicion that asks for the longer test', () => {
    const r = buildTracertResult(make(['  1    1 ms    1 ms    1 ms  192.168.1.1', '  2    9 ms    *    9 ms  1.1.1.1']), '1.1.1.1', 1, 1)
    expect(r.verdict.kind).toBe('suspect-loss')
    expect(r.verdict.confidence).toBe('low')
    expect(r.verdict.detail.join(' ')).toMatch(/longer test/)
  })

  it('two lost probes on a middle hop with a clean destination is not a problem', () => {
    const r = buildTracertResult(make(['  1    1 ms    1 ms    1 ms  192.168.1.1', '  2    *    *    9 ms  100.64.0.1', '  3    12 ms    12 ms    13 ms  1.1.1.1']), '1.1.1.1', 1, 1)
    expect(r.verdict.kind).toBe('transient')
  })

  it('all stars after the router is inconclusive', () => {
    const r = buildTracertResult(make(['  1    1 ms    1 ms    1 ms  192.168.1.1', '  2    *    *    *  Request timed out.', '  3    *    *    *  Request timed out.']), '1.1.1.1', 1, 1)
    expect(r.verdict.kind).toBe('inconclusive')
    expect(r.hops[1]?.address).toBeNull()
  })

  it('nothing answering at all says so and points at the doctor', () => {
    const r = buildTracertResult(make(['  1    *    *    *  Request timed out.']), '1.1.1.1', 1, 1)
    expect(r.verdict.kind).toBe('inconclusive')
    expect(r.verdict.headline).toMatch(/No device on the route answered/)
  })
})

describe('the real tracert.exe, loopback only (read-only, no external host)', () => {
  const winOnly = process.platform === 'win32' ? it : it.skip
  winOnly('is parsed by the same reader and reaches its destination in one hop', async () => {
    const { realRouteRunner } = await import('../src/main/netq/route')
    const text = await realRouteRunner('tracert', '127.0.0.1', new AbortController().signal)
    const r = buildTracertResult(text, '127.0.0.1', 1, 0)
    expect(r.destination).toBe('127.0.0.1')
    expect(r.hops).toHaveLength(1)
    expect(r.reachedDestination).toBe(true)
    expect(r.verdict.kind).toBe('fine')
  })
})
