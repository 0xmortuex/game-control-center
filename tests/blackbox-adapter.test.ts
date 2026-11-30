/**
 * PC Black Box in GCC: the adapter emits for the EXISTING hooks (sessions, change journal, network
 * checks, notification centre), the service/settings, the Doctor row, backup list, IPC validation
 * and the Timeline wording. Everything on fakes in throwaway folders; the real folder is never used.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BlackBoxService } from '../src/main/blackbox/service'
import { benchVerdictEvent, doctorVerdictEvent, journalObserver, noticeEvent, sessionHooksWithBlackBox } from '../src/main/blackbox/adapter'
import { blackBoxCheck, blackBoxDiagnosticsLines } from '../src/main/blackbox/doctor'
import { DATA_FILE_NAMES } from '../src/main/doctor/data-files'
import { buildDiagnostics } from '../src/main/doctor/diagnostics'
import { NotificationsService } from '../src/main/extras/notifications'
import { validateIpcArgs } from '../src/main/ipc-validation'
import { NetqService, type NetqDeps } from '../src/main/netq/service'
import { ChangeJournal } from '../src/main/restore/journal'
import { SessionsService } from '../src/main/sessions/service'
import { createDefaultData } from '../src/main/store'
import { describeEvent, rangeFor } from '../src/shared/blackbox-logic'
import { INVOKE_CHANNELS } from '../src/shared/ipc'
import type { DnsBenchResult, NetDoctorReport } from '../src/shared/netq'
import { queryEvents, type PcbbEvent, type PcbbEventInput } from '../src/shared/pcbb'
import type { GameProfile } from '../src/shared/schemas'
import { emptyApplied } from '../src/shared/sessions'
import { i18nFor } from '../src/shared/i18n'

const I18N_EN = i18nFor('en')

let dir: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-bb-adapter-'))
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

class Sink {
  events: PcbbEventInput[] = []
  emit(e: PcbbEventInput): { ok: true; id: string } {
    this.events.push(e)
    return { ok: true, id: String(this.events.length) }
  }
}

function game(id = 'arc', name = 'Arc Raiders'): GameProfile {
  const base = createDefaultData().games[0] as GameProfile
  return { ...base, id, name, exe: `${id}.exe` }
}

describe('sessions: game.start / game.stop mirror sessions.json by reference', () => {
  function setup() {
    let t = Date.parse('2026-10-14T18:00:00.000Z')
    let n = 0
    const svc = new SessionsService({
      filePath: path.join(dir, 'sessions.json'),
      safeMode: false,
      now: () => t,
      newId: () => `s-${n++}`,
      emit: () => undefined,
      chooseExportPath: async () => null
    })
    const sink = new Sink()
    const problems: string[] = []
    const hooks = sessionHooksWithBlackBox(svc, sink, (m) => problems.push(m))
    return { svc, sink, hooks, problems, advance: (ms: number) => (t += ms) }
  }

  it('a start and an exit become two lines that point at the session id and copy no payload', () => {
    const c = setup()
    c.hooks.gameStarted(game(), { ...emptyApplied(), boost: true, gamma: 'light' })
    c.advance(1_800_000)
    c.hooks.gameExited(game(), emptyApplied(), [], null)
    expect(c.problems).toEqual([])
    const [start, stop] = c.sink.events
    expect(start).toMatchObject({ kind: 'game.start', game: 'Arc Raiders', sessionId: 's-0', ref: { file: 'sessions.json', id: 's-0' }, data: { exe: 'arc.exe', applied: ['boost', 'gamma'] } })
    expect(stop).toMatchObject({
      kind: 'game.stop',
      t: '2026-10-14T18:30:00.000Z',
      sessionId: 's-0',
      ref: { file: 'sessions.json', id: 's-0' },
      data: { durationMs: 1_800_000, endReason: 'game-exited', restore: 'clean' }
    })
    // the owner file still holds the full record; the line holds only the pointer and three scalars
    expect(c.svc.finished('s-0')?.gameName).toBe('Arc Raiders')
    expect(Object.keys((stop as PcbbEventInput).data ?? {}).sort()).toEqual(['durationMs', 'endReason', 'restore'])
  })

  it('a restore with problems is recorded as such; a second start of the same game adds nothing', () => {
    const c = setup()
    c.hooks.gameStarted(game(), emptyApplied())
    c.hooks.gameStarted(game(), emptyApplied())
    c.hooks.gameExited(game(), emptyApplied(), ['gamma: could not be put back'], null)
    expect(c.sink.events.map((e) => e.kind)).toEqual(['game.start', 'game.stop'])
    expect(c.sink.events[1]?.data).toMatchObject({ restore: 'problems' })
  })

  it('quit ends every running game; a crash left behind is closed as recovered with its own time', () => {
    const c = setup()
    c.hooks.gameStarted(game('a', 'A'), emptyApplied())
    c.hooks.gameStarted(game('b', 'B'), emptyApplied())
    c.advance(60_000)
    c.hooks.shutdown([])
    expect(c.sink.events.filter((e) => e.kind === 'game.stop').map((e) => [e.game, (e.data as { endReason: string }).endReason])).toEqual([
      ['A', 'app-quit'],
      ['B', 'app-quit']
    ])

    // a second run: the file still lists a session as active (crash)
    const file = path.join(dir, 'sessions.json')
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { active: unknown[] }
    raw.active = [{ id: 'crash-1', gameId: 'x', gameName: 'X', exe: 'x.exe', startedAt: '2026-10-14T10:00:00.000Z', lastSeenAt: '2026-10-14T10:20:00.000Z', applied: emptyApplied() }]
    fs.writeFileSync(file, JSON.stringify(raw))
    const svc2 = new SessionsService({ filePath: file, safeMode: false, now: () => 0, newId: () => 'n', emit: () => undefined, chooseExportPath: async () => null })
    const sink2 = new Sink()
    sessionHooksWithBlackBox(svc2, sink2, () => undefined).recoverOnStartup(['gamma was put back'], [])
    expect(sink2.events).toEqual([
      {
        kind: 'game.stop',
        t: '2026-10-14T10:20:00.000Z',
        game: 'X',
        sessionId: 'crash-1',
        ref: { file: 'sessions.json', id: 'crash-1' },
        data: { durationMs: 1_200_000, endReason: 'recovered', restore: 'recovered' }
      }
    ])
  })

  it('a failing sink or a broken service never changes what the caller sees', () => {
    const c = setup()
    const exploding = { emit: () => { throw new Error('sink exploded') } }
    const problems: string[] = []
    const hooks = sessionHooksWithBlackBox(c.svc, exploding as never, (m) => problems.push(m))
    expect(() => hooks.gameStarted(game(), emptyApplied())).not.toThrow()
    expect(() => hooks.gameExited(game(), emptyApplied(), [], null)).not.toThrow()
    expect(problems.length).toBeGreaterThan(0)
    expect(c.svc.finished('s-0')).toBeDefined() // the history itself worked
  })
})

describe('change journal: boost.apply / boost.restore mirror journal.json by reference', () => {
  function journal(sink: Sink, activeSession: string | null = 's-9') {
    const problems: string[] = []
    let n = 0
    const j = new ChangeJournal({
      filePath: path.join(dir, 'journal.json'),
      now: () => new Date('2026-10-14T20:00:00.000Z'),
      newId: () => `j-${n++}`,
      context: () => ({ sessionId: 'g-1', gameName: 'Arc Raiders' }),
      onProblem: (l) => problems.push(l),
      observe: journalObserver(sink, (name) => (name === 'Arc Raiders' ? activeSession : null), (m) => problems.push(m))
    })
    return { j, problems }
  }
  const change = { source: 'boost2' as const, what: 'Raised the priority of arc.exe', target: 'priority:arc.exe', before: 'normal', after: 'high', reversible: 'yes' as const }

  it('applied then put back: one pointer line each, with the game and the sessions.json session', () => {
    const sink = new Sink()
    const { j, problems } = journal(sink)
    const id = j.begin(change)
    expect(sink.events).toEqual([]) // pending is not an event yet
    j.applied(id)
    j.reverted('boost2', 'priority:arc.exe', { ok: true })
    expect(problems).toEqual([])
    expect(sink.events).toEqual([
      { kind: 'boost.apply', game: 'Arc Raiders', sessionId: 's-9', ref: { file: 'journal.json', id }, data: { source: 'boost2', label: 'Raised the priority of arc.exe' } },
      { kind: 'boost.restore', game: 'Arc Raiders', sessionId: 's-9', ref: { file: 'journal.json', id }, data: { source: 'boost2', ok: true } }
    ])
  })

  it('a failed put back is recorded once even if two code paths report it; before/after never copied', () => {
    const sink = new Sink()
    const { j } = journal(sink, null)
    const id = j.begin(change)
    j.applied(id)
    j.reverted('boost2', 'priority:arc.exe', { ok: false, error: 'access denied' })
    j.settle(id, { status: 'failed', failedAt: 'restore' })
    expect(sink.events.map((e) => [e.kind, (e.data as { ok?: boolean }).ok])).toEqual([
      ['boost.apply', undefined],
      ['boost.restore', false]
    ])
    expect(sink.events[0]).not.toHaveProperty('sessionId')
    expect(JSON.stringify(sink.events)).not.toContain('normal')
  })

  it('an undo from the History tab (settle) is recorded; a throwing observer never blocks the journal', () => {
    const sink = new Sink()
    const { j } = journal(sink)
    const id = j.begin(change)
    j.applied(id)
    j.settle(id, { status: 'restored' })
    expect(sink.events[1]).toMatchObject({ kind: 'boost.restore', data: { ok: true } })

    const problems: string[] = []
    const j2 = new ChangeJournal({
      filePath: path.join(dir, 'j2.json'),
      now: () => new Date(),
      newId: () => 'k-1',
      context: () => null,
      onProblem: (l) => problems.push(l),
      observe: () => {
        throw new Error('observer broke')
      }
    })
    const id2 = j2.begin(change)
    expect(() => j2.applied(id2)).not.toThrow()
    expect(j2.find(id2)?.status).toBe('applied')
    expect(problems.join()).toMatch(/observer failed/)
  })
})

describe('network verdicts and notices', () => {
  const doctor = (over: Partial<NetDoctorReport>): NetDoctorReport => ({ at: Date.parse('2026-10-14T19:00:00Z'), checks: [], suggestions: [], ...over })

  it('doctor: the worst suggestion decides the verdict and the headline', () => {
    expect(doctorVerdictEvent(doctor({ suggestions: [] })).data).toMatchObject({ check: 'doctor', verdict: 'ok' })
    const warn = doctorVerdictEvent(doctor({ suggestions: [{ id: 'a', severity: 'warning', title: 'DNS is slow', detail: '' }] }))
    expect(warn.data).toMatchObject({ verdict: 'warn', headline: 'DNS is slow' })
    const bad = doctorVerdictEvent(doctor({ checks: [{ id: 'internet', title: 't', status: 'fail', detail: '' }], suggestions: [{ id: 'b', severity: 'problem', title: 'No internet', detail: '' }] }))
    expect(bad.data).toMatchObject({ verdict: 'problem', headline: 'No internet' })
  })

  it('dns bench: names the fastest row; warns when the one in use is clearly slower', () => {
    const row = (id: string, label: string, rank: number | null, median: number | null) => ({ id, label, servers: [], presetId: null, rank, ok: 5, failed: 0, median, avg: median, p95: median, min: median, max: median, note: null })
    const r: DnsBenchResult = { at: 5, names: [], runs: 5, caveat: '', rows: [row('cloudflare', 'Cloudflare', 1, 10), row('isp', 'ISP default (in use now)', 2, 40)] }
    expect(benchVerdictEvent(r).data).toMatchObject({ check: 'dns-bench', verdict: 'warn', best: 'cloudflare', headline: 'Cloudflare was fastest (10 ms)' })
    expect(benchVerdictEvent({ ...r, rows: [row('x', 'X', null, null)] }).data).toMatchObject({ verdict: 'problem' })
  })

  it('NetqService calls the hooks after a doctor run and a benchmark; a throwing hook is reported, not raised', async () => {
    const seen: string[] = []
    const reported: string[] = []
    const deps: NetqDeps = {
      dataDir: dir,
      scheduler: { setInterval: () => 1, clearInterval: () => undefined },
      probe: async () => 5,
      games: () => [],
      runningGames: () => [],
      readAdapters: async () => [{ interfaceIndex: 4, alias: 'Ethernet', description: 'x', servers: ['192.168.1.1'], isStatic: false }],
      bench: { now: () => 0, createResolver: () => ({ resolve4: async () => ['1.2.3.4'] }) },
      systemDnsServers: () => ['192.168.1.1'],
      readGateway: async () => '192.168.1.1',
      icmp: async () => 2,
      tcp: async () => 15,
      https: async () => ({ ok: true, status: 204, ms: 50, error: null }),
      now: () => 1000,
      send: () => undefined,
      reportError: (m) => reported.push(m),
      onDoctor: (r) => seen.push(`doctor:${r.checks.length}`),
      onBench: (r) => seen.push(`bench:${r.rows.length}`)
    }
    const svc = new NetqService(deps)
    await svc.runDoctor()
    await svc.runDnsBench()
    expect(seen[0]).toBe('doctor:4')
    expect(seen[1]).toMatch(/^bench:\d+$/)

    const svc2 = new NetqService({
      ...deps,
      onDoctor: () => {
        throw new Error('hook broke')
      }
    })
    await expect(svc2.runDoctor()).resolves.toBeDefined()
    expect(reported.join()).toMatch(/hook broke/)
  })

  it('NotificationsService tells the hook once per notice really added (not for a deduped repeat)', () => {
    const added: string[] = []
    let n = 0
    const svc = new NotificationsService({
      filePath: path.join(dir, 'notifications.json'),
      now: () => 1_000,
      newId: () => `n-${n++}`,
      emit: () => undefined,
      onAdded: (x) => added.push(`${x.id}:${x.title}`)
    })
    expect(svc.add('boost', 'Boost applied', 'body')).toBeNull()
    expect(svc.add('boost', 'Boost applied', 'body')).toBeNull() // dedupe window
    expect(added).toEqual(['n-0:Boost applied'])
    expect(noticeEvent('n-0', 'restore', 'Not everything was put back')).toEqual({
      kind: 'note',
      ref: { file: 'notifications.json', id: 'n-0' },
      data: { text: 'Not everything was put back', level: 'problem' }
    })
  })
})

describe('BlackBoxService: settings, retention, clear, reads', () => {
  function service(over: { safeMode?: boolean; openFolder?: (d: string) => Promise<string> } = {}) {
    const problems: string[] = []
    const svc = new BlackBoxService({
      settingsFile: path.join(dir, 'blackbox.json'),
      dir: path.join(dir, 'pcbb'),
      safeMode: over.safeMode ?? false,
      now: () => new Date('2026-10-14T20:00:00.000Z'),
      onProblem: (m) => problems.push(m),
      ...(over.openFolder ? { openFolder: over.openFolder } : {})
    })
    return { svc, problems }
  }

  it('is ON by default and writes; off writes nothing; settings persist', () => {
    const { svc } = service()
    expect(svc.snapshot().settings).toEqual({ enabled: true, retentionDays: 90, maxMegabytes: 200 })
    expect(svc.emit({ kind: 'note', data: { text: 'hello' } }).ok).toBe(true)
    svc.setSettings({ enabled: false })
    expect(svc.emit({ kind: 'note', data: { text: 'nope' } })).toEqual({ ok: false, reason: 'off' })
    expect(queryEvents(path.join(dir, 'pcbb')).events).toHaveLength(1)
    expect(service().svc.snapshot().settings.enabled).toBe(false) // reopened from blackbox.json
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'blackbox.json'), 'utf8'))).toEqual({ version: 1, enabled: false, retentionDays: 90, maxMegabytes: 200 })
  })

  it('a smaller retention takes effect at once; clear removes events but keeps settings', () => {
    const { svc } = service()
    const pcbb = path.join(dir, 'pcbb')
    fs.mkdirSync(pcbb, { recursive: true })
    fs.writeFileSync(path.join(pcbb, 'events-2026-09-01.ndjson'), '')
    fs.writeFileSync(path.join(pcbb, 'events-2026-10-13.ndjson'), '')
    svc.emit({ kind: 'note', data: { text: 'today' } })
    expect(svc.setSettings({ retentionDays: 7 }).days).toEqual(['2026-10-14', '2026-10-13'])
    expect(svc.clear().files).toBe(0)
    expect(svc.snapshot().settings.retentionDays).toBe(7)
    expect(() => svc.setSettings({ retentionDays: 0 })).toThrow()
  })

  it('events() is newest first with a games list; a damaged settings file refuses changes but still records', () => {
    const { svc } = service()
    svc.emit({ kind: 'game.start', game: 'Alpha', data: { exe: 'a.exe' } })
    svc.emit({ kind: 'game.start', game: 'Beta', data: { exe: 'b.exe' } })
    const r = svc.events({ from: null, to: null, game: null, kinds: [], limit: 10 })
    expect(r.events.map((e) => e.game)).toEqual(['Beta', 'Alpha'])
    expect(r.games.sort()).toEqual(['Alpha', 'Beta'])
    expect(svc.events({ from: null, to: null, game: 'Alpha', kinds: ['game.start'], limit: 10 }).events).toHaveLength(1)

    fs.writeFileSync(path.join(dir, 'blackbox.json'), '{ not json')
    const broken = service().svc
    expect(broken.snapshot().loadError).toMatch(/not valid JSON/)
    expect(() => broken.setSettings({ enabled: false })).toThrow(/start fresh/)
    expect(broken.emit({ kind: 'note', data: { text: 'still recorded' } }).ok).toBe(true)
    expect(broken.resetBroken().loadError).toBeNull()
    expect(fs.readdirSync(dir).some((f) => f.startsWith('blackbox.json.broken-'))).toBe(true)
  })

  it('start-up: a changed fingerprint becomes one system.update; the first start is a silent baseline', () => {
    const { svc } = service()
    svc.startup({ osBuild: '10.0.26300', gpuDriver: null, appVersion: '1.0.0' })
    svc.startup({ osBuild: '10.0.26300', gpuDriver: null, appVersion: '1.1.0' })
    const [e] = queryEvents(path.join(dir, 'pcbb'), { kinds: ['system.update'] }).events
    expect(e?.src).toBe('gcc')
    expect(e?.data).toEqual({ changes: [{ field: 'appVersion', from: '1.0.0', to: '1.1.0' }] })
  })

  it('open folder: refused in safe mode, raises on a failure text, passes the folder otherwise', async () => {
    await expect(service({ safeMode: true }).svc.openFolder()).rejects.toThrow(/Safe mode/)
    await expect(service({ openFolder: async () => 'no explorer' }).svc.openFolder()).rejects.toThrow(/no explorer/)
    const opened: string[] = []
    await service({ openFolder: async (d) => (opened.push(d), '') }).svc.openFolder()
    expect(opened).toEqual([path.join(dir, 'pcbb')])
  })
})

describe('Doctor, diagnostics, backup list and IPC', () => {
  const facts = { enabled: true, dir: 'C:\\Users\\fadi\\AppData\\Local\\PCBlackBox', files: 3, bytes: 2_097_152, oldestDay: '2026-10-01', retentionDays: 90, maxMegabytes: 200, writeProblem: null, loadError: null }

  it('the Doctor row says on/off, a write problem and an unusable settings file', () => {
    expect(blackBoxCheck(facts)).toMatchObject({ id: 'blackbox', group: 'data', status: 'pass' })
    expect(blackBoxCheck(facts).detail).toMatch(/3 day file\(s\), 2\.0 MB .*from 2026-10-01/)
    expect(blackBoxCheck({ ...facts, enabled: false }).detail).toMatch(/Switched off/)
    expect(blackBoxCheck({ ...facts, writeProblem: 'EACCES' })).toMatchObject({ status: 'warn' })
    expect(blackBoxCheck({ ...facts, loadError: 'bad json' })).toMatchObject({ status: 'warn' })
  })

  it('diagnostics carry counts and kinds only: no payloads, no paths', () => {
    const latest: PcbbEvent[] = [
      { v: 1, id: '1', t: '2026-10-14T10:00:00.000Z', src: 'gcc', kind: 'note', game: 'Arc Raiders', data: { text: 'secret payload https://x.example/y' } }
    ]
    const lines = blackBoxDiagnosticsLines(facts, latest).join('\n')
    expect(lines).toContain('2026-10-14T10:00:00.000Z gcc note Arc Raiders')
    expect(lines).not.toContain('secret payload')
    expect(lines).not.toContain('fadi')
    const text = buildDiagnostics({
      report: { at: '2026-10-14T10:00:00.000Z', appVersion: '1', safeMode: true, checks: [], counts: { pass: 0, warn: 0, fail: 0 }, restoreStaged: false },
      env: { appName: 'GCC', electron: '1', node: '1', os: 'w', arch: 'x64' },
      log: { lines: [], lineLimit: 200, source: 'helper.log' },
      blackboxLog: blackBoxDiagnosticsLines(facts, latest),
      now: new Date('2026-10-14T10:00:00Z'),
      redact: (t) => t
    })
    expect(text).toContain('PC Black Box (event timeline kept on this PC)')
  })

  it('blackbox.json is in the backup list; its channels are registered and validated', () => {
    expect(DATA_FILE_NAMES).toContain('blackbox.json')
    for (const c of ['blackbox:get', 'blackbox:set', 'blackbox:events', 'blackbox:openFolder', 'blackbox:clear', 'blackbox:resetBroken']) expect(INVOKE_CHANNELS).toContain(c)
    expect(() => validateIpcArgs('blackbox:set', [{ enabled: false }])).not.toThrow()
    expect(() => validateIpcArgs('blackbox:set', [{ retentionDays: 0 }])).toThrow()
    expect(() => validateIpcArgs('blackbox:set', [{ extra: true }])).toThrow()
    expect(() => validateIpcArgs('blackbox:events', [{ from: null, to: null, game: null, kinds: [], limit: 50 }])).not.toThrow()
    expect(() => validateIpcArgs('blackbox:events', [{ from: 'yesterday', to: null, game: null, kinds: [], limit: 50 }])).toThrow()
    expect(() => validateIpcArgs('blackbox:get', [1])).toThrow()
  })
})

describe('Timeline wording and ranges', () => {
  const ev = (kind: string, data: Record<string, unknown>, game?: string): PcbbEvent => ({ v: 1, id: 'x', t: '2026-10-14T10:00:00.000Z', src: 'gcc', kind, data, ...(game ? { game } : {}) })

  it('describes known kinds in plain words and shows unknown kinds instead of hiding them', () => {
    expect(describeEvent(I18N_EN, ev('game.stop', { durationMs: 5_400_000, restore: 'clean' }, 'Arc')).title).toBe('Arc ended after 1 h 30 min')
    expect(describeEvent(I18N_EN, ev('game.stop', { durationMs: 1000, restore: 'problems' }, 'Arc')).tone).toBe('danger')
    expect(describeEvent(I18N_EN, ev('boost.restore', { source: 'dns', ok: false })).tone).toBe('danger')
    expect(describeEvent(I18N_EN, ev('system.update', { changes: [{ field: 'osBuild', from: '1', to: '2' }] })).detail).toBe('osBuild: 1 to 2')
    expect(describeEvent(I18N_EN, ev('gpu.temp', { c: 90 })).title).toMatch(/gpu\.temp.*newer version/)
  })

  it('ranges: all, N days back, or one UTC day', () => {
    const now = Date.parse('2026-10-14T12:00:00Z')
    expect(rangeFor(I18N_EN.t, 'all', now)).toEqual({ from: null, to: null })
    expect(rangeFor(I18N_EN.t, '7', now)).toEqual({ from: '2026-10-07T12:00:00.000Z', to: null })
    expect(rangeFor(I18N_EN.t, '2026-10-13', now)).toEqual({ from: '2026-10-13T00:00:00.000Z', to: '2026-10-14T00:00:00.000Z' })
    expect(() => rangeFor(I18N_EN.t, 'someday', now)).toThrow()
  })
})
