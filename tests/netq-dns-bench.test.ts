import dgram from 'node:dgram'
import { describe, expect, it } from 'vitest'
import {
  BENCH_CAVEAT,
  BENCH_GIVE_UP_AFTER,
  benchmarkDns,
  realBenchDeps,
  type BenchDeps,
  type BenchPresetInput
} from '../src/main/netq/dns-bench'

/** A fake clock plus a resolver whose answer time and failures are scripted per server. */
function fakeDeps(script: Record<string, { ms: number; failEvery?: number; alwaysFail?: boolean }>): { deps: BenchDeps; asked: string[] } {
  let t = 0
  const asked: string[] = []
  const deps: BenchDeps = {
    now: () => t,
    createResolver: (servers) => {
      const key = servers[0] as string
      let n = 0
      return {
        resolve4: async (name) => {
          asked.push(`${key}:${name}`)
          const s = script[key]
          if (!s) throw new Error('unknown server')
          n++
          if (s.alwaysFail || (s.failEvery !== undefined && n % s.failEvery === 0)) {
            t += 2000
            throw new Error('ETIMEOUT')
          }
          t += s.ms
          return ['1.2.3.4']
        }
      }
    }
  }
  return { deps, asked }
}

const preset = (id: string, server: string, presetId: BenchPresetInput['presetId'] = null): BenchPresetInput => ({
  id,
  label: id,
  servers: [server],
  presetId
})

describe('benchmarkDns', () => {
  it('ranks the presets by median time and keeps every name x run', async () => {
    const { deps } = fakeDeps({ a: { ms: 40 }, b: { ms: 10 }, c: { ms: 25 } })
    const r = await benchmarkDns([preset('a', 'a'), preset('b', 'b'), preset('c', 'c')], ['x.test', 'y.test'], 3, deps, 123)
    expect(r.rows.map((x) => x.id)).toEqual(['b', 'c', 'a'])
    expect(r.rows.map((x) => x.rank)).toEqual([1, 2, 3])
    expect(r.rows[0]).toMatchObject({ ok: 6, failed: 0, median: 10, avg: 10, min: 10, max: 10, p95: 10 })
    expect(r.at).toBe(123)
    expect(r.runs).toBe(3)
    expect(r.names).toEqual(['x.test', 'y.test'])
  })

  it('always states that the numbers are from this PC, now', async () => {
    const { deps } = fakeDeps({ a: { ms: 1 } })
    const r = await benchmarkDns([preset('a', 'a')], ['x.test'], 1, deps, 0)
    expect(r.caveat).toBe(BENCH_CAVEAT)
    expect(r.caveat).toMatch(/from this PC/)
    expect(r.caveat).toMatch(/just now/)
  })

  it('ranks a server with many failures below a slower healthy one', async () => {
    const { deps } = fakeDeps({ fast: { ms: 5, failEvery: 2 }, slow: { ms: 50 } })
    const r = await benchmarkDns([preset('fast', 'fast'), preset('slow', 'slow')], ['x.test', 'y.test'], 2, deps, 0)
    expect(r.rows.map((x) => x.id)).toEqual(['slow', 'fast'])
    expect(r.rows[1]?.failed).toBe(2)
  })

  it('gives up on a dead server after a few failures in a row and says so', async () => {
    const { deps, asked } = fakeDeps({ dead: { ms: 0, alwaysFail: true }, ok: { ms: 7 } })
    const names = Array.from({ length: 10 }, (_, i) => `n${i}.test`)
    const r = await benchmarkDns([preset('dead', 'dead'), preset('ok', 'ok')], names, 3, deps, 0)
    expect(asked.filter((a) => a.startsWith('dead:'))).toHaveLength(BENCH_GIVE_UP_AFTER)
    const dead = r.rows.find((x) => x.id === 'dead')
    expect(dead).toMatchObject({ rank: null, ok: 0, failed: BENCH_GIVE_UP_AFTER, median: null })
    expect(dead?.note).toMatch(/did not answer/)
    expect(r.rows[0]?.id).toBe('ok')
    expect(r.rows[r.rows.length - 1]?.id).toBe('dead')
  })

  it('does not measure a preset with no known servers and explains why', async () => {
    const { deps, asked } = fakeDeps({})
    const r = await benchmarkDns([{ id: 'isp', label: 'ISP', servers: [], presetId: 'isp', note: 'No adapter is on automatic DNS.' }], ['x.test'], 1, deps, 0)
    expect(asked).toEqual([])
    expect(r.rows[0]).toMatchObject({ rank: null, median: null, note: 'No adapter is on automatic DNS.' })
  })

  it('rejects bad run counts and an empty name list instead of guessing', async () => {
    const { deps } = fakeDeps({})
    await expect(benchmarkDns([], ['x.test'], 0, deps, 0)).rejects.toThrow(RangeError)
    await expect(benchmarkDns([], ['x.test'], 11, deps, 0)).rejects.toThrow(RangeError)
    await expect(benchmarkDns([], ['x.test'], 1.5, deps, 0)).rejects.toThrow(RangeError)
    await expect(benchmarkDns([], [], 1, deps, 0)).rejects.toThrow(/at least one name/)
  })
})

describe('realBenchDeps against a loopback fake DNS server', () => {
  it('asks only the given server (dns.Resolver + setServers) and times the answer', async () => {
    const seen: string[] = []
    const server = dgram.createSocket('udp4')
    server.on('message', (msg, rinfo) => {
      // Name from the question section.
      let i = 12
      const labels: string[] = []
      while (msg[i] !== 0) {
        const len = msg[i] as number
        labels.push(msg.subarray(i + 1, i + 1 + len).toString('ascii'))
        i += len + 1
      }
      seen.push(labels.join('.'))
      const question = msg.subarray(12, i + 5) // name + type + class
      const header = Buffer.from(msg.subarray(0, 12))
      header[2] = 0x81
      header[3] = 0x80
      header.writeUInt16BE(1, 6) // one answer
      const answer = Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 10, 1, 2, 3])
      server.send(Buffer.concat([header, question, answer]), rinfo.port, rinfo.address)
    })
    await new Promise<void>((r) => server.bind(0, '127.0.0.1', r))
    const port = server.address().port
    try {
      const r = await benchmarkDns([preset('fake', `127.0.0.1:${port}`, 'cloudflare')], ['one.test', 'two.test'], 2, realBenchDeps(), 5)
      expect(seen.sort()).toEqual(['one.test', 'one.test', 'two.test', 'two.test'])
      const row = r.rows[0]
      expect(row).toMatchObject({ ok: 4, failed: 0, rank: 1, presetId: 'cloudflare' })
      expect(row?.median).not.toBeNull()
      expect(row?.median as number).toBeLessThan(1000)
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })
})
