import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { InvalidDataFileError } from '../src/main/json-file'
import { IspStore, applyMinute, evaluateMinute, migrateIspFile, pruneIsp } from '../src/main/netq/isp-store'
import { IspService, type IspDeps } from '../src/main/netq/isp-service'
import { ISP_FILE, ISP_FILE_VERSION, ISP_MAX_WINDOWS, defaultIspFile, ispFileSchema, type IspFile, type IspWindow } from '../src/shared/isp'
import type { NetqTargetData } from '../src/shared/netq'
import { INVOKE_CHANNELS, ISP_INVOKE_CHANNELS } from '../src/shared/ipc'
import { validateIpcArgs } from '../src/main/ipc-validation'

const MIN = 60_000
const T0 = Date.UTC(2026, 9, 14, 20, 0, 0)

function target(over: Partial<NetqTargetData> & { samples: { at: number; ms: number | null }[] }): NetqTargetData {
  return {
    id: 'cloudflare',
    label: 'Cloudflare',
    host: '1.1.1.1',
    method: 'tcp',
    port: 443,
    source: 'default',
    gameName: null,
    stats: { count: 0, received: 0, lossPercent: 0, last: null, min: null, avg: null, max: null, p95: null, jitter: null },
    verdict: { kind: 'unknown', text: '' },
    error: null,
    ...over
  }
}

/** One sample per second inside the minute starting at `start`; `lostEvery` makes every n-th one lost. */
function minuteOfSamples(start: number, ms: number, lostEvery = 0, count = 60): { at: number; ms: number | null }[] {
  return Array.from({ length: count }, (_, i) => ({ at: start + i * 1000, ms: lostEvery > 0 && i % lostEvery === 0 ? null : ms }))
}

describe('evaluateMinute', () => {
  it('counts a good minute as measured and keeps nothing', () => {
    const r = evaluateMinute([target({ samples: minuteOfSamples(T0, 20) })], T0)
    expect(r.measured).toBe(1)
    expect(r.problems).toEqual([])
  })

  it('keeps a minute with loss, with the same verdict the Quality page gives', () => {
    const r = evaluateMinute([target({ samples: minuteOfSamples(T0, 20, 10) })], T0)
    expect(r.measured).toBe(1)
    expect(r.problems).toHaveLength(1)
    const w = r.problems[0] as IspWindow
    expect(w.verdict).toBe('losing')
    expect(w.n).toBe(60)
    expect(w.received).toBe(54)
    expect(w.lossPercent).toBe(10)
    expect(w.p95).toBe(20)
    expect(w.at).toBe(T0)
    expect(w.target).toBe('Cloudflare')
    expect(w.game).toBeNull()
  })

  it('skips targets with too few samples in the minute, and ignores samples outside it', () => {
    const few = target({ samples: minuteOfSamples(T0, 20, 0, 5) })
    const outside = target({ id: 'g', samples: minuteOfSamples(T0 - 10 * MIN, 20, 2) })
    expect(evaluateMinute([few, outside], T0)).toEqual({ measured: 0, problems: [] })
  })

  it('stores a game server by address, with the game name kept apart', () => {
    const r = evaluateMinute(
      [target({ id: 'game-a-0', label: 'Secret Game: 10.0.0.9:7777', host: '10.0.0.9', port: 7777, source: 'game', gameName: 'Secret Game', samples: minuteOfSamples(T0, 20, 3) })],
      T0
    )
    const w = r.problems[0] as IspWindow
    expect(w.target).toBe('10.0.0.9:7777')
    expect(w.game).toBe('Secret Game')
  })
})

