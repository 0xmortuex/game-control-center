import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { validateIpcArgs } from '../src/main/ipc-validation'
import { NETQ_FILE } from '../src/main/netq/store'
import { NetqService, type NetqDeps } from '../src/main/netq/service'
import { NETQ_INVOKE_CHANNELS, INVOKE_CHANNELS } from '../src/shared/ipc'
import type { NetqSnapshot } from '../src/shared/netq'
import type { AdapterDns } from '../src/main/network/dns'

class FakeScheduler {
  active = new Map<number, { fn: () => void; ms: number }>()
  private next = 1
  setInterval(fn: () => void, ms: number): unknown {
    const h = this.next++
    this.active.set(h, { fn, ms })
    return h
  }
  clearInterval(h: unknown): void {
    this.active.delete(h as number)
  }
}

let dir: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-netq-svc-'))
})
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

interface Ctx {
  svc: NetqService
  scheduler: FakeScheduler
  sent: NetqSnapshot[]
  probed: string[]
  reported: string[]
  state: { running: { gameId: string; name: string }[] }
  deps: NetqDeps
}

function make(over: Partial<NetqDeps> = {}): Ctx {
  const scheduler = new FakeScheduler()
  const sent: NetqSnapshot[] = []
  const probed: string[] = []
  const reported: string[] = []
  const state = { running: [] as { gameId: string; name: string }[] }
  const adapters: AdapterDns[] = [{ interfaceIndex: 4, alias: 'Ethernet', description: 'x', servers: ['192.168.1.1'], isStatic: false }]
  const deps: NetqDeps = {
    dataDir: dir,
    scheduler,
    probe: async (t) => {
      probed.push(`${t.host}:${t.port ?? 'icmp'}`)
      return 5
    },
    games: () => [
      { id: 'game-a', name: 'Game A' },
      { id: 'game-b', name: 'Game B' }
    ],
    runningGames: () => state.running,
    readAdapters: async () => adapters,
    bench: {
      now: () => 0,
      createResolver: () => ({ resolve4: async () => ['1.2.3.4'] })
    },
    systemDnsServers: () => ['192.168.1.1'],
    readGateway: async () => '192.168.1.1',
    icmp: async () => 2,
    tcp: async () => 15,
    https: async () => ({ ok: true, status: 204, ms: 50, error: null }),
    now: () => 1000,
    send: (s) => sent.push(s),
    reportError: (m) => reported.push(m),
    ...over
  }
  return { svc: new NetqService(deps), scheduler, sent, probed, reported, state, deps }
}

describe('NetqService probing demand', () => {
  it('probes nothing until the page subscribes', () => {
    const c = make()
    c.svc.syncGate()
    expect(c.scheduler.active.size).toBe(0)
    expect(c.probed).toEqual([])
    const snap = c.svc.get()
    expect(snap.running).toBe(false)
    expect(snap.targets.map((t) => t.host)).toEqual(['1.1.1.1', '8.8.8.8', '9.9.9.9'])
    expect(c.probed).toEqual([])
  })

  it('starts on subscribe and stops its timer when the page is left', async () => {
    const c = make()
    c.svc.subscribe(true)
    expect(c.scheduler.active.size).toBe(1)
    await c.svc.monitor.tick()
    expect(c.sent.length).toBeGreaterThan(0)
    expect(c.svc.snapshot().targets[0]?.samples.length).toBeGreaterThan(0)
    c.svc.subscribe(false)
    expect(c.scheduler.active.size).toBe(0)
    expect(c.svc.snapshot().running).toBe(false)
  })

  it('does not run for a running game unless "monitor while a game runs" is on', () => {
    const c = make()
    c.state.running = [{ gameId: 'game-a', name: 'Game A' }]
    c.svc.syncGate()
    expect(c.scheduler.active.size).toBe(0)
    c.svc.setSettings({ monitorWhileGame: true })
    expect(c.scheduler.active.size).toBe(1)
    expect(c.svc.snapshot().reason).toBe('game')
    // The game ends: the timer stops by itself at the next gate check.
    c.state.running = []
    c.svc.syncGate()
    expect(c.scheduler.active.size).toBe(0)
  })

  it('measures the typed servers of a running game, with the game named', async () => {
    const c = make()
    c.svc.setGameServers('game-a', [{ host: 'srv.example.com', port: 27015 }, { host: '10.1.1.1', port: null }])
    c.svc.setSettings({ monitorWhileGame: true })
    c.state.running = [{ gameId: 'game-a', name: 'Game A' }]
    c.svc.syncGate()
    await c.svc.monitor.tick()
    const game = c.svc.snapshot().targets.filter((t) => t.source === 'game')
    expect(game.map((t) => [t.host, t.method, t.port, t.gameName])).toEqual([
      ['srv.example.com', 'tcp', 27015, 'Game A'],
      ['10.1.1.1', 'icmp', null, 'Game A']
    ])
    expect(c.probed).toContain('srv.example.com:27015')
  })

  it('shows a not-running game\'s servers while the page edits that game, and drops them after', () => {
    const c = make()
    c.svc.setGameServers('game-b', [{ host: 'b.example.com', port: 443 }])
    expect(c.svc.get().targets.some((t) => t.source === 'game')).toBe(false)
    c.svc.subscribe(true)
    c.svc.focusGame('game-b')
    expect(c.svc.snapshot().targets.some((t) => t.source === 'game' && t.host === 'b.example.com')).toBe(true)
    c.svc.subscribe(false)
    expect(c.svc.get().targets.some((t) => t.source === 'game')).toBe(false)
  })
})

