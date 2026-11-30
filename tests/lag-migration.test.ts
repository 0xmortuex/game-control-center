/** sessions.json version 3: old files upgrade, incidents are optional, the service attaches and bounds them. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { emptyApplied, SESSIONS_FILE_VERSION, sessionsFileSchema, sessionSchema, type SessionRecord } from '../src/shared/sessions'
import { defaultLagSettings, MAX_INCIDENTS_TOTAL, type LagIncident } from '../src/shared/lag'
import { SESSIONS_MIGRATIONS, SESSIONS_SPEC, SessionsService } from '../src/main/sessions/service'
import { parseVersioned } from '../src/main/versioned-store'
import { createDefaultData } from '../src/main/store'
import { LagTracker } from '../src/shared/lag-engine'
import { run } from './lag-fixtures'
import type { GameProfile } from '../src/shared/schemas'
import { i18nFor } from '../src/shared/i18n'

const I18N_EN = i18nFor('en')

const T = Date.parse('2026-10-14T20:00:00.000Z')

function oldSession(id: string): Record<string, unknown> {
  return {
    id,
    gameId: 'g',
    gameName: 'Game',
    exe: 'game.exe',
    startedAt: new Date(T).toISOString(),
    endedAt: new Date(T + 60_000).toISOString(),
    durationMs: 60_000,
    applied: emptyApplied(),
    restore: 'clean',
    endReason: 'game-exited',
    problems: [],
    notes: [],
    clockWarning: false,
    summary: null
  }
}

function incident(id: string): LagIncident {
  const t = new LagTracker({ i18n: I18N_EN,  sensitivity: 'normal', newId: () => id })
  for (const s of run(0, 60, (i) => (i === 40 ? { frametimeMs: 150 } : null))) t.push(s)
  t.flush()
  const inc = t.completed()[0]
  if (!inc) throw new Error('fixture produced no incident')
  return inc
}

let dir: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-lag-'))
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

describe('migration', () => {
  it('this is version 5', () => {
    expect(SESSIONS_FILE_VERSION).toBe(5)
  })

  it('upgrades a version 2 file: sessions kept as they are, switches added (on, Normal)', () => {
    const v2 = { version: 2, sessions: [oldSession('a'), oldSession('b')], active: [] }
    const r = parseVersioned(SESSIONS_SPEC, v2).file
    expect(r.version).toBe(5)
    expect(r.sessions).toHaveLength(2)
    expect(r.sessions[0]?.incidents).toBeUndefined()
    expect(r.lag).toEqual(defaultLagSettings())
  })

  it('upgrades a version 1 file all the way (summary first, then the switches)', () => {
    const s = oldSession('a')
    delete s['summary']
    const r = parseVersioned(SESSIONS_SPEC, { version: 1, sessions: [s], active: [] }).file
    expect(r.version).toBe(5)
    expect(r.sessions[0]?.summary).toBeNull()
    expect(r.lag.enabled).toBe(true)
  })

  it('a session without incidents is valid and a session with them validates their shape', () => {
    expect(sessionSchema.safeParse(oldSession('a')).success).toBe(true)
    expect(sessionSchema.safeParse({ ...oldSession('a'), incidents: [incident('i1')] }).success).toBe(true)
    expect(sessionSchema.safeParse({ ...oldSession('a'), incidents: [{ ...incident('i1'), kind: 'made-up' }] }).success).toBe(false)
    // Unknown fields are refused (strict), so a path or command line cannot ride along.
    expect(sessionSchema.safeParse({ ...oldSession('a'), incidents: [{ ...incident('i1'), commandLine: 'C:\\x\\y.exe --a' }] }).success).toBe(false)
  })

  it('the migrations table has the 3 -> 4 step and it leaves a non-object alone', () => {
    expect(SESSIONS_MIGRATIONS[3]?.(5)).toBe(5)
  })

  it('a version 5 file round-trips through the schema', () => {
    const f = { version: 5, sessions: [{ ...oldSession('a'), incidents: [incident('i1')] }], active: [], lag: { enabled: false, sensitivity: 'high' } }
    expect(sessionsFileSchema.parse(f)).toEqual(f)
  })
})

describe('service', () => {
  function game(): GameProfile {
    const base = createDefaultData().games[0]
    if (!base) throw new Error('no default game')
    return { ...base, id: 'g', name: 'Game', exe: 'game.exe' }
  }

  function open(incidentsFor?: (gameId: string) => LagIncident[]): SessionsService {
    let n = 0
    return new SessionsService({
      filePath: path.join(dir, 'sessions.json'),
      safeMode: false,
      now: () => T + n++ * 1000,
      newId: () => `s-${n++}`,
      emit: () => undefined,
      chooseExportPath: async () => null,
      ...(incidentsFor ? { incidentsFor } : {})
    })
  }

  it('writes the incidents of a run into its session record and nothing for a run without any', () => {
    const svc = open((id) => (id === 'g' ? [incident('i1'), incident('i2')] : []))
    svc.gameStarted(game(), emptyApplied())
    svc.gameExited(game(), emptyApplied(), [])
    const saved = svc.snapshot().sessions[0] as SessionRecord
    expect(saved.incidents?.map((i) => i.id)).toEqual(['i1', 'i2'])

    const none = open(() => [])
    none.gameStarted(game(), emptyApplied())
    none.gameExited(game(), emptyApplied(), [])
    expect(none.snapshot().sessions[0]?.incidents).toBeUndefined()
  })

  it('app quit closes the session with its incidents too', () => {
    const svc = open(() => [incident('i1')])
    svc.gameStarted(game(), emptyApplied())
    svc.shutdown([])
    expect(svc.snapshot().sessions[0]?.incidents).toHaveLength(1)
  })

  it('bounds the whole history by dropping the oldest incidents', () => {
    const many = (n: number): LagIncident[] => Array.from({ length: n }, (_, i) => ({ ...incident(`i${i}`), id: `i${i}` }))
    const svc = open(() => many(30))
    const need = Math.ceil(MAX_INCIDENTS_TOTAL / 30) + 3
    for (let i = 0; i < need; i++) {
      svc.gameStarted(game(), emptyApplied())
      svc.gameExited(game(), emptyApplied(), [])
    }
    const total = svc.snapshot().sessions.reduce((n, s) => n + (s.incidents?.length ?? 0), 0)
    expect(total).toBeLessThanOrEqual(MAX_INCIDENTS_TOTAL)
    expect(svc.snapshot().sessions).toHaveLength(need)
    // The newest session keeps all of its own.
    expect(svc.snapshot().sessions[0]?.incidents).toHaveLength(30)
  })

  it('settings persist across a reopen and are in the snapshot', () => {
    const svc = open()
    expect(svc.snapshot().lag).toEqual({ enabled: true, sensitivity: 'normal' })
    svc.setLagSettings({ enabled: false, sensitivity: 'low' })
    const again = open()
    expect(again.snapshot().lag).toEqual({ enabled: false, sensitivity: 'low' })
  })

  it('Clear incidents removes them from every session and keeps the sessions', () => {
    const svc = open(() => [incident('i1')])
    for (let i = 0; i < 3; i++) {
      svc.gameStarted(game(), emptyApplied())
      svc.gameExited(game(), emptyApplied(), [])
    }
    const r = svc.clearIncidents()
    expect(r.removed).toBe(3)
    expect(r.snapshot.sessions).toHaveLength(3)
    expect(r.snapshot.sessions.every((s) => s.incidents === undefined)).toBe(true)
  })

  it('opens a version 2 file on disk and upgrades it', () => {
    fs.writeFileSync(path.join(dir, 'sessions.json'), JSON.stringify({ version: 2, sessions: [oldSession('old')], active: [] }))
    const svc = open()
    expect(svc.loadError).toBeNull()
    expect(svc.snapshot().sessions[0]?.id).toBe('old')
    expect(svc.snapshot().lag.enabled).toBe(true)
  })
})