describe('retention and bounds', () => {
  const win = (at: number): IspWindow => ({ at, target: 'Cloudflare', host: '1.1.1.1', port: 443, method: 'tcp', game: null, n: 60, received: 50, lossPercent: 16.7, p95: 20, jitter: 1, avg: 18, verdict: 'losing' })

  it('drops windows and day counts older than the retention', () => {
    const now = T0 + 30 * 24 * 60 * MIN
    const file: IspFile = {
      ...defaultIspFile(),
      retentionDays: 14,
      windows: [win(T0), win(now - 13 * 24 * 60 * MIN), win(now - MIN)],
      coverage: { '2026-10-14': { windows: 10, problems: 1 }, '2026-11-12': { windows: 5, problems: 5 }, '2026-11-13': { windows: 7, problems: 0 } }
    }
    const p = pruneIsp(file, now)
    expect(p.windows.map((w) => w.at)).toEqual([now - 13 * 24 * 60 * MIN, now - MIN])
    expect(Object.keys(p.coverage)).toEqual(['2026-11-12', '2026-11-13'])
  })

  it('never keeps more than the hard cap, newest first kept', () => {
    const many = Array.from({ length: ISP_MAX_WINDOWS + 50 }, (_, i) => win(T0 + i * MIN))
    const p = pruneIsp({ ...defaultIspFile(), windows: many }, T0 + (ISP_MAX_WINDOWS + 50) * MIN)
    expect(p.windows).toHaveLength(ISP_MAX_WINDOWS)
    expect((p.windows[p.windows.length - 1] as IspWindow).at).toBe(T0 + (ISP_MAX_WINDOWS + 49) * MIN)
  })

  it('applyMinute adds the day counts and the problem windows', () => {
    const r = { measured: 3, problems: [win(T0)] }
    const f = applyMinute(defaultIspFile(), T0, r, T0 + MIN)
    expect(f.coverage['2026-10-14']).toEqual({ windows: 3, problems: 1 })
    const g = applyMinute(f, T0 + MIN, { measured: 3, problems: [] }, T0 + 2 * MIN)
    expect(g.coverage['2026-10-14']).toEqual({ windows: 6, problems: 1 })
    expect(g.windows).toHaveLength(1)
  })
})

describe('IspStore and migration', () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-isp-store-'))
  })
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('a missing file is the defaults and reading does not create it', () => {
    const s = new IspStore(dir)
    expect(s.read()).toEqual(defaultIspFile())
    expect(fs.existsSync(path.join(dir, ISP_FILE))).toBe(false)
    expect(defaultIspFile().retentionDays).toBe(14)
  })

  it('round-trips through write and read', () => {
    const s = new IspStore(dir)
    const f: IspFile = { ...defaultIspFile(), coverage: { '2026-10-14': { windows: 2, problems: 1 } } }
    s.write(f)
    expect(s.read()).toEqual(f)
  })

  it('refuses a file from a newer app, a missing version and broken JSON, and never overwrites them', () => {
    const file = path.join(dir, ISP_FILE)
    const s = new IspStore(dir)
    fs.writeFileSync(file, JSON.stringify({ ...defaultIspFile(), version: ISP_FILE_VERSION + 1 }))
    expect(() => s.read()).toThrow(/newer version/)
    fs.writeFileSync(file, JSON.stringify({ windows: [] }))
    expect(() => s.read()).toThrow(InvalidDataFileError)
    fs.writeFileSync(file, '{not json')
    expect(() => s.read()).toThrow(/not JSON/)
    expect(fs.readFileSync(file, 'utf8')).toBe('{not json')
  })

  it('rejects a shape that does not match (more problems than windows, unknown keys)', () => {
    expect(() => migrateIspFile({ ...defaultIspFile(), coverage: { '2026-10-14': { windows: 1, problems: 2 } } }, 'x')).toThrow()
    expect(ispFileSchema.safeParse({ ...defaultIspFile(), extra: 1 }).success).toBe(false)
  })
})

