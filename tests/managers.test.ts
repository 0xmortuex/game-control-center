import { describe, expect, it } from 'vitest'
import { BypassManager } from '../src/main/bypass/manager'
import { HelperConnection, HelperUnavailableError } from '../src/main/helper/connection'
import { PingMonitor } from '../src/main/network/monitor'
import type { HelperCommand, HelperResults } from '../src/main/helper/protocol'
import type { HelperClient } from '../src/main/helper/client'
import type { HelperListener } from '../src/main/helper/host'
import type { HelperSession } from '../src/main/helper/session'
import type { Scheduler } from '../src/main/processes/watcher'
import { createDefaultData } from '../src/main/store'

function bypassWith(handler: (cmd: HelperCommand) => Promise<unknown>): { m: BypassManager; sent: HelperCommand[] } {
  const sent: HelperCommand[] = []
  const data = createDefaultData()
  const m = new BypassManager({
    request: (async (cmd: HelperCommand) => {
      sent.push(cmd)
      return handler(cmd)
    }) as <C extends HelperCommand>(c: C) => Promise<HelperResults[C['type']]>,
    profiles: () => ({ profiles: data.bypassProfiles, zapretDir: data.settings.zapretDir }),
    now: () => Date.parse('2026-10-12T10:00:00Z')
  })
  return { m, sent }
}

describe('BypassManager', () => {
  it('detects a winws started outside the app and refuses to start a second one', async () => {
    const { m, sent } = bypassWith(async () => ({ pid: 1 }))
    m.onSnapshot([{ name: 'winws.exe', pid: 19616 }])
    expect(m.status.state).toBe('external')
    expect(m.status.externalPids).toEqual([19616])
    await expect(m.start('roblox')).rejects.toThrow(/already running outside the app \(PID 19616\)/)
    await expect(m.stop()).rejects.toThrow(/started outside the app/)
    expect(sent).toEqual([])
    expect(m.logs().some((l) => l.text.includes('outside the app'))).toBe(true)
    m.onSnapshot([])
    expect(m.status.state).toBe('stopped')
  })

  it('starts through the helper with the profile args, then stops', async () => {
    const { m, sent } = bypassWith(async (cmd) => (cmd.type === 'winws.start' ? { pid: 4242 } : { stopped: true }))
    await m.start('roblox', 'RobloxPlayerBeta.exe')
    expect(m.status).toMatchObject({ state: 'running', pid: 4242, profileId: 'roblox', autoStartedFor: 'RobloxPlayerBeta.exe' })
    expect(sent[0]).toEqual({ type: 'winws.start', args: createDefaultData().bypassProfiles[0]?.args })
    // our own winws in the snapshot is NOT external
    m.onSnapshot([{ name: 'winws.exe', pid: 4242 }])
    expect(m.status.externalPids).toEqual([])
    await expect(m.start('roblox')).rejects.toThrow(/already running/)
    await m.stop()
    expect(m.status.state).toBe('stopped')
    expect(sent.map((c) => c.type)).toEqual(['winws.start', 'winws.stop'])
  })

  it('reports helper failures as an error state and rethrows', async () => {
    const { m } = bypassWith(async () => {
      throw new Error('helper: winws.exe differs from the file recorded at setup')
    })
    await expect(m.start('discord')).rejects.toThrow(/differs/)
    expect(m.status.state).toBe('error')
    expect(m.status.message).toMatch(/differs/)
  })

  it('validates profile args before asking the helper', async () => {
    const { m, sent } = bypassWith(async () => ({ pid: 1 }))
    await expect(m.start('nope')).rejects.toThrow(/does not exist/)
    expect(sent).toEqual([])
  })

  it('logs winws output and notices an unexpected exit', async () => {
    const { m } = bypassWith(async () => ({ pid: 77 }))
    await m.start('roblox')
    m.onHelperEvent({ type: 'winws.output', stream: 'stdout', line: 'windivert initialized' })
    m.onHelperEvent({ type: 'winws.exit', pid: 77, code: 1 })
    expect(m.status.state).toBe('error')
    expect(m.status.message).toMatch(/exited unexpectedly/)
    expect(m.logs().map((l) => l.text)).toContain('windivert initialized')
  })

  it('treats a helper disconnect as the bypass stopping', async () => {
    const { m } = bypassWith(async () => ({ pid: 77 }))
    await m.start('roblox')
    m.onHelperClosed()
    expect(m.status.state).toBe('error')
    expect(m.status.pid).toBeNull()
  })
})

class FakeClient {
  open = true
  listeners: Record<string, ((...a: unknown[]) => void)[]> = {}
  constructor(private readonly elevated: boolean) {}
  isOpen(): boolean {
    return this.open
  }
  on(ev: string, fn: (...a: unknown[]) => void): this {
    ;(this.listeners[ev] ??= []).push(fn)
    return this
  }
  async request(cmd: HelperCommand): Promise<unknown> {
    if (cmd.type === 'hello') return { elevated: this.elevated, zapretDir: 'C:\\z', presentMon: null, pid: 1 }
    return {}
  }
  close(): void {
    this.open = false
    for (const fn of this.listeners['close'] ?? []) fn()
  }
}

