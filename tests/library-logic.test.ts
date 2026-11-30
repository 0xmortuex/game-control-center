import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadPresets } from '../src/main/library/presets'
import {
  antiCheatLabel,
  boostIsEnabledBy,
  buildProfileFromSelection,
  defaultSelection,
  evidenceQuality,
  exeStatus,
  filterPresets,
  isAllowedSettingsUri,
  isGameRole,
  presentGenres,
  presetMatchesQuery,
  PresetSelectionError,
  resolveGameExe,
  sectionPresets,
  selectionFromProfile,
  type BuildProfileContext,
  type PresetSelection
} from '../src/shared/library'
import type { GamePreset } from '../src/shared/preset-schema'
import { i18nFor } from '../src/shared/i18n'

const en = i18nFor('en').t
import { gameProfileSchema, type GameProfile } from '../src/shared/schemas'
import { createDefaultData } from '../src/main/store'
import { ipcArgSchemas, validateIpcArgs } from '../src/main/ipc-validation'

const presets = loadPresets(path.join(__dirname, '..', 'resources', 'game-presets')).presets
const get = (id: string): GamePreset => {
  const p = presets.find((x) => x.id === id)
  if (!p) throw new Error(`preset ${id} missing`)
  return p
}

describe('which program names count as "the game"', () => {
  it('accepts game roles and rejects launcher stubs, anti-cheat, servers and helpers', () => {
    expect(isGameRole('game')).toBe(true)
    expect(isGameRole('game (64-bit, since April 2024)')).toBe(true)
    expect(isGameRole('legacy game exe (before the 64-bit update)')).toBe(true)
    for (const r of ['game launcher stub', 'anti-cheat service (BattlEye)', 'launcher', 'server', 'helper', 'updater', 'overlay', 'launcher-ui', 'service']) {
      expect(isGameRole(r), r).toBe(false)
    }
  })

  it('Fortnite: only the shipping exe is the game, the launcher stub is not', () => {
    const f = get('fortnite')
    expect(exeStatus(f, {})).toEqual({ kind: 'verified', exe: 'FortniteClient-Win64-Shipping.exe' })
  })
})

describe('exe status and the "Unconfirmed program name" rule', () => {
  it('verified when the data verifies a game exe', () => {
    expect(exeStatus(get('roblox'), {})).toEqual({ kind: 'verified', exe: 'RobloxPlayerBeta.exe' })
    expect(resolveGameExe(get('roblox'), {})).toBe('RobloxPlayerBeta.exe')
  })

  it('unconfirmed when nothing is verified, and a profile cannot take the unverified name', () => {
    const sevenDays = get('7-days-to-die')
    expect(exeStatus(sevenDays, {})).toEqual({ kind: 'unconfirmed', listed: ['7DaysToDie.exe'] })
    expect(resolveGameExe(sevenDays, {})).toBeNull()
  })

  it('confirmed wins once the owner has confirmed a name', () => {
    const sevenDays = get('7-days-to-die')
    expect(exeStatus(sevenDays, { '7-days-to-die': '7DaysToDie.exe' })).toEqual({ kind: 'confirmed', exe: '7DaysToDie.exe' })
    expect(exeStatus(get('roblox'), { roblox: 'Other.exe' })).toEqual({ kind: 'confirmed', exe: 'Other.exe' })
  })

  it('generic presets have no program name at all', () => {
    expect(exeStatus(get('generic-fps'), {})).toEqual({ kind: 'generic' })
  })

  it('counts how many shipped games are unverified, honestly', () => {
    const games = presets.filter((p) => !p.id.startsWith('generic-'))
    const unverified = games.filter((p) => exeStatus(p, {}).kind === 'unconfirmed')
    expect(games).toHaveLength(245)
    expect(unverified.length).toBeGreaterThan(50)
  })
})