describe('NetqService user list', () => {
  it('adds a target with a unique id, and refuses the same host twice', () => {
    const c = make()
    c.svc.addTarget({ label: 'My server', host: 'play.example.com', method: 'tcp', port: 25565 })
    const again = c.svc.addTarget({ label: 'My server', host: 'play2.example.com', method: 'icmp', port: null })
    const ids = again.file.targets.map((t) => t.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids).toContain('my-server')
    expect(ids).toContain('my-server-2')
    expect(() => c.svc.addTarget({ label: 'Other', host: 'PLAY.example.com', method: 'tcp', port: 25565 })).toThrow(/already measures/)
  })

  it('stops at the target limit and keeps at least one target', () => {
    const c = make()
    for (let i = 0; i < 9; i++) c.svc.addTarget({ label: `t${i}`, host: `h${i}.example.com`, method: 'icmp', port: null })
    expect(() => c.svc.addTarget({ label: 'one more', host: 'more.example.com', method: 'icmp', port: null })).toThrow(/at most 12/)
    const ids = c.svc.get().file.targets.map((t) => t.id)
    for (const id of ids.slice(0, -1)) c.svc.removeTarget(id)
    expect(() => c.svc.removeTarget(ids[ids.length - 1] as string)).toThrow(/At least one/)
    expect(() => c.svc.removeTarget('nope')).toThrow(/no target/)
  })

  it('restores the default targets and keeps custom ones', () => {
    const c = make()
    c.svc.addTarget({ label: 'Mine', host: 'mine.example.com', method: 'icmp', port: null })
    c.svc.removeTarget('google')
    const snap = c.svc.restoreDefaultTargets()
    expect(snap.file.targets.map((t) => t.id)).toEqual(['cloudflare', 'google', 'quad9', 'mine'])
  })

  it('saves to its own file and survives a restart', () => {
    const c = make()
    c.svc.addTarget({ label: 'Mine', host: 'mine.example.com', method: 'icmp', port: null })
    c.svc.setSettings({ monitorWhileGame: true })
    expect(fs.existsSync(path.join(dir, NETQ_FILE))).toBe(true)
    const again = make()
    const f = again.svc.get().file
    expect(f.targets.some((t) => t.id === 'mine')).toBe(true)
    expect(f.settings.monitorWhileGame).toBe(true)
  })

  it('refuses servers for a game that does not exist and too many servers', () => {
    const c = make()
    expect(() => c.svc.setGameServers('ghost', [{ host: 'a.example.com', port: 1 }])).toThrow(/does not exist/)
    const five = Array.from({ length: 5 }, (_, i) => ({ host: `h${i}.example.com`, port: 80 }))
    expect(() => c.svc.setGameServers('game-a', five)).toThrow(/at most 4/)
  })

  it('forgets servers of games that were deleted', () => {
    let games = [{ id: 'game-a', name: 'Game A' }]
    const c = make({ games: () => games })
    c.svc.setGameServers('game-a', [{ host: 'a.example.com', port: 80 }])
    games = []
    c.svc.dropUnknownGames()
    expect(c.svc.get().file.gameServers).toEqual({})
  })

  it('reports an unreadable file once from the background gate and raises from get()', () => {
    fs.writeFileSync(path.join(dir, NETQ_FILE), '{ nope')
    const c = make()
    c.svc.syncGate()
    c.svc.syncGate()
    expect(c.reported).toHaveLength(1)
    expect(c.reported[0]).toMatch(/Network quality/)
    expect(() => c.svc.get()).toThrow(/not valid/)
    expect(fs.readFileSync(path.join(dir, NETQ_FILE), 'utf8')).toBe('{ nope')
  })
})

