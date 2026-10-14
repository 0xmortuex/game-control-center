/** sessions.json: persistence, crash recovery across a restart, the 500 limit, clear, export, a damaged file. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { GameProfile } from '../src/shared/schemas'
import { emptyApplied, MAX_SESSIONS, SESSIONS_FILE_VERSION, type SessionsSnapshot } from '../src/shared/sessions'
import { SessionsService } from '../src/main/sessions/service'
import { createDefaultData } from '../src/main/store'
import { parseVersioned, VersionedFileError } from '../src/main/versioned-store'
import { SESSIONS_SPEC } from '../src/main/sessions/service'

const MIN = 60_000
const T0 = Date.parse('2026-10-13T18:00:00.000Z')

let dir: string
let file: string
let t: number
let seq: number
let emitted: SessionsSnapshot[]
let exportTo: string | null | Error

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-sessions-'))
  file = path.join(dir, 'sessions.json')
  t = T0
  seq = 0
  emitted = []
  exportTo = path.join(dir, 'export.csv')
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

function open(): SessionsService {
  return new SessionsService({
    filePath: file,
    safeMode: false,
    now: () => t,
    newId: () => `s-${seq++}`,
    emit: (s) => emitted.push(s),
    chooseExportPath: async () => {
      if (exportTo instanceof Error) throw exportTo
      return exportTo
    }
  })
}

function game(id = 'roblox', name = 'Roblox'): GameProfile {
  const base = createDefaultData().games[0]
  if (!base) throw new Error('no default game')
  return { ...base, id, name, exe: `${id}.exe` }
}

describe('writing the history', () => {
  it('a missing file is empty and nothing is written until a game runs', () => {
    const s = open()
    expect(s.snapshot().sessions).toEqual([])
    expect(fs.existsSync(file)).toBe(false)
  })

  it('writes the running session at start (for crash recovery) and the finished one at exit', () => {
    const s = open()
    s.gameStarted(game(), emptyApplied())
    const during = JSON.parse(fs.readFileSync(file, 'utf8'))
    expect(during).toMatchObject({ version: SESSIONS_FILE_VERSION, sessions: [], active: [{ gameId: 'roblox' }] })
    t += 30 * MIN
    s.gameExited(game(), { ...emptyApplied(), boost: true }, [])
    const after = JSON.parse(fs.readFileSync(file, 'utf8'))
    expect(after.active).toEqual([])
    expect(after.sessions).toHaveLength(1)
    expect(after.sessions[0]).toMatchObject({ durationMs: 30 * MIN, restore: 'clean', applied: { boost: true } })
    expect(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([])
    expect(emitted.at(-1)?.sessions).toHaveLength(1)
  })

  it('shows the newest session first', () => {
    const s = open()
    s.gameStarted(game('a', 'A'), emptyApplied())
    t += MIN
    s.gameExited(game('a', 'A'), emptyApplied(), [])
    s.gameStarted(game('b', 'B'), emptyApplied())
    t += MIN
    s.gameExited(game('b', 'B'), emptyApplied(), [])
    expect(s.snapshot().sessions.map((r) => r.gameId)).toEqual(['b', 'a'])
  })

  it('the heartbeat moves the last-seen time and writes it', () => {
    const s = open()
    s.gameStarted(game(), emptyApplied())
    t += 7 * MIN
    s.tick()
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).active[0].lastSeenAt).toBe('2026-10-13T18:07:00.000Z')
  })

  it('keeps only the last 500 sessions', () => {
    const s = open()
    for (let i = 0; i < MAX_SESSIONS + 5; i++) {
      s.gameStarted(game(), emptyApplied())
      t += MIN
      s.gameExited(game(), emptyApplied(), [])
    }
    const snap = s.snapshot()
    expect(snap.sessions).toHaveLength(MAX_SESSIONS)
    // The oldest five were dropped: the oldest kept is the sixth ever recorded.
    expect(snap.sessions.at(-1)?.id).toBe('s-5')
    expect(snap.sessions[0]?.id).toBe(`s-${MAX_SESSIONS + 4}`)
  })

  it('the app quitting closes running games after the restore', () => {
    const s = open()
    s.gameStarted(game(), emptyApplied())
    t += 5 * MIN
    s.shutdown([])
    expect(s.snapshot().sessions[0]).toMatchObject({ endReason: 'app-quit', restore: 'clean', durationMs: 5 * MIN })
    expect(s.snapshot().active).toEqual([])
  })
})

describe('after a crash', () => {
  it('the next start closes the left-over session at its last heartbeat as "recovered at next start"', () => {
    const first = open()
    first.gameStarted(game(), { ...emptyApplied(), gamma: 'light' })
    t += 12 * MIN
    first.tick() // last heartbeat; then the app dies (no exit, no shutdown)
    t += 3 * MIN // time passes before the next start
    const second = open()
    const closed = second.recoverOnStartup(['The screen gamma was put back at the next start.'], [])
    expect(closed).toHaveLength(1)
    expect(closed[0]).toMatchObject({ durationMs: 12 * MIN, restore: 'recovered', endReason: 'recovered', applied: { gamma: 'light' } })
    const snap = second.snapshot()
    expect(snap.sessions).toHaveLength(1)
    expect(snap.active).toEqual([])
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).active).toEqual([])
    // A third start finds nothing left to recover.
    expect(open().recoverOnStartup([], [])).toEqual([])
  })
})

describe('clear and export', () => {
  it('clear removes finished sessions but not the one running now', () => {
    const s = open()
    s.gameStarted(game('a', 'A'), emptyApplied())
    t += MIN
    s.gameExited(game('a', 'A'), emptyApplied(), [])
    s.gameStarted(game('b', 'B'), emptyApplied())
    const snap = s.clear()
    expect(snap.sessions).toEqual([])
    expect(snap.active.map((a) => a.gameId)).toEqual(['b'])
    t += MIN
    s.gameExited(game('b', 'B'), emptyApplied(), [])
    expect(s.snapshot().sessions).toHaveLength(1)
  })

  it('exports a CSV where the user chose, atomically, and returns the path', async () => {
    const s = open()
    s.gameStarted(game('a', 'Name, with comma'), emptyApplied())
    t += 2 * MIN
    s.gameExited(game('a', 'Name, with comma'), emptyApplied(), [])
    const out = await s.exportCsv()
    expect(out).toBe(exportTo)
    const text = fs.readFileSync(out as string, 'utf8')
    expect(text).toContain('"Name, with comma",a.exe')
    expect(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([])
  })

  it('a cancelled export writes nothing and says so (null)', async () => {
    exportTo = null
    const s = open()
    expect(await s.exportCsv()).toBeNull()
    expect(fs.existsSync(path.join(dir, 'export.csv'))).toBe(false)
  })

  it('a refused export raises instead of pretending', async () => {
    exportTo = new Error('Safe mode: file dialogs are disabled.')
    await expect(open().exportCsv()).rejects.toThrow(/Safe mode/)
  })
})

describe('a damaged or newer file', () => {
  it('is not overwritten: changes raise, the snapshot says why, and reset moves it aside', () => {
    fs.writeFileSync(file, '{ not json')
    const s = open()
    expect(s.snapshot().loadError).toMatch(/not valid JSON/)
    expect(() => s.gameStarted(game(), emptyApplied())).toThrow(/Keep a copy and start fresh/)
    expect(fs.readFileSync(file, 'utf8')).toBe('{ not json')
    s.resetBroken()
    expect(s.snapshot().loadError).toBeNull()
    expect(fs.readdirSync(dir).some((f) => f.startsWith('sessions.json.broken-'))).toBe(true)
  })

  it('refuses a file from a newer app with a clear sentence', () => {
    fs.writeFileSync(file, JSON.stringify({ version: 6, sessions: [], active: [] }))
    expect(open().snapshot().loadError).toMatch(/newer version/)
    expect(() => parseVersioned(SESSIONS_SPEC, { version: 6 })).toThrow(VersionedFileError)
  })

  it('names the first schema problem', () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, sessions: [{ id: 'x' }], active: [] }))
    expect(open().snapshot().loadError).toMatch(/sessions\.0\./)
  })
})
