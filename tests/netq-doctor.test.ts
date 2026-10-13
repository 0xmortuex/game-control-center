import http from 'node:http'
import type net from 'node:net'
import { describe, expect, it } from 'vitest'
import { diagnose, httpsHead, parseGatewayOutput, type DoctorInputs } from '../src/main/netq/doctor'
import type { DnsBenchResult, DnsBenchRow } from '../src/shared/netq'

const good: DoctorInputs = {
  gateway: { address: '192.168.1.1', probes: [2, 2, 3, 2, 2] },
  gatewayError: null,
  internet: { host: '1.1.1.1', probes: [14, 15, 14, 16, 15] },
  internetError: null,
  dns: { servers: ['192.168.1.1'], ok: 5, failed: 0, times: [12, 14, 11, 13, 12], error: null },
  https: { ok: true, status: 204, ms: 60, error: null },
  monitor: [],
  bench: null
}
const make = (patch: Partial<DoctorInputs>): DoctorInputs => ({ ...good, ...patch })
const ids = (r: ReturnType<typeof diagnose>): string[] => r.suggestions.map((s) => s.id)

const row = (id: string, label: string, presetId: DnsBenchRow['presetId'], rank: number | null, median: number | null): DnsBenchRow => ({
  id,
  label,
  servers: ['1.1.1.1'],
  presetId,
  rank,
  ok: 30,
  failed: 0,
  median,
  avg: median,
  p95: median,
  min: median,
  max: median,
  note: null
})
const bench = (rows: DnsBenchRow[]): DnsBenchResult => ({ at: 0, names: ['x'], runs: 1, rows, caveat: 'c' })

describe('diagnose', () => {
  it('says there are no problems when everything is fine', () => {
    const r = diagnose(good, 99)
    expect(r.at).toBe(99)
    expect(ids(r)).toEqual(['all-good'])
    expect(r.suggestions[0]?.severity).toBe('ok')
    expect(r.checks.map((c) => c.status)).toEqual(['pass', 'pass', 'pass', 'pass'])
    expect(r.checks.map((c) => c.id)).toEqual(['gateway', 'internet', 'dns', 'https'])
  })

  it('"gateway fine but DNS slow: try X" uses the benchmark and applies nothing', () => {
    const r = diagnose(
      make({ dns: { servers: ['192.168.1.1'], ok: 5, failed: 0, times: [140, 160, 150, 155, 145], error: null }, bench: bench([row('cloudflare', 'Cloudflare', 'cloudflare', 1, 14), row('google', 'Google', 'google', 2, 20)]) }),
      0
    )
    expect(ids(r)).toEqual(['dns-slow-try'])
    const s = r.suggestions[0]
    expect(s?.title).toBe('Your DNS is slow: try Cloudflare')
    expect(s?.severity).toBe('warning')
    expect(s?.detail).toMatch(/Nothing was changed/)
    expect(r.checks.find((c) => c.id === 'dns')?.status).toBe('warn')
  })

  it('slow DNS without a benchmark points to running the benchmark', () => {
    const r = diagnose(make({ dns: { servers: ['192.168.1.1'], ok: 5, failed: 0, times: [200, 210, 190, 205, 220], error: null } }), 0)
    expect(ids(r)).toEqual(['dns-slow'])
    expect(r.suggestions[0]?.detail).toMatch(/DNS benchmark/)
  })

  it('does not suggest a preset that is not clearly better', () => {
    const r = diagnose(
      make({ dns: { servers: ['x'], ok: 5, failed: 0, times: [110, 112, 111, 113, 109], error: null }, bench: bench([row('cloudflare', 'Cloudflare', 'cloudflare', 1, 100)]) }),
      0
    )
    expect(ids(r)).toEqual(['dns-slow'])
  })

  it('reports a router that is down together with a dead internet as one problem, first', () => {
    const r = diagnose(
      make({
        gateway: { address: '192.168.1.1', probes: [null, null, null, null, null] },
        internet: { host: '1.1.1.1', probes: [null, null, null, null, null] },
        dns: { servers: ['192.168.1.1'], ok: 0, failed: 5, times: [], error: null },
        https: { ok: false, status: null, ms: null, error: 'getaddrinfo ENOTFOUND' }
      }),
      0
    )
    expect(ids(r)).toEqual(['router-down'])
    expect(r.suggestions[0]?.severity).toBe('problem')
    expect(r.checks.map((c) => c.status)).toEqual(['fail', 'fail', 'fail', 'fail'])
  })

  it('blames the provider when the router answers and the internet does not', () => {
    const r = diagnose(
      make({
        internet: { host: '1.1.1.1', probes: [null, null, null, null, null] },
        dns: { servers: ['192.168.1.1'], ok: 0, failed: 5, times: [], error: null },
        https: { ok: false, status: null, ms: null, error: 'timeout' }
      }),
      0
    )
    expect(ids(r)).toEqual(['internet-down'])
  })

  it('finds an unsteady link to the router (Wi-Fi) from gateway jitter', () => {
    const r = diagnose(make({ gateway: { address: '192.168.1.1', probes: [3, 40, 4, 55, 3] } }), 0)
    expect(ids(r)[0]).toBe('local-link')
    expect(r.suggestions[0]?.detail).toMatch(/Wi-Fi|cable/)
  })

  it('does not blame the provider for loss that already shows on the local link', () => {
    const r = diagnose(
      make({ gateway: { address: '192.168.1.1', probes: [3, null, 4, null, 3] }, internet: { host: '1.1.1.1', probes: [15, null, 14, null, 15] } }),
      0
    )
    expect(ids(r)).toContain('local-link')
    expect(ids(r)).not.toContain('beyond-router')
  })

  it('blames the route when loss starts beyond a clean router link', () => {
    const r = diagnose(make({ internet: { host: '1.1.1.1', probes: [15, null, 14, null, 15] } }), 0)
    expect(ids(r)).toContain('beyond-router')
    expect(ids(r)).not.toContain('local-link')
  })

  it('treats a router that ignores ping as information, not a fault', () => {
    const r = diagnose(make({ gateway: { address: '192.168.1.1', probes: [null, null, null, null, null] } }), 0)
    expect(ids(r)).toEqual(['gateway-silent'])
    expect(r.suggestions[0]?.severity).toBe('info')
  })

  it('flags DNS that fails while the connection works', () => {
    const r = diagnose(make({ dns: { servers: ['192.168.1.1'], ok: 0, failed: 5, times: [], error: null } }), 0)
    expect(ids(r)[0]).toBe('dns-broken')
    expect(r.suggestions[0]?.severity).toBe('problem')
  })

  it('flags HTTPS failing while ping and DNS work', () => {
    const r = diagnose(make({ https: { ok: false, status: null, ms: null, error: 'self-signed certificate' } }), 0)
    expect(ids(r)).toEqual(['https-blocked'])
    expect(r.suggestions[0]?.detail).toMatch(/self-signed certificate/)
  })

  it('does not call a missing gateway read a fault of the network', () => {
    const r = diagnose(make({ gateway: null, gatewayError: 'Could not read the default gateway: powershell failed' }), 0)
    expect(r.checks[0]?.status).toBe('unknown')
    expect(r.checks[0]?.detail).toMatch(/powershell failed/)
    expect(ids(r)).toEqual(['all-good'])
  })

  it('uses the live monitor when it saw loss', () => {
    const r = diagnose(
      make({ monitor: [{ label: 'Game server', source: 'game', stats: { count: 60, received: 54, lossPercent: 10, last: 30, min: 20, avg: 30, max: 90, p95: 60, jitter: 8 } }] }),
      0
    )
    expect(ids(r)).toContain('monitor-loss')
  })

  it('orders problems before warnings before info', () => {
    const r = diagnose(
      make({
        gateway: { address: '192.168.1.1', probes: [3, 40, 4, 55, 3] },
        dns: { servers: ['x'], ok: 0, failed: 5, times: [], error: null }
      }),
      0
    )
    expect(r.suggestions.map((s) => s.severity)).toEqual(['problem', 'warning'])
  })
})