describe('IspService', () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-isp-svc-'))
  })
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  function make(over: Partial<IspDeps> = {}): { svc: IspService; clock: { now: number }; errors: string[]; deps: IspDeps } {
    const clock = { now: T0 + 30_000 }
    const errors: string[] = []
    const samples = minuteOfSamples(T0, 20, 10)
    const deps: IspDeps = {
      dataDir: dir,
      targets: () => [target({ samples })],
      runChecks: async () => ({ at: 0, checks: [], suggestions: [] }),
      runRoute: async () => '',
      pickSavePath: async () => null,
      identity: { userName: 'Someone', homeDir: 'C:\\Users\\Someone', computerName: 'SOMEONE-PC' },
      gameNames: () => [],
      appName: 'Game Control Center',
      appVersion: '1.0.0',
      now: () => clock.now,
      reportError: (m) => errors.push(m),
      log: () => undefined,
      ...over
    }
    return { svc: new IspService(deps), clock, errors, deps }
  }

  it('records one window per minute from the monitor data, writes nothing mid-minute, and survives a restart', () => {
    const { svc, clock } = make()
    svc.observe() // opens the minute
    expect(fs.existsSync(path.join(dir, ISP_FILE))).toBe(false)
    clock.now = T0 + 50_000
    svc.observe()
    expect(fs.existsSync(path.join(dir, ISP_FILE))).toBe(false)
    clock.now = T0 + MIN + 1000
    svc.observe()
    const snap = svc.snapshot()
    expect(snap.problemWindows).toBe(1)
    expect(snap.measuredWindows).toBe(1)
    expect(snap.days).toEqual([{ day: '2026-10-14', windows: 1, problems: 1 }])
    expect(snap.recent[0]?.verdict).toBe('losing')
    // A second observe in the same minute adds nothing.
    svc.observe()
    expect(svc.snapshot().problemWindows).toBe(1)
    // A new service reads the same file.
    const again = new IspService({ ...make().deps, dataDir: dir, now: () => clock.now })
    expect(again.snapshot().problemWindows).toBe(1)
  })

  it('setRetention accepts only the offered choices and prunes; clear empties the log but keeps the choice', () => {
    const { svc, clock } = make()
    svc.observe()
    clock.now = T0 + MIN + 1000
    svc.observe()
    expect(() => svc.setRetention(13)).toThrow(/7, 14, 30, 60, 90/)
    expect(svc.setRetention(7).retentionDays).toBe(7)
    const cleared = svc.clear()
    expect(cleared.problemWindows).toBe(0)
    expect(cleared.days).toEqual([])
    expect(cleared.retentionDays).toBe(7)
  })

  it('a damaged log is reported once and left alone', () => {
    fs.writeFileSync(path.join(dir, ISP_FILE), '{broken')
    const { svc, clock, errors } = make()
    svc.observe()
    clock.now = T0 + MIN + 1000
    svc.observe()
    clock.now = T0 + 2 * MIN + 1000
    svc.observe()
    expect(errors).toHaveLength(1)
    expect(errors[0]).toMatch(/ISP evidence/)
    expect(fs.readFileSync(path.join(dir, ISP_FILE), 'utf8')).toBe('{broken')
    expect(() => svc.snapshot()).toThrow(/not JSON/)
  })

  it('runs one route check at a time, can cancel it and keeps the result for the report', async () => {
    let release: (() => void) | null = null
    const { svc } = make({
      runRoute: (tool, _host, signal) =>
        new Promise<string>((resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')))
          release = () => resolve(['Tracing route to 1.1.1.1', '  1    1 ms    1 ms    1 ms  192.168.1.1', '  2    9 ms    9 ms    9 ms  1.1.1.1'].join('\r\n') + `\r\n${tool}`)
        })
    })
    const first = svc.runRoute({ targetId: 'cloudflare', mode: 'quick' })
    expect(svc.snapshot().routeRunning).toBe('tracert')
    await expect(svc.runRoute({ targetId: 'cloudflare', mode: 'quick' })).rejects.toThrow(/already running/)
    ;(release as unknown as () => void)()
    const res = await first
    expect(res.verdict.kind).toBe('fine')
    expect(svc.snapshot().routes.tracert?.at).toBe(res.at)
    expect(svc.snapshot().routeRunning).toBeNull()

    const second = svc.runRoute({ targetId: 'cloudflare', mode: 'long' })
    expect(svc.cancelRoute()).toBe(true)
    await expect(second).rejects.toThrow()
    expect(svc.snapshot().routeRunning).toBeNull()
    expect(svc.cancelRoute()).toBe(false)
  })

  it('an unknown target is refused before anything runs', async () => {
    let ran = false
    const { svc } = make({ runRoute: async () => ((ran = true), '') })
    await expect(svc.runRoute({ targetId: 'nope', mode: 'quick' })).rejects.toThrow(/no target/)
    expect(ran).toBe(false)
  })
})

describe('isp IPC', () => {
  it('every isp channel is registered and validated', () => {
    for (const ch of ISP_INVOKE_CHANNELS) expect(INVOKE_CHANNELS).toContain(ch)
    expect(() => validateIpcArgs('isp:setRetention', [0])).toThrow()
    expect(() => validateIpcArgs('isp:setRetention', [14])).not.toThrow()
    expect(() => validateIpcArgs('isp:route', [{ targetId: 'x', mode: 'forever' }])).toThrow()
    expect(() => validateIpcArgs('isp:route', [{ targetId: 'cloudflare', mode: 'long' }])).not.toThrow()
    expect(() => validateIpcArgs('isp:report', [{ format: 'markdown', name: '', accountNumber: '', notes: '', includeGames: false }])).not.toThrow()
    expect(() => validateIpcArgs('isp:report', [{ format: 'pdf', name: '', accountNumber: '', notes: '', includeGames: false }])).toThrow()
    expect(() => validateIpcArgs('isp:report', [{ format: 'html', name: 'a'.repeat(200), accountNumber: '', notes: '', includeGames: false }])).toThrow()
  })
})
