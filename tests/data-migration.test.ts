import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { loadAppData } from '../src/main/data-migration'
import { InvalidDataFileError } from '../src/main/json-file'
import { createDefaultData, DataStore } from '../src/main/store'
import { appDataSchema } from '../src/shared/schemas'
import { legacyDefaultData } from './legacy-data'

const tmpDirs: string[] = []
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-migrate-'))
  tmpDirs.push(d)
  return d
}
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

/** What a data.json written before the library looked like (version 1, no library, no presetId). */
function v1Json(): string {
  const d = legacyDefaultData()
  const settings: Record<string, unknown> = { ...d.settings }
  delete settings['crosshair']
  return JSON.stringify({ version: 1, settings, bypassProfiles: d.bypassProfiles, games: d.games }, null, 2)
}

/** What a data.json written after the library but before the crosshair section looked like (version 2). */
function v2Json(): string {
  const d = legacyDefaultData()
  const settings: Record<string, unknown> = { ...d.settings }
  delete settings['crosshair']
  return JSON.stringify({ version: 2, settings, bypassProfiles: d.bypassProfiles, games: d.games, library: { confirmedExes: { roblox: 'RobloxPlayerBeta.exe' } } }, null, 2)
}

describe('data.json migration, version 1 to 3', () => {
  it('adds the library and the crosshair section, keeps everything else, and backs up the old file byte for byte', () => {
    const dir = tmp()
    const file = path.join(dir, 'data.json')
    const original = v1Json()
    fs.writeFileSync(file, original)

    const r = loadAppData(file)
    expect(r?.migratedFrom).toBe(1)
    expect(r?.backupPath).toBe(`${file}.v1.bak`)
    expect(fs.readFileSync(`${file}.v1.bak`, 'utf8')).toBe(original)

    const onDisk = appDataSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')))
    expect(onDisk.version).toBe(3)
    expect(onDisk.library).toEqual({ confirmedExes: {} })
    expect(onDisk.crosshairs).toEqual([])
    expect(onDisk.settings.crosshair).toEqual(legacyDefaultData().settings.crosshair)
    const before = JSON.parse(original) as ReturnType<typeof createDefaultData>
    expect({ ...onDisk.settings, crosshair: undefined }).toEqual({ ...before.settings, crosshair: undefined })
    expect(onDisk.games).toEqual(before.games)
    expect(onDisk.bypassProfiles).toEqual(before.bypassProfiles)
  })

  it('does not run again on a current file and does not touch it', () => {
    const dir = tmp()
    const file = path.join(dir, 'data.json')
    fs.writeFileSync(file, JSON.stringify(legacyDefaultData(), null, 2))
    const before = fs.readFileSync(file)
    const r = loadAppData(file)
    expect(r?.migratedFrom).toBeNull()
    expect(fs.readFileSync(file).equals(before)).toBe(true)
    expect(fs.existsSync(`${file}.v1.bak`)).toBe(false)
  })

  it('never overwrites an earlier backup', () => {
    const dir = tmp()
    const file = path.join(dir, 'data.json')
    fs.writeFileSync(`${file}.v1.bak`, 'older backup')
    fs.writeFileSync(file, v1Json())
    const r = loadAppData(file, () => 1234)
    expect(r?.backupPath).toBe(`${file}.v1-1234.bak`)
    expect(fs.readFileSync(`${file}.v1.bak`, 'utf8')).toBe('older backup')
  })

  it('leaves an invalid version 1 file alone and raises', () => {
    const dir = tmp()
    const file = path.join(dir, 'data.json')
    const broken = JSON.stringify({ version: 1, settings: {}, bypassProfiles: [], games: [] })
    fs.writeFileSync(file, broken)
    expect(() => loadAppData(file)).toThrow(InvalidDataFileError)
    expect(fs.readFileSync(file, 'utf8')).toBe(broken)
    expect(fs.existsSync(`${file}.v1.bak`)).toBe(false)
  })

  it('raises for an unknown version and for text that is not JSON', () => {
    const dir = tmp()
    const file = path.join(dir, 'data.json')
    fs.writeFileSync(file, JSON.stringify({ ...legacyDefaultData(), version: 4 }))
    expect(() => loadAppData(file)).toThrow(/version/)
    fs.writeFileSync(file, 'nope')
    expect(() => loadAppData(file)).toThrow(/not JSON/)
  })

  it('version 2 gets default crosshair settings and an empty crosshair list, keeps the library, and is backed up as .v2.bak', () => {
    const dir = tmp()
    const file = path.join(dir, 'data.json')
    const original = v2Json()
    fs.writeFileSync(file, original)
    const r = loadAppData(file)
    expect(r?.migratedFrom).toBe(2)
    expect(r?.backupPath).toBe(`${file}.v2.bak`)
    expect(fs.readFileSync(`${file}.v2.bak`, 'utf8')).toBe(original)
    expect(fs.existsSync(`${file}.v1.bak`)).toBe(false)
    const onDisk = appDataSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')))
    expect(onDisk.version).toBe(3)
    expect(onDisk.library.confirmedExes).toEqual({ roblox: 'RobloxPlayerBeta.exe' })
    expect(onDisk.crosshairs).toEqual([])
    expect(onDisk.settings.crosshair).toEqual({ hotkey: 'CommandOrControl+Shift+X', defaultPresetId: null, displayId: null, offsetX: 0, offsetY: 0 })
    // the next open does not migrate again and leaves the file alone
    const before = fs.readFileSync(file)
    expect(loadAppData(file)?.migratedFrom).toBeNull()
    expect(fs.readFileSync(file).equals(before)).toBe(true)
  })

  it('leaves an invalid version 2 file alone and raises', () => {
    const dir = tmp()
    const file = path.join(dir, 'data.json')
    const broken = JSON.stringify({ version: 2, settings: {}, bypassProfiles: [], games: [], library: { confirmedExes: {} } })
    fs.writeFileSync(file, broken)
    expect(() => loadAppData(file)).toThrow(InvalidDataFileError)
    expect(fs.readFileSync(file, 'utf8')).toBe(broken)
    expect(fs.existsSync(`${file}.v2.bak`)).toBe(false)
  })

  it('returns null when there is no file', () => {
    expect(loadAppData(path.join(tmp(), 'data.json'))).toBeNull()
  })

  it('DataStore.open migrates, reports it, and the next open is quiet', () => {
    const dir = tmp()
    const file = path.join(dir, 'data.json')
    fs.writeFileSync(file, v1Json())
    const told: [number, string][] = []
    const store = DataStore.open(file, () => legacyDefaultData(), (from, backup) => told.push([from, backup]))
    expect(store.get().version).toBe(3)
    expect(told).toEqual([[1, `${file}.v1.bak`]])
    const again: unknown[] = []
    DataStore.open(file, () => legacyDefaultData(), (...a) => again.push(a))
    expect(again).toEqual([])
  })

  it('a migrated profile list still accepts presetId on new games', () => {
    const d = legacyDefaultData()
    const g = d.games[0]
    expect(g).toBeDefined()
    expect(appDataSchema.safeParse({ ...d, games: [{ ...g, presetId: 'roblox' }] }).success).toBe(true)
    expect(appDataSchema.safeParse({ ...d, games: [{ ...g, presetId: 'Bad Id' }] }).success).toBe(false)
  })
})