describe('library search and filter', () => {
  it('searches by name, genre and program name', () => {
    expect(presetMatchesQuery(get('valorant'), 'valo')).toBe(true)
    expect(presetMatchesQuery(get('valorant'), 'VALORANT-Win64')).toBe(true)
    expect(presetMatchesQuery(get('valorant'), 'shooter')).toBe(true)
    expect(presetMatchesQuery(get('valorant'), 'fps')).toBe(true)
    expect(presetMatchesQuery(get('valorant'), 'racing')).toBe(false)
    expect(presetMatchesQuery(get('valorant'), 'valorant fps')).toBe(true)
    expect(presetMatchesQuery(get('valorant'), 'valorant moba')).toBe(false)
    expect(presetMatchesQuery(get('valorant'), '   ')).toBe(true)
  })

  it('also finds a game by the program name the owner confirmed', () => {
    expect(presetMatchesQuery(get('rust'), 'myrust.exe')).toBe(false)
    expect(presetMatchesQuery(get('rust'), 'myrust.exe', { rust: 'MyRust.exe' })).toBe(true)
  })

  it('filters by genre chips (any of the chosen genres)', () => {
    const r = filterPresets(presets, { query: '', genres: new Set(['racing' as const]) })
    expect(r.length).toBeGreaterThan(0)
    expect(r.every((p) => p.genre === 'racing')).toBe(true)
    const two = filterPresets(presets, { query: '', genres: new Set(['racing' as const, 'moba' as const]) })
    expect(new Set(two.map((p) => p.genre))).toEqual(new Set(['racing', 'moba']))
    expect(filterPresets(presets, { query: 'dota', genres: new Set(['racing' as const]) })).toEqual([])
  })

  it('puts installed games first, other games next, generic presets last', () => {
    const s = sectionPresets(presets, new Set(['rust', 'valorant']), { query: '', genres: new Set() })
    expect(s.installed.map((p) => p.id)).toEqual(['rust', 'valorant'])
    expect(s.others.some((p) => p.id === 'rust')).toBe(false)
    expect(s.generic).toHaveLength(8)
    expect(s.generic.every((p) => p.id.startsWith('generic-'))).toBe(true)
    expect(s.others.every((p) => !p.id.startsWith('generic-'))).toBe(true)
  })

  it('a search narrows every section and a generic id is never "installed"', () => {
    const s = sectionPresets(presets, new Set(['generic-fps', 'valorant']), { query: 'fps', genres: new Set() })
    expect(s.installed.map((p) => p.id)).toEqual(['valorant'])
    expect(s.generic.map((p) => p.id)).toContain('generic-fps')
  })

  it('lists only genres that occur, in a stable order', () => {
    const g = presentGenres(presets)
    expect(g[0]).toBe('fps')
    expect(new Set(g).size).toBe(g.length)
  })
})

describe('ms-settings allow-list', () => {
  it('accepts plain ms-settings pages', () => {
    for (const u of ['ms-settings:gaming-gamemode', 'ms-settings:display-advanced-graphics', 'ms-settings:powersleep', 'ms-settings:startupapps']) {
      expect(isAllowedSettingsUri(u), u).toBe(true)
    }
  })

  it('refuses everything else, including look-alikes', () => {
    for (const u of [
      'ms-settings:',
      'ms-settings:Gaming',
      'ms-settings:gaming gamemode',
      'ms-settings:gaming-gamemode?x=1',
      'ms-settings:gaming-gamemode\n',
      ' ms-settings:gaming-gamemode',
      'MS-SETTINGS:gaming-gamemode',
      'ms-settingsx:gaming',
      'https://example.com',
      'file:///C:/Windows/System32/calc.exe',
      'calc.exe',
      'ms-settings:../../x',
      'ms-settings:a;calc'
    ]) {
      expect(isAllowedSettingsUri(u), JSON.stringify(u)).toBe(false)
    }
  })

  it('is enforced on the IPC channel too', () => {
    expect(validateIpcArgs('library:openSettingsPage', ['ms-settings:gaming-gamemode'])).toEqual(['ms-settings:gaming-gamemode'])
    expect(() => validateIpcArgs('library:openSettingsPage', ['https://example.com'])).toThrow()
    expect(() => validateIpcArgs('library:openSettingsPage', ['ms-settings:a b'])).toThrow()
    expect(() => validateIpcArgs('library:openSettingsPage', [])).toThrow()
  })

  it('every address in the shipped presets passes the allow-list', () => {
    for (const p of presets) for (const w of p.windowsSettings) if (w.settingsUri) expect(isAllowedSettingsUri(w.settingsUri)).toBe(true)
  })

  it('only https links open as sources', () => {
    expect(validateIpcArgs('library:openSource', ['https://example.com/a'])).toEqual(['https://example.com/a'])
    expect(() => validateIpcArgs('library:openSource', ['http://example.com'])).toThrow()
    expect(() => validateIpcArgs('library:openSource', ['file:///C:/x'])).toThrow()
    expect(() => validateIpcArgs('library:openSource', ['ms-settings:gaming-gamemode'])).toThrow()
  })
})

