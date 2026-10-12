import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  applySettingsPatch,
  createDefaultData,
  DataStore,
  removeBypassProfile,
  removeGame,
  upsertBypassProfile,
  upsertGame
} from '../src/main/store'
import { InvalidDataFileError, readJsonFile, removeFile, writeJsonFile } from '../src/main/json-file'
import { appDataSchema, type GameProfile } from '../src/shared/schemas'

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

describe('default data', () => {
  it('is valid and contains the Roblox and Discord profiles', () => {
    const d = createDefaultData()
    expect(appDataSchema.safeParse(d).success).toBe(true)
    expect(d.bypassProfiles.map((p) => p.id)).toEqual(['roblox', 'discord'])
    expect(d.settings.zapretDir).toBe('C:\\zapret-v72.10')
  })
})

describe('store operations', () => {
  it('adds and replaces games, rejects duplicate exes and unknown bypass profiles', () => {
    let d = upsertGame(createDefaultData(), game())
    expect(d.games).toHaveLength(2)
    d = upsertGame(d, game({ name: 'Valorant 2' }))
    expect(d.games.find((g) => g.id === 'valorant')?.name).toBe('Valorant 2')
    expect(() => upsertGame(d, game({ id: 'other', exe: 'valorant.EXE' }))).toThrow(/already used/)
    expect(() => upsertGame(d, game({ bypassProfileId: 'nope' }))).toThrow(/does not exist/)
  })

  it('validates games against the schema', () => {
    expect(() => upsertGame(createDefaultData(), game({ exe: 'C:\\x\\game.exe' }))).toThrow()
    expect(() => upsertGame(createDefaultData(), game({ id: 'Bad Id' }))).toThrow()
  })

  it('removes games', () => {
    const d = removeGame(createDefaultData(), 'roblox')
    expect(d.games).toHaveLength(0)
    expect(() => removeGame(d, 'roblox')).toThrow(/does not exist/)
  })

  it('protects built-in and in-use bypass profiles', () => {
    let d = createDefaultData()
    expect(() => removeBypassProfile(d, 'roblox')).toThrow(/built in/)
    d = upsertBypassProfile(d, { id: 'custom', name: 'Custom', args: ['--wf-tcp=443'], builtIn: true })
    expect(d.bypassProfiles.find((p) => p.id === 'custom')?.builtIn).toBe(false) // caller cannot claim builtIn
    d = upsertGame(d, game({ bypassProfileId: 'custom' }))
    expect(() => removeBypassProfile(d, 'custom')).toThrow(/used by the game/)
    d = upsertGame(d, game({ bypassProfileId: null }))
    expect(removeBypassProfile(d, 'custom').bypassProfiles.map((p) => p.id)).toEqual(['roblox', 'discord'])
  })

  it('applies settings patches with validation', () => {
    const d = applySettingsPatch(createDefaultData(), { theme: 'light' })
    expect(d.settings.theme).toBe('light')
    expect(() => applySettingsPatch(d, { pingTargets: [] })).toThrow()
  })
})

describe('DataStore on disk', () => {
  it('creates the file from defaults, then reads it back', () => {
    const file = path.join(tmp(), 'data.json')
    const s = DataStore.open(file, () => createDefaultData())
    s.update((d) => applySettingsPatch(d, { startMinimized: true }))
    const again = DataStore.open(file, () => {
      throw new Error('defaults must not be used when the file exists')
    })
    expect(again.get().settings.startMinimized).toBe(true)
  })

  it('refuses an invalid file with a clear error instead of overwriting it', () => {
    const file = path.join(tmp(), 'data.json')
    fs.writeFileSync(file, '{"version":1,"settings":{}}')
    expect(() => DataStore.open(file, () => createDefaultData())).toThrow(InvalidDataFileError)
    expect(fs.readFileSync(file, 'utf8')).toBe('{"version":1,"settings":{}}')
    fs.writeFileSync(file, 'not json')
    expect(() => DataStore.open(file, () => createDefaultData())).toThrow(/not JSON/)
  })

  it('json helpers: missing file is null, remove is idempotent', () => {
    const file = path.join(tmp(), 'x.json')
    expect(readJsonFile(file, appDataSchema)).toBeNull()
    writeJsonFile(file, createDefaultData())
    expect(readJsonFile(file, appDataSchema)?.version).toBe(1)
    removeFile(file)
    removeFile(file)
    expect(fs.existsSync(file)).toBe(false)
  })
})
