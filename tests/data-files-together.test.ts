/**
 * The app's data files as a SET: older shapes load without loss, a backup lists every file the app
 * writes, and a backup made before an upgrade still opens after one (restore + migrate together).
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildBackup, parseBackup } from '../src/main/doctor/backup'
import { DATA_FILE_NAMES, DATA_FILES, inspectDataFile } from '../src/main/doctor/data-files'
import { GUIDE_SPEC } from '../src/main/guide/service'
import { MicStore } from '../src/main/mic/mic-store'
import { SESSIONS_SPEC } from '../src/main/sessions/service'
import { VersionedStore } from '../src/main/versioned-store'
import { createDefaultGuideFile } from '../src/shared/guide'
import { defaultMicFile, MIC_DEFAULT_SETTINGS } from '../src/shared/mic'
import { createDefaultSessionsFile } from '../src/shared/sessions'

const dirs: string[] = []
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-files-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

const v1Session = (id: string) => ({
  id,
  gameId: 'cs2',
  gameName: 'Counter-Strike 2',
  exe: 'cs2.exe',
  startedAt: '2026-09-01T10:00:00.000Z',
  endedAt: '2026-09-01T11:00:00.000Z',
  durationMs: 3_600_000,
  applied: { bypass: null, boost: false, gamma: null, overlay: false, crosshair: false },
  restore: 'clean',
  endReason: 'game-exited',
  notes: [],
  problems: [],
  clockWarning: false
})

describe('older files load without losing anything', () => {
  it('sessions.json version 1: every session is kept and gains an empty summary', () => {
    const file = path.join(tmp(), 'sessions.json')
    fs.writeFileSync(file, JSON.stringify({ version: 1, sessions: [v1Session('a'), v1Session('b')], active: [] }))
    const store = VersionedStore.open(file, SESSIONS_SPEC)
    expect(store.loadError).toBeNull()
    expect(store.get().sessions.map((s) => s.id)).toEqual(['a', 'b'])
    expect(store.get().sessions.every((s) => s.summary === null)).toBe(true)
    // the old file is kept next to the new one
    expect(fs.existsSync(`${file}.v1.bak`)).toBe(true)
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).version).toBe(5) // 1 -> 2 summary, 2 -> 3 bottleneck, 3 -> 4 lag switches, 4 -> 5 throttle
  })

  it('sessions.json version 1 arrives AGAIN after an upgrade (an old backup is restored): still opens, both copies kept', () => {
    const file = path.join(tmp(), 'sessions.json')
    fs.writeFileSync(file, JSON.stringify({ version: 1, sessions: [v1Session('first')], active: [] }))
    VersionedStore.open(file, SESSIONS_SPEC) // upgrade 1: writes sessions.json.v1.bak
    // The owner restores an old backup: a version 1 file is back, and the .v1.bak from the first upgrade still exists.
    fs.writeFileSync(file, JSON.stringify({ version: 1, sessions: [v1Session('restored')], active: [] }))
    const store = VersionedStore.open(file, SESSIONS_SPEC) // must not throw (it used to: EEXIST on the second copy)
    expect(store.loadError).toBeNull()
    expect(store.get().sessions.map((s) => s.id)).toEqual(['restored'])
    // neither older copy was overwritten
    const baks = fs.readdirSync(path.dirname(file)).filter((n) => n.startsWith('sessions.json.v1'))
    expect(baks.length).toBe(2)
    expect(JSON.parse(fs.readFileSync(`${file}.v1.bak`, 'utf8')).sessions[0].id).toBe('first')
  })

  it('guide.json from before the Set up card (only the two original keys) loads', () => {
    const file = path.join(tmp(), 'guide.json')
    fs.writeFileSync(file, JSON.stringify({ version: 1, boostGuideOpen: false, tourSeenVersion: 1 }))
    const store = VersionedStore.open(file, GUIDE_SPEC)
    expect(store.loadError).toBeNull()
    expect(store.get()).toEqual({ version: 1, boostGuideOpen: false, tourSeenVersion: 1 })
    expect(store.get().setupSkipped).toBeUndefined()
  })

  it('mic.json from before per-game presets and the restore copy loads with both empty', () => {
    const file = path.join(tmp(), 'mic.json')
    const legacy = defaultMicFile() as unknown as { app: Record<string, unknown> }
    delete legacy.app['gamePresets']
    delete legacy.app['gameRestore']
    fs.writeFileSync(file, JSON.stringify(legacy))
    const store = MicStore.open(file)
    expect(store.get().app.gamePresets).toEqual({})
    expect(store.get().app.gameRestore).toBeNull()
    expect(store.get().settings).toEqual(MIC_DEFAULT_SETTINGS)
  })

  it('mic.json keeps the keys of an imported micboost file it does not know', () => {
    const file = path.join(tmp(), 'mic.json')
    fs.writeFileSync(file, JSON.stringify({ ...defaultMicFile(), extra: { future_knob: 7, nested: { a: [1, 2] } } }))
    expect(MicStore.open(file).get().extra).toEqual({ future_knob: 7, nested: { a: [1, 2] } })
  })
})

describe('the backup covers every file the app writes', () => {
  it('lists the data files by name, with no duplicates', () => {
    expect(new Set(DATA_FILE_NAMES).size).toBe(DATA_FILE_NAMES.length)
    for (const n of ['data.json', 'mic.json', 'sounds.json', 'tools.json', 'bypass-extra.json', 'sessions.json', 'quick.json', 'netq.json', 'boost2.json', 'boost-compare.json', 'autotune.json', 'startup.json', 'display.json', 'notifications.json', 'guide.json']) {
      expect(DATA_FILE_NAMES, `${n} is a data file`).toContain(n)
    }
  })

  it('every json file name the source writes is either a listed data file or knowingly left out', () => {
    // Records that exist only while something is changed, secrets, and files owned by other programs.
    const leftOut = new Set([
      'anti-cheat-table.json', // acgate: a read-only table shipped in resources/, never written
      'boost-session.json',
      'boost2-session.json',
      'dns-snapshot.json',
      'gamma-restore.json',
      'helper-session.json',
      'mic-engine.json',
      'settings.json', // micboost's own file (read only)
      'manifest.json', // inside a staged restore
      'index.json', // the shipped preset index
      'restore.gcc-backup.json',
      'config.json', // saferun: the recorder's settings inside one run's throwaway folder (saferun\<id>\guest)
      'done.json', // saferun: the recorder's finish note inside one run's results folder
      'state.json' // deps: when the VB-Cable installer last finished, kept in the downloads folder for the restart check
    ])
    const root = path.join(__dirname, '..', 'src')
    const found = new Set<string>()
    const walk = (d: string): void => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const f = path.join(d, e.name)
        if (e.isDirectory()) walk(f)
        else if (/\.tsx?$/.test(e.name)) for (const m of fs.readFileSync(f, 'utf8').matchAll(/['"]([a-z0-9][a-z0-9-]*\.json)['"]/g)) found.add(m[1] as string)
      }
    }
    walk(root)
    const unknown = [...found].filter((n) => !DATA_FILE_NAMES.includes(n) && !leftOut.has(n))
    expect(unknown, 'a new data file must be added to doctor/data-files.ts (so it is backed up) or to the left-out list with a reason').toEqual([])
  })

  it('a backup of defaults of every file builds, parses back and each file inspects as ok', () => {
    const defaults: Record<string, unknown> = {
      'mic.json': defaultMicFile(),
      'sessions.json': createDefaultSessionsFile(),
      'guide.json': createDefaultGuideFile()
    }
    const files = Object.entries(defaults).map(([name, v]) => ({ name, content: JSON.stringify(v, null, 2) }))
    const { text } = buildBackup({ files, appVersion: '0.1.0', now: new Date('2026-10-14T10:00:00Z') })
    const back = parseBackup(text)
    expect(back.files.map((f) => f.name).sort()).toEqual(Object.keys(defaults).sort())
    for (const f of back.files) {
      const spec = DATA_FILES.find((s) => s.name === f.name)
      if (!spec) throw new Error(`${f.name} has no spec`)
      expect(inspectDataFile(spec, f.content).state, f.name).toBe('ok')
    }
  })

  it('a version 1 sessions.json inside a backup is accepted (it is upgraded at the next start)', () => {
    const content = JSON.stringify({ version: 1, sessions: [v1Session('a')], active: [] })
    const { text } = buildBackup({ files: [{ name: 'sessions.json', content }], appVersion: '0.1.0', now: new Date() })
    expect(parseBackup(text).files[0]?.content).toBe(content)
  })
})