describe('parseGatewayOutput', () => {
  it('reads an address, ignoring trailing newlines', () => {
    expect(parseGatewayOutput('192.168.0.1\r\n')).toBe('192.168.0.1')
  })
  it('is null when there is no gateway (empty output)', () => {
    expect(parseGatewayOutput('  \r\n')).toBeNull()
  })
  it('raises on something that is not an address', () => {
    expect(() => parseGatewayOutput('Get-NetIPConfiguration : cmdlet not found')).toThrow(/not an IPv4 address/)
  })
})

describe('httpsHead (plain http to a loopback fake)', () => {
  it('reports a reached site with its status and time', async () => {
    const server = http.createServer((_req, res) => {
      res.statusCode = 204
      res.end()
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const port = (server.address() as net.AddressInfo).port
    try {
      const r = await httpsHead(`http://127.0.0.1:${port}/generate_204`, 2000)
      expect(r).toMatchObject({ ok: true, status: 204, error: null })
      expect(r.ms).not.toBeNull()
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })
  it('reports a server error as not reached', async () => {
    const server = http.createServer((_req, res) => {
      res.statusCode = 503
      res.end()
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const port = (server.address() as net.AddressInfo).port
    try {
      const r = await httpsHead(`http://127.0.0.1:${port}/`, 2000)
      expect(r.ok).toBe(false)
      expect(r.error).toMatch(/503/)
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })
  it('reports a connection that cannot be made, with the reason', async () => {
    const server = http.createServer()
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const port = (server.address() as net.AddressInfo).port
    await new Promise<void>((r) => server.close(() => r()))
    const r = await httpsHead(`http://127.0.0.1:${port}/`, 2000)
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/ECONNREFUSED|refused/i)
  })
})
