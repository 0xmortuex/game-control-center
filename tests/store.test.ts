import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { addRobloxPreset, applySettingsPatch, createDefaultData, DataStore, removeBypassProfile, removeGame, ROBLOX_PRESET_PROFILE_ID, upsertBypassProfile, upsertGame } from '../src/main/store'
import { ROBLOX_PRESET_ARGS } from '../src/main/bypass/winws-args'
import { InvalidDataFileError, readJsonFile, removeFile, writeJsonFile } from '../src/main/json-file'
import { appDataSchema, type GameProfile } from '../src/shared/schemas'
import { legacyDefaultData } from './legacy-data'

const tmpDirs: string[] = []
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-test-'))
  tmpDirs.push(d)
  return d
}
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

const game = (over: Partial<GameProfile> = {}): GameProfile => ({
  id: 'valorant',
  name: 'Valorant',
  exe: 'VALORANT.exe',
  bypassProfileId: null,
  boost: { enabled: true, auto: false, closeApps: ['Discord.exe'], suspendApps: [], raisePriority: true, powerPlan: 'high', relaunchClosed: true },
  gammaPreset: 'off',
  overlay: true,
  ...over
})

describe('default data for a new install', () => {
  const own = 'C:\\Users\\x\\AppData\\Roaming\\game-control-center\\zapret'

  it('is valid, points the Zapret folder at the given (app-owned) folder and seeds nothing personal', () => {
    const d = createDefaultData(own)
    expect(appDataSchema.safeParse(d).success).toBe(true)
    expect(d.settings.zapretDir).toBe(own)
    expect(d.games).toEqual([])
    expect(d.bypassProfiles.map((p) => p.id)).toEqual(['discord'])
    expect(JSON.stringify(d)).not.toMatch(/roblox|zapret-v72/i)
    expect(d.settings.pingTargets.map((t) => t.host)).toEqual(['1.1.1.1', '8.8.8.8', 'discord.com', '9.9.9.9'])
  })

  it('a new data.json on disk gets exactly these defaults', () => {
    const file = path.join(tmp(), 'data.json')
    DataStore.open(file, () => createDefaultData(own))
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(createDefaultData(own))
  })

  it('the Roblox preset adds one ordinary, deletable "Roblox" profile', () => {
    const d = addRobloxPreset(createDefaultData(own))
    const p = d.bypassProfiles.find((x) => x.id === ROBLOX_PRESET_PROFILE_ID)
    expect(p).toEqual({ id: 'roblox', name: 'Roblox', args: [...ROBLOX_PRESET_ARGS], builtIn: false })
    expect(d.games).toEqual([])
    expect(removeBypassProfile(d, 'roblox').bypassProfiles.map((x) => x.id)).toEqual(['discord'])
  })

  it('the Roblox preset refuses to replace an existing "roblox" profile (the owner\'s stays as it is)', () => {
    expect(() => addRobloxPreset(legacyDefaultData())).toThrow(/already a bypass profile with the id "roblox" \("Roblox \(owner preset\)"\)/)
  })
})

describe('an existing data.json is never changed by the new defaults', () => {
  it('a store written by an earlier version (Roblox owner preset, C:\\zapret-v72.10) opens byte for byte unchanged', () => {
    const file = path.join(tmp(), 'data.json')
    const before = JSON.stringify(legacyDefaultData(), null, 2)
    fs.writeFileSync(file, before)
    const s = DataStore.open(file, () => {
      throw new Error('defaults must not be used when the file exists')
    })
    expect(s.get()).toEqual(legacyDefaultData())
    expect(s.get().settings.zapretDir).toBe('C:\\zapret-v72.10')
    expect(s.get().bypassProfiles.find((p) => p.id === 'roblox')).toMatchObject({ name: 'Roblox (owner preset)', builtIn: true })
    expect(fs.readFileSync(file, 'utf8')).toBe(before)
    expect(fs.readdirSync(path.dirname(file))).toEqual(['data.json']) // no migration, no backup
  })

  it('an older version-2 store is migrated without losing its Roblox game, profile, ping target or Zapret folder', () => {
    const file = path.join(tmp(), 'data.json')
    const v2 = JSON.parse(JSON.stringify(legacyDefaultData())) as Record<string, unknown> & { settings: Record<string, unknown> }
    delete v2['crosshairs']
    delete v2.settings['crosshair']
    fs.writeFileSync(file, JSON.stringify({ ...v2, version: 2 }))
    const d = DataStore.open(file, () => createDefaultData('C:\\unused')).get()
    expect(d.settings.zapretDir).toBe('C:\\zapret-v72.10')
    expect(d.games.map((g) => g.id)).toEqual(['roblox'])
    expect(d.bypassProfiles.map((p) => p.name)).toEqual(['Roblox (owner preset)', 'Discord'])
    expect(d.settings.pingTargets.some((t) => t.host === 'roblox.com')).toBe(true)
  })
})