describe('library IPC channels validate their arguments', () => {
  it('has a schema for each library channel', () => {
    for (const c of ['library:get', 'library:detect', 'library:candidates', 'library:confirmExe', 'library:clearExe', 'library:createProfile', 'library:addPingTargets', 'library:openSettingsPage', 'library:openSource']) {
      expect(Object.keys(ipcArgSchemas)).toContain(c)
    }
  })

  it('confirmExe takes a bare program name only', () => {
    expect(validateIpcArgs('library:confirmExe', ['rust', 'RustClient.exe'])).toEqual(['rust', 'RustClient.exe'])
    expect(() => validateIpcArgs('library:confirmExe', ['rust', 'C:\\Games\\Rust\\RustClient.exe'])).toThrow()
    expect(() => validateIpcArgs('library:confirmExe', ['rust', 'notes.txt'])).toThrow()
    expect(() => validateIpcArgs('library:confirmExe', ['../x', 'a.exe'])).toThrow()
  })

  it('createProfile is strict: unknown fields are refused', () => {
    const sel = defaultSelection(get('roblox'), 'RobloxPlayerBeta.exe', ['roblox', 'discord'])
    expect(validateIpcArgs('library:createProfile', [sel])).toEqual([sel])
    expect(() => validateIpcArgs('library:createProfile', [{ ...sel, auto: true }])).toThrow()
    expect(() => validateIpcArgs('library:createProfile', [{ ...sel, powerPlan: 'realtime' }])).toThrow()
    expect(() => validateIpcArgs('library:createProfile', [{ ...sel, gammaPreset: 'custom' }])).toThrow()
  })
})