function connection(opts: { installed: boolean; elevated?: boolean; neverConnects?: boolean; safeMode?: boolean; timeoutMs?: number }) {
  const calls: string[] = []
  const client = new FakeClient(opts.elevated ?? true)
  const c = new HelperConnection({
    safeMode: opts.safeMode ?? false,
    isInstalled: async () => opts.installed,
    listen: async (pipe: string, token: string): Promise<HelperListener> => {
      calls.push(`listen ${pipe.length > 0 ? 'pipe' : ''} ${token.length}`)
      return {
        helper: opts.neverConnects ? new Promise<HelperClient>(() => undefined) : Promise.resolve(client as unknown as HelperClient),
        close: async () => {
          calls.push('closeListener')
        }
      }
    },
    writeSession: (s: HelperSession) => calls.push(`session ${s.token.length}`),
    removeSession: () => {
      calls.push('removeSession')
    },
    runTask: async () => {
      calls.push('runTask')
    },
    connectTimeoutMs: opts.timeoutMs ?? 5000,
    logPath: 'C:/data/helper.log'
  })
  return { c, calls, client }
}

describe('HelperConnection', () => {
  it('safe mode never starts anything', async () => {
    const { c, calls } = connection({ installed: true, safeMode: true })
    expect(c.status.state).toBe('safe-mode')
    await expect(c.ensure()).rejects.toThrow(HelperUnavailableError)
    expect(calls).toEqual([])
  })

  it('explains that setup is needed when the task is missing', async () => {
    const { c, calls } = connection({ installed: false })
    await expect(c.ensure()).rejects.toThrow(/not set up yet/)
    expect(c.status.state).toBe('not-installed')
    expect(calls).toEqual([])
  })

  it('creates the pipe first, then writes the session, runs the task and waits for the helper to connect', async () => {
    const { c, calls } = connection({ installed: true })
    await c.ensure()
    expect(calls).toEqual(['listen pipe 64', 'session 64', 'runTask', 'removeSession', 'closeListener'])
    expect(c.status.state).toBe('connected')
    await c.ensure() // reuses the connection
    expect(calls.filter((x) => x === 'runTask')).toHaveLength(1)
  })

  it('says what happened when no helper connects in time, and where the log is', async () => {
    const { c, calls } = connection({ installed: true, neverConnects: true, timeoutMs: 30 })
    const err = await c.ensure().then(
      () => null,
      (e: unknown) => e as Error
    )
    expect(err).toBeInstanceOf(HelperUnavailableError)
    expect(err?.message).toMatch(/No helper connected to the app within/)
    expect(err?.message).toMatch(/Task Scheduler/)
    expect(err?.message).toContain('C:/data/helper.log')
    expect(err?.message).toMatch(/Open helper log/)
    expect(c.status.state).toBe('error')
    // the stale session file and the pipe are cleaned up
    expect(calls).toContain('removeSession')
    expect(calls).toContain('closeListener')
  })

  it('reports a pipe that could not be created', async () => {
    const c = new HelperConnection({
      safeMode: false,
      isInstalled: async () => true,
      listen: async () => {
        throw new Error('EADDRINUSE')
      },
      writeSession: () => undefined,
      removeSession: () => undefined,
      runTask: async () => undefined,
      logPath: 'L'
    })
    await expect(c.ensure()).rejects.toThrow(/could not create the helper pipe \(EADDRINUSE\)/)
  })

  it('disconnect tells the helper to exit', async () => {
    const { c, client } = connection({ installed: true })
    await c.ensure()
    c.disconnect()
    expect(client.open).toBe(false)
  })

  it('concurrent callers share one start', async () => {
    const { c, calls } = connection({ installed: true })
    await Promise.all([c.ensure(), c.ensure(), c.request({ type: 'winws.status' })])
    expect(calls.filter((x) => x === 'runTask')).toHaveLength(1)
  })

  it('refuses a helper that is not elevated', async () => {
    const { c } = connection({ installed: true, elevated: false })
    await expect(c.ensure()).rejects.toThrow(/without admin rights/)
    expect(c.status.state).toBe('error')
  })

  it('goes back to "installed" when the helper closes', async () => {
    const { c, client } = connection({ installed: true })
    await c.ensure()
    client.close()
    expect(c.status.state).toBe('installed')
    expect(c.isConnected()).toBe(false)
  })
})

describe('PingMonitor', () => {
  const sched = (): Scheduler & { active: boolean } => ({
    active: false,
    setInterval() {
      this.active = true
      return 1
    },
    clearInterval() {
      this.active = false
    }
  })

  it('pings only while subscribed and builds stats', async () => {
    const s = sched()
    const values = [10, null, 20]
    let i = 0
    const m = new PingMonitor({ ping: async () => values[i++ % 3] ?? null, scheduler: s, now: () => 0 })
    m.setTargets([{ id: 'cf', label: 'Cloudflare', host: '1.1.1.1' }])
    m.subscribe()
    m.subscribe()
    expect(s.active).toBe(true)
    // subscribe() started a round that is still in flight, so this one skips the target
    await m.tick()
    await new Promise((r) => setTimeout(r, 0))
    await m.tick()
    await m.tick()
    const d = m.data()[0]
    expect(d?.samples.map((x) => x.ms)).toEqual([10, null, 20])
    expect(d?.stats.lossPercent).toBeCloseTo(100 / 3)
    m.unsubscribe()
    expect(s.active).toBe(true)
    m.unsubscribe()
    expect(s.active).toBe(false)
  })

  it('reports ping errors as events', async () => {
    const m = new PingMonitor({
      ping: async () => {
        throw new Error('ping.exe missing')
      },
      scheduler: sched()
    })
    m.setTargets([{ id: 'x', label: 'X', host: 'example.com' }])
    const errors: string[] = []
    m.on('error', (e) => errors.push(e.message))
    await m.tick()
    expect(errors).toEqual(['ping.exe missing'])
  })
})