describe('store operations', () => {
  it('adds and replaces games, rejects duplicate exes and unknown bypass profiles', () => {
    let d = upsertGame(legacyDefaultData(), game())
    expect(d.games).toHaveLength(2)
    d = upsertGame(d, game({ name: 'Valorant 2' }))
    expect(d.games.find((g) => g.id === 'valorant')?.name).toBe('Valorant 2')
    expect(() => upsertGame(d, game({ id: 'other', exe: 'valorant.EXE' }))).toThrow(/already used/)
    expect(() => upsertGame(d, game({ bypassProfileId: 'nope' }))).toThrow(/does not exist/)
  })

  it('validates games against the schema', () => {
    expect(() => upsertGame(legacyDefaultData(), game({ exe: 'C:\\x\\game.exe' }))).toThrow()
    expect(() => upsertGame(legacyDefaultData(), game({ id: 'Bad Id' }))).toThrow()
  })

  it('removes games', () => {
    const d = removeGame(legacyDefaultData(), 'roblox')
    expect(d.games).toHaveLength(0)
    expect(() => removeGame(d, 'roblox')).toThrow(/does not exist/)
  })

  it('protects built-in and in-use bypass profiles', () => {
    let d = legacyDefaultData()
    expect(() => removeBypassProfile(d, 'roblox')).toThrow(/built in/)
    d = upsertBypassProfile(d, { id: 'custom', name: 'Custom', args: ['--wf-tcp=443'], builtIn: true })
    expect(d.bypassProfiles.find((p) => p.id === 'custom')?.builtIn).toBe(false) // caller cannot claim builtIn
    d = upsertGame(d, game({ bypassProfileId: 'custom' }))
    expect(() => removeBypassProfile(d, 'custom')).toThrow(/used by the game/)
    d = upsertGame(d, game({ bypassProfileId: null }))
    expect(removeBypassProfile(d, 'custom').bypassProfiles.map((p) => p.id)).toEqual(['roblox', 'discord'])
  })

  it('applies settings patches with validation', () => {
    const d = applySettingsPatch(legacyDefaultData(), { theme: 'light' })
    expect(d.settings.theme).toBe('light')
    expect(() => applySettingsPatch(d, { pingTargets: [] })).toThrow()
  })
})

describe('DataStore on disk', () => {
  it('creates the file from defaults, then reads it back', () => {
    const file = path.join(tmp(), 'data.json')
    const s = DataStore.open(file, () => legacyDefaultData())
    s.update((d) => applySettingsPatch(d, { startMinimized: true }))
    const again = DataStore.open(file, () => {
      throw new Error('defaults must not be used when the file exists')
    })
    expect(again.get().settings.startMinimized).toBe(true)
  })

  it('refuses an invalid file with a clear error instead of overwriting it', () => {
    const file = path.join(tmp(), 'data.json')
    fs.writeFileSync(file, '{"version":1,"settings":{}}')
    expect(() => DataStore.open(file, () => legacyDefaultData())).toThrow(InvalidDataFileError)
    expect(fs.readFileSync(file, 'utf8')).toBe('{"version":1,"settings":{}}')
    fs.writeFileSync(file, 'not json')
    expect(() => DataStore.open(file, () => legacyDefaultData())).toThrow(/not JSON/)
  })

  it('json helpers: missing file is null, remove is idempotent', () => {
    const file = path.join(tmp(), 'x.json')
    expect(readJsonFile(file, appDataSchema)).toBeNull()
    writeJsonFile(file, legacyDefaultData())
    expect(readJsonFile(file, appDataSchema)?.version).toBe(3)
    removeFile(file)
    removeFile(file)
    expect(fs.existsSync(file)).toBe(false)
  })
})
