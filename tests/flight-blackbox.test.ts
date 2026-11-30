/**
 * Flight recorder -> PC Black Box: every incident of a finished session becomes one compact
 * perf.hitch line with a reference, never a copy of the incident; the neighbourhood read finds what
 * else happened. Real writer and reader in a throwaway folder (never the real PCBlackBox).
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { hitchEvents, sessionHooksWithBlackBox } from '../src/main/blackbox/adapter'
import { BlackBoxService } from '../src/main/blackbox/service'
import { SessionsService } from '../src/main/sessions/service'
import { createDefaultData } from '../src/main/store'
import { describeEvent } from '../src/shared/blackbox-logic'
import { MAX_LINE_BYTES, eventsAround, queryEvents } from '../src/shared/pcbb'
import { type LagIncident } from '../src/shared/lag'
import type { GameProfile } from '../src/shared/schemas'
import { emptyApplied } from '../src/shared/sessions'
import { i18nFor } from '../src/shared/i18n'

const I18N_EN = i18nFor('en')

let dir: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-flight-bb-'))
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

function incident(over: Partial<LagIncident> = {}): LagIncident {
  return {
    id: 'l-abc-0',
    at: '2026-10-14T18:10:00.000Z',
    kind: 'frametime',
    value: 168,
    normal: 7,
    seconds: 1,
    verdict: 'dominant',
    headline: 'A frame took 168 ms (usually about 7 ms). The disk was 100% busy; that is the most likely reason.',
    details: ['Also: whole CPU was at 40%.'],
    causes: [
      { kind: 'disk', score: 0.9, confidence: 0.82, text: 'The disk was 100% busy with 9 requests waiting, mostly TiWorker.exe', evidence: ['disk 100% busy', 'disk queue 9.0', "'TiWorker' 95.0 MB/s of disk traffic"] },
      { kind: 'cpu-process', score: 0.5, confidence: 0.31, text: "TiWorker.exe was using about 38% of the CPU (almost nothing just before)", evidence: ["CPU 'TiWorker' 38% for 6 s"] },
      { kind: 'throttle', score: 0.45, confidence: 0.2, text: 'Windows held the CPU at 70% of its speed (a heat or power limit)' },
      { kind: 'memory', score: 0.4, confidence: 0.1, text: 'Memory was tight: only 900 MB of memory was free' }
    ],
    suspects: [{ name: 'TiWorker', what: 'disk', share: 98 }],
    suggestion: 'Windows Update ran during the game: pause updates while gaming.',
    timeline: { startOffset: -10, frametimeMs: Array(16).fill(8), fps: Array(16).fill(140), pingMs: Array(16).fill(20), cpu: Array(16).fill(30), gpu: Array(16).fill(70), disk: Array(16).fill(5) },
    ...over
  }
}

function game(): GameProfile {
  const base = createDefaultData().games[0] as GameProfile
  return { ...base, id: 'arc', name: 'Arc Raiders', exe: 'arc.exe' }
}

function setup(incidents: LagIncident[]) {
  const t = Date.parse('2026-10-14T18:00:00.000Z')
  let now = t
  let n = 0
  const svc = new SessionsService({
    filePath: path.join(dir, 'sessions.json'),
    safeMode: false,
    now: () => now,
    newId: () => `s-${n++}`,
    emit: () => undefined,
    chooseExportPath: async () => null,
    incidentsFor: () => incidents
  })
  const problems: string[] = []
  const bb = new BlackBoxService({
    settingsFile: path.join(dir, 'blackbox.json'),
    dir: path.join(dir, 'pcbb'),
    safeMode: false,
    now: () => new Date(now),
    onProblem: (m) => problems.push(m)
  })
  const hooks = sessionHooksWithBlackBox(svc, bb, (m) => problems.push(m))
  return { svc, bb, hooks, problems, advance: (ms: number) => (now += ms) }
}

describe('perf.hitch emission', () => {
  it('writes one compact line per incident with a ref to sessions.json and the top three causes only', () => {
    const c = setup([incident()])
    c.hooks.gameStarted(game(), emptyApplied())
    c.advance(1_800_000)
    c.hooks.gameExited(game(), emptyApplied(), [], null)
    expect(c.problems).toEqual([])

    const events = queryEvents(path.join(dir, 'pcbb'), { kinds: ['perf.hitch'] }).events
    expect(events).toHaveLength(1)
    const e = events[0]
    expect(e).toMatchObject({ kind: 'perf.hitch', game: 'Arc Raiders', sessionId: 's-0', t: '2026-10-14T18:10:00.000Z', ref: { file: 'sessions.json', id: 'l-abc-0' } })
    const d = e?.data as { ms: number; what: string; verdict: string; cause: string; causes: { kind: string; confidence: number; text: string }[] }
    expect(d.ms).toBe(168)
    expect(d.what).toBe('frametime')
    expect(d.verdict).toBe('dominant')
    expect(d.cause).toBe('disk 82%')
    expect(d.causes.map((x) => [x.kind, x.confidence])).toEqual([
      ['disk', 0.82],
      ['cpu-process', 0.31],
      ['throttle', 0.2]
    ])
    // references, not payload copies: none of the owner's fields ride along
    expect(Object.keys(d).sort()).toEqual(['cause', 'causes', 'ms', 'seconds', 'verdict', 'what'])
    expect(JSON.stringify(e)).not.toContain('timeline')
    expect(JSON.stringify(e)).not.toContain('suspects')
    expect(JSON.stringify(e)).not.toContain('evidence')
    // the owner's file still has the whole incident the ref points at
    expect(c.svc.finished('s-0')?.incidents?.[0]?.id).toBe('l-abc-0')
  })

  it('every line of the file stays under the size where concurrent appends stay whole', () => {
    const many = Array.from({ length: 30 }, (_v, i) =>
      incident({ id: `l-${i}`, at: new Date(Date.parse('2026-10-14T18:01:00.000Z') + i * 20_000).toISOString(), headline: 'x'.repeat(240) })
    )
    const c = setup(many)
    c.hooks.gameStarted(game(), emptyApplied())
    c.advance(1_800_000)
    c.hooks.gameExited(game(), emptyApplied(), [], null)
    const files = fs.readdirSync(path.join(dir, 'pcbb')).filter((f) => f.endsWith('.ndjson'))
    const lines = files.flatMap((f) => fs.readFileSync(path.join(dir, 'pcbb', f), 'utf8').split('\n').filter((l) => l !== ''))
    const hitches = lines.filter((l) => l.includes('"perf.hitch"'))
    expect(hitches).toHaveLength(30)
    for (const l of hitches) expect(Buffer.byteLength(l, 'utf8')).toBeLessThan(MAX_LINE_BYTES)
    expect(Math.max(...hitches.map((l) => Buffer.byteLength(l, 'utf8')))).toBeLessThan(1200)
  })

  it('a session without incidents adds nothing; a nothing-obvious incident carries no causes', () => {
    expect(hitchEvents({ id: 's', gameName: 'G', incidents: [] } as never)).toEqual([])
    const e = hitchEvents({ id: 's', gameName: 'G', incidents: [incident({ verdict: 'nothing-obvious', causes: [], suspects: [] })] } as never)[0]
    expect(e?.data).not.toHaveProperty('causes')
    expect(e?.data).not.toHaveProperty('cause')
  })

  it('an FPS drop reports its duration as the length', () => {
    const e = hitchEvents({ id: 's', gameName: 'G', incidents: [incident({ kind: 'fps-drop', value: 40, normal: 140, seconds: 7 })] } as never)[0]
    expect(e?.data).toMatchObject({ ms: 7000, what: 'fps-drop', seconds: 7 })
  })

  it('the Timeline words it with the top cause and how sure it is', () => {
    const e = hitchEvents({ id: 's', gameName: 'Arc Raiders', incidents: [incident()] } as never)[0]
    const line = describeEvent(I18N_EN, { v: 1, id: 'x', t: '2026-10-14T18:10:00.000Z', src: 'gcc', kind: 'perf.hitch', game: 'Arc Raiders', data: e?.data ?? {} })
    expect(line.title).toBe('Arc Raiders hitched for 168 ms')
    expect(line.detail).toMatch(/disk was 100% busy.*82% sure/)
  })
})

describe('cross-link: what else happened within two minutes', () => {
  it('finds the game start and a change made near the incident, closest first, and not the faraway ones', () => {
    const c = setup([incident()])
    c.advance(10 * 60_000)
    c.bb.emit({ kind: 'game.start', t: '2026-10-14T18:09:00.000Z', game: 'Arc Raiders', data: { exe: 'arc.exe' } })
    c.bb.emit({ kind: 'boost.apply', t: '2026-10-14T18:09:50.000Z', game: 'Arc Raiders', data: { source: 'boost', label: 'Power plan set to High performance' } })
    c.bb.emit({ kind: 'system.update', t: '2026-10-14T17:30:00.000Z', data: { changes: [{ field: 'gpuDriver', from: '1', to: '2' }] } })
    const near = eventsAround(path.join(dir, 'pcbb'), '2026-10-14T18:10:00.000Z', 120_000, { limit: 60 })
    expect(near.map((x) => x.kind)).toEqual(['boost.apply', 'game.start'])
  })
})