describe('NetqService DNS benchmark', () => {
  it('measures the three presets, the ISP servers from automatic adapters and the current DNS', async () => {
    const c = make()
    const r = await c.svc.runDnsBench()
    // The current DNS is the router (the ISP row), so that row is marked instead of repeated.
    expect(r.rows.map((x) => x.id).sort()).toEqual(['cloudflare', 'google', 'isp', 'quad9'])
    const isp = r.rows.find((x) => x.id === 'isp')
    expect(isp?.servers).toEqual(['192.168.1.1'])
    expect(isp?.label).toMatch(/in use now/)
    expect(r.caveat).toMatch(/from this PC/)
    expect(r.rows.every((x) => x.ok > 0)).toBe(true)
  })

  it('adds a "current DNS" row when it matches no preset', async () => {
    const c = make({ systemDnsServers: () => ['10.9.9.9'] })
    const r = await c.svc.runDnsBench()
    expect(r.rows.find((x) => x.id === 'current')).toMatchObject({ servers: ['10.9.9.9'], presetId: null })
  })

  it('does not invent ISP servers when no adapter is automatic, and says why', async () => {
    const c = make({ readAdapters: async () => [{ interfaceIndex: 4, alias: 'E', description: 'x', servers: ['1.1.1.1'], isStatic: true }], systemDnsServers: () => ['1.1.1.1', '1.0.0.1'] })
    const r = await c.svc.runDnsBench()
    const isp = r.rows.find((x) => x.id === 'isp')
    expect(isp).toMatchObject({ rank: null, ok: 0 })
    expect(isp?.note).toMatch(/automatic DNS/)
    // The current DNS equals the Cloudflare preset, so that row is marked instead of repeated.
    expect(r.rows.find((x) => x.id === 'current')).toBeUndefined()
    expect(r.rows.find((x) => x.id === 'cloudflare')?.label).toMatch(/in use now/)
  })

  it('never calls the DNS apply path (it has no dependency on it)', () => {
    const c = make()
    expect(Object.keys(c.deps).some((k) => /setDns|applyDns|restoreDns/i.test(k))).toBe(false)
  })
})

describe('NetqService doctor', () => {
  it('runs its read-only checks and returns ranked advice', async () => {
    const c = make()
    const r = await c.svc.runDoctor()
    expect(r.checks.map((x) => x.id)).toEqual(['gateway', 'internet', 'dns', 'https'])
    expect(r.suggestions[0]?.id).toBe('all-good')
  })

  it('turns a failing gateway read into a visible "unknown" check, not a made-up result', async () => {
    const c = make({
      readGateway: async () => {
        throw new Error('powershell.exe failed')
      }
    })
    const r = await c.svc.runDoctor()
    const gw = r.checks.find((x) => x.id === 'gateway')
    expect(gw?.status).toBe('unknown')
    expect(gw?.detail).toMatch(/powershell.exe failed/)
  })

  it('reports no DNS servers instead of guessing', async () => {
    const c = make({ systemDnsServers: () => [] })
    const r = await c.svc.runDoctor()
    expect(r.checks.find((x) => x.id === 'dns')?.detail).toMatch(/no DNS servers/)
  })
})

describe('IPC contract', () => {
  it('every netq channel is registered and has an argument schema', () => {
    for (const ch of NETQ_INVOKE_CHANNELS) expect(INVOKE_CHANNELS).toContain(ch)
  })
  it('validates arguments', () => {
    expect(() => validateIpcArgs('netq:addTarget', [{ label: 'x', host: 'a.example', method: 'tcp', port: 443 }])).not.toThrow()
    expect(() => validateIpcArgs('netq:addTarget', [{ label: 'x', host: 'a b;calc', method: 'tcp', port: 443 }])).toThrow()
    expect(() => validateIpcArgs('netq:addTarget', [{ label: 'x', host: 'a.example', method: 'tcp', port: 443, extra: 1 }])).toThrow()
    expect(() => validateIpcArgs('netq:subscribe', ['yes'])).toThrow()
    expect(() => validateIpcArgs('netq:setGameServers', ['game-a', [{ host: 'a.example', port: 0 }]])).toThrow()
    expect(() => validateIpcArgs('netq:setGameServers', ['game-a', []])).not.toThrow()
    expect(() => validateIpcArgs('netq:settings', [{ monitorWhileGame: true }])).not.toThrow()
    expect(() => validateIpcArgs('netq:dnsBench', [1])).toThrow()
  })
})