describe('profile from a ticked preset', () => {
  const builtIn = ['roblox', 'discord']
  const ctx = (over: Partial<BuildProfileContext> = {}): BuildProfileContext => ({
    games: [],
    bypassProfileIds: builtIn,
    confirmedExes: {},
    runningExes: new Set(),
    t: en,
    ...over
  })

  it('default selection: only the recommended bypass is preselected; everything else is off or "keep"', () => {
    const roblox = defaultSelection(get('roblox'), 'RobloxPlayerBeta.exe', builtIn)
    expect(roblox).toMatchObject({ bypassProfileId: 'roblox', closeApps: [], suspendApps: [], raisePriority: false, powerPlan: 'none', gammaPreset: 'off', overlay: false })
    const rust = defaultSelection(get('rust'), 'RustClient.exe', builtIn)
    expect(rust.bypassProfileId).toBeNull()
    // recommended but no such built-in profile: not preselected
    expect(defaultSelection(get('roblox'), 'RobloxPlayerBeta.exe', ['discord']).bypassProfileId).toBeNull()
  })

  it('creates an ordinary profile that passes the existing game schema, with auto-apply off', () => {
    const roblox = get('roblox')
    const sel: PresetSelection = {
      ...defaultSelection(roblox, 'RobloxPlayerBeta.exe', builtIn),
      closeApps: ['OneDrive.exe'],
      suspendApps: ['chrome.exe'],
      raisePriority: true,
      powerPlan: 'high',
      gammaPreset: 'light',
      overlay: true
    }
    const g = buildProfileFromSelection(roblox, sel, ctx())
    expect(g).toEqual({
      id: 'roblox',
      name: 'Roblox (Roblox Player)',
      exe: 'RobloxPlayerBeta.exe',
      bypassProfileId: 'roblox',
      boost: { enabled: true, auto: false, closeApps: ['OneDrive.exe'], suspendApps: ['chrome.exe'], raisePriority: true, powerPlan: 'high', relaunchClosed: true },
      gammaPreset: 'light',
      overlay: true,
      presetId: 'roblox'
    })
    // and it is an ordinary profile as far as the existing schema is concerned
    expect(gameProfileSchema.safeParse(g).success).toBe(true)
  })

  it('boost stays off when nothing is ticked', () => {
    const sel = defaultSelection(get('roblox'), 'RobloxPlayerBeta.exe', builtIn)
    expect(boostIsEnabledBy(sel)).toBe(false)
    expect(buildProfileFromSelection(get('roblox'), sel, ctx()).boost).toMatchObject({ enabled: false, auto: false, closeApps: [], suspendApps: [] })
  })

  it('refuses a program name that is neither verified nor confirmed', () => {
    const sevenDays = get('7-days-to-die')
    const sel = defaultSelection(sevenDays, '7DaysToDie.exe', builtIn)
    expect(() => buildProfileFromSelection(sevenDays, sel, ctx())).toThrow(PresetSelectionError)
    expect(() => buildProfileFromSelection(sevenDays, sel, ctx())).toThrow(/Confirm it/)
    const ok = buildProfileFromSelection(sevenDays, sel, ctx({ confirmedExes: { '7-days-to-die': '7DAYSTODIE.EXE' } }))
    expect(ok.exe).toBe('7DaysToDie.exe')
    expect(ok.presetId).toBe('7-days-to-die')
  })

  it('refuses an app that the preset did not suggest, and a game closing itself', () => {
    const roblox = get('roblox')
    const base = defaultSelection(roblox, 'RobloxPlayerBeta.exe', builtIn)
    expect(() => buildProfileFromSelection(roblox, { ...base, closeApps: ['lsass.exe'] }, ctx())).toThrow(/not in the close list/)
    expect(() => buildProfileFromSelection(roblox, { ...base, suspendApps: ['OneDrive.exe'] }, ctx())).toThrow(/not in the suspend list/)
    expect(() => buildProfileFromSelection(roblox, { ...base, closeApps: ['OneDrive.exe'], suspendApps: ['OneDrive.exe'] }, ctx())).toThrow()
  })

  it('refuses a bypass profile the preset does not point at', () => {
    const rust = get('rust')
    const sel = { ...defaultSelection(rust, 'RustClient.exe', builtIn), bypassProfileId: 'discord' }
    expect(() => buildProfileFromSelection(rust, sel, ctx())).toThrow(/not a bypass profile this preset points at/)
  })

  it('updates the owner\'s existing profile for the same exe and keeps what it already had', () => {
    const existing: GameProfile = {
      id: 'my-roblox',
      name: 'Roblox',
      exe: 'RobloxPlayerBeta.exe',
      bypassProfileId: 'roblox',
      boost: { enabled: true, auto: true, closeApps: ['Spotify.exe'], suspendApps: [], raisePriority: true, powerPlan: 'none', relaunchClosed: false },
      gammaPreset: 'off',
      overlay: false
    }
    const roblox = get('roblox')
    // editing starts from the existing profile, so Spotify.exe (not a suggestion) can stay ticked
    const sel = selectionFromProfile(existing, roblox)
    expect(sel.closeApps).toEqual(['Spotify.exe'])
    const g = buildProfileFromSelection(roblox, { ...sel, closeApps: ['Spotify.exe', 'OneDrive.exe'] }, ctx({ games: [existing] }))
    expect(g.id).toBe('my-roblox')
    expect(g.boost).toMatchObject({ auto: true, relaunchClosed: false, closeApps: ['Spotify.exe', 'OneDrive.exe'] })
    expect(g.presetId).toBe('roblox')
  })

  it('refuses a program already used by a profile made from another preset', () => {
    const other: GameProfile = { ...createDefaultData().games[0], id: 'x', exe: 'RobloxPlayerBeta.exe', presetId: 'roblox-microsoft-store' } as GameProfile
    const sel = defaultSelection(get('roblox'), 'RobloxPlayerBeta.exe', builtIn)
    expect(() => buildProfileFromSelection(get('roblox'), sel, ctx({ games: [other] }))).toThrow(/another preset/)
  })

  it('a generic preset can be attached to an unknown game only through a running program', () => {
    const gen = get('generic-fps')
    const sel = { ...defaultSelection(gen, 'MyShooter.exe', builtIn), name: 'My Shooter' }
    expect(() => buildProfileFromSelection(gen, sel, ctx())).toThrow(/not running right now/)
    const g = buildProfileFromSelection(gen, sel, ctx({ runningExes: new Set(['myshooter.exe']) }))
    expect(g).toMatchObject({ id: 'my-shooter', exe: 'MyShooter.exe', presetId: 'generic-fps', name: 'My Shooter' })
  })

  it('two games on one generic preset get two profiles with different ids', () => {
    const gen = get('generic-fps')
    const running = new Set(['a.exe', 'b.exe'])
    const first = buildProfileFromSelection(gen, { ...defaultSelection(gen, 'A.exe', builtIn), name: 'Shooter' }, ctx({ runningExes: running }))
    const second = buildProfileFromSelection(gen, { ...defaultSelection(gen, 'B.exe', builtIn), name: 'Shooter' }, ctx({ games: [first], runningExes: running }))
    expect(first.id).toBe('shooter')
    expect(second.id).toBe('shooter-2')
  })
})

describe('card and evidence wording', () => {
  it('states what the data says about anti-cheat and never calls it safe', () => {
    expect(antiCheatLabel(get('valorant'), en)).toMatch(/^Anti-cheat: .+, kernel-level$/)
    expect(antiCheatLabel(get('hearthstone'), en)).toBe('Anti-cheat: none documented')
    for (const p of presets) expect(antiCheatLabel(p, en).toLowerCase(), p.id).not.toMatch(/\bsafe\b/)
  })

  it('pulls the evidence quality phrase out of the Turkey evidence text', () => {
    const ev = get('roblox').network.turkey.evidence
    expect(evidenceQuality(ev)).toBe('news reports, medium')
    expect(evidenceQuality('No evidence.')).toBeNull()
    expect(evidenceQuality(null)).toBeNull()
  })

  it('Roblox carries Turkey evidence with a quality, a bypass and a recommended profile', () => {
    const r = get('roblox')
    expect(r.network.turkey.status).toBe('blocked')
    expect(r.bypass).toMatchObject({ recommended: true, profile: 'roblox' })
  })
})
