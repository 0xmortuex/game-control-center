import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { loadAppData } from '../src/main/data-migration'
import { applySettingsPatch } from '../src/main/store'
import { effectiveUiMode } from '../src/shared/friendly'
import { applyGuidePatch, createDefaultGuideFile, guideFileSchema, guidePatchSchema } from '../src/shared/guide'
import { appDataSchema, settingsSchema } from '../src/shared/schemas'
import { legacyDefaultData } from './legacy-data'

const dirs: string[] = []
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-friendly-test-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

describe('the interface mode in data.json', () => {
  it('a new install is created in Simple mode', () => {
    const d = legacyDefaultData()
    expect(appDataSchema.safeParse(d).success).toBe(true)
    expect(effectiveUiMode(d.settings)).toBe('simple')
  })

  it('a version 3 file written before the mode existed loads unchanged and is Advanced', () => {
    const d = legacyDefaultData()
    const settings: Record<string, unknown> = { ...d.settings }
    delete settings['uiMode']
    const dir = tmp()
    const file = path.join(dir, 'data.json')
    fs.writeFileSync(file, JSON.stringify({ ...d, settings }))
    const before = fs.readFileSync(file)
    const loaded = loadAppData(file)
    if (!loaded) throw new Error('the file did not load')
    expect(loaded.migratedFrom).toBeNull()
    expect(loaded.data.settings.uiMode).toBeUndefined()
    expect(effectiveUiMode(loaded.data.settings)).toBe('advanced')
    // loading does not rewrite the file
    expect(fs.readFileSync(file).equals(before)).toBe(true)
  })

  it('a version 2 file migrates and stays Advanced', () => {
    const d = legacyDefaultData()
    const settings: Record<string, unknown> = { ...d.settings }
    delete settings['uiMode']
    delete settings['crosshair']
    const dir = tmp()
    const file = path.join(dir, 'data.json')
    fs.writeFileSync(file, JSON.stringify({ version: 2, settings, bypassProfiles: d.bypassProfiles, games: d.games, library: d.library }))
    const loaded = loadAppData(file)
    if (!loaded) throw new Error('the file did not load')
    expect(loaded.migratedFrom).toBe(2)
    expect(effectiveUiMode(loaded.data.settings)).toBe('advanced')
  })

  it('switching the mode is saved through the settings patch and survives validation', () => {
    const d = legacyDefaultData()
    const adv = applySettingsPatch(d, { uiMode: 'advanced' })
    expect(adv.settings.uiMode).toBe('advanced')
    expect(settingsSchema.safeParse({ ...adv.settings, uiMode: 'expert' }).success).toBe(false)
  })

  it('the sidebar favourites are absent at first, and are saved through the settings patch', () => {
    const d = legacyDefaultData()
    expect(d.settings.navFavourites).toBeUndefined()
    const starred = applySettingsPatch(d, { navFavourites: ['dashboard', 'doctor'] })
    expect(starred.settings.navFavourites).toEqual(['dashboard', 'doctor'])
    expect(applySettingsPatch(starred, { navFavourites: [] }).settings.navFavourites).toEqual([])
    expect(settingsSchema.safeParse({ ...d.settings, navFavourites: [''] }).success).toBe(false)
    expect(settingsSchema.safeParse({ ...d.settings, navFavourites: 'doctor' }).success).toBe(false)
  })
})

describe('the Set up card in guide.json', () => {
  it('an older guide.json without the new fields is still valid', () => {
    expect(guideFileSchema.safeParse({ version: 1, boostGuideOpen: true, tourSeenVersion: 1 }).success).toBe(true)
  })
  it('patches record skipped steps once, the closed card and the overlay', () => {
    let f = createDefaultGuideFile()
    f = applyGuidePatch(f, { setupSkipped: ['helper', 'helper', 'game'] })
    expect(f.setupSkipped).toEqual(['helper', 'game'])
    f = applyGuidePatch(f, { setupClosed: true, overlayEverOn: true })
    expect(f.setupClosed).toBe(true)
    expect(f.overlayEverOn).toBe(true)
    expect(guideFileSchema.safeParse(f).success).toBe(true)
  })
  it('refuses unknown step names', () => {
    expect(guidePatchSchema.safeParse({ setupSkipped: ['nope'] }).success).toBe(false)
  })
})
