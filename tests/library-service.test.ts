import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { DetectFs } from '../src/main/library/detect'
import { LibraryService, type LibraryDeps } from '../src/main/library/service'
import { applySettingsPatch } from '../src/main/store'
import { defaultSelection } from '../src/shared/library'
import type { AppData } from '../src/shared/schemas'
import { legacyDefaultData } from './legacy-data'

const PRESETS = path.join(__dirname, '..', 'resources', 'game-presets')

const tmpDirs: string[] = []
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

const emptyFs: DetectFs = { readText: () => null, isDir: () => false, isFile: () => false, listDir: () => [], fileSize: () => 0 }

function make(over: { processes?: string[]; fs?: DetectFs; presetsDir?: string; data?: AppData } = {}): { svc: LibraryService; state: { data: AppData }; log: string[] } {
  const state = { data: over.data ?? legacyDefaultData() }
  const log: string[] = []
  const deps: LibraryDeps = {
    presetsDir: over.presetsDir ?? PRESETS,
    log: (l) => log.push(l),
    detectContext: () => Promise.resolve({ fs: over.fs ?? emptyFs, env: {}, steamPathFromRegistry: null }),
    listProcesses: () => Promise.resolve((over.processes ?? []).map((name, i) => ({ name, pid: 100 + i }))),
    processPaths: (pids) => Promise.resolve(new Map(pids.map((p) => [p, null]))),
    data: () => state.data,
    update: (change) => (state.data = change(state.data))
  }
  return { svc: new LibraryService(deps), state, log }
}

describe('LibraryService', () => {
  it('loads and logs a summary once', () => {
    const { svc, log } = make()
    expect(svc.snapshot().presets).toHaveLength(253)
    svc.snapshot()
    expect(log.filter((l) => l.startsWith('game presets: 253 loaded'))).toHaveLength(1)
  })

  it('a bad preset folder is reported by the snapshot and the app keeps running', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-lib-'))
    tmpDirs.push(dir)
    fs.writeFileSync(path.join(dir, 'broken.json'), '{')
    const { svc, log } = make({ presetsDir: dir })
    const snap = svc.snapshot()
    expect(snap.presets).toEqual([])
    expect(snap.skipped).toHaveLength(1)
    expect(log.some((l) => l.includes('skipped broken.json'))).toBe(true)
    expect(() => svc.preset('roblox')).toThrow(/no game preset/)
  })

  describe('confirming a program name', () => {
    it('accepts a name that is running right now and stores it per preset', async () => {
      const { svc, state } = make({ processes: ['7DaysToDie.exe', 'explorer.exe'] })
      const next = await svc.confirmExe('7-days-to-die', '7DaysToDie.exe')
      expect(next.library.confirmedExes).toEqual({ '7-days-to-die': '7DaysToDie.exe' })
      expect(state.data.library.confirmedExes['7-days-to-die']).toBe('7DaysToDie.exe')
    })

    it('accepts a file found in the install folder from the last detection', async () => {
      const root = 'C:\\Steam\\steamapps\\common\\Rust'
      const files = new Map([[`${root}\\RustClient.exe`, 'x']])
      const dfs: DetectFs = {
        readText: (f) => (f.toLowerCase().endsWith('libraryfolders.vdf') ? '"libraryfolders" { }' : f.endsWith('appmanifest_252490.acf') ? '"AppState" { "appid" "252490" "installdir" "Rust" }' : null),
        isDir: (p) => p === 'C:\\Steam' || p === root,
        isFile: (p) => files.has(p),
        listDir: (p) => (p === 'C:\\Steam\\steamapps' ? ['appmanifest_252490.acf'] : p === root ? ['RustClient.exe'] : []),
        fileSize: () => 1
      }
      const withSteam = new LibraryService({
        presetsDir: PRESETS,
        log: () => undefined,
        detectContext: () => Promise.resolve({ fs: dfs, env: { 'ProgramFiles(x86)': 'C:\\' }, steamPathFromRegistry: 'C:\\Steam' }),
        listProcesses: () => Promise.resolve([]),
        processPaths: () => Promise.resolve(new Map()),
        data: () => legacyDefaultData(),
        update: (change) => change(legacyDefaultData())
      })
      const found = await withSteam.detect()
      expect(found.games.map((g) => g.presetId)).toEqual(['rust'])
      expect(withSteam.candidates('rust').map((c) => c.name)).toEqual(['RustClient.exe'])
      const next = await withSteam.confirmExe('rust', 'RustClient.exe')
      expect(next.library.confirmedExes['rust']).toBe('RustClient.exe')
    })

    it('refuses a name that is neither in the folder nor running', async () => {
      const { svc, state } = make({ processes: ['explorer.exe'] })
      await expect(svc.confirmExe('7-days-to-die', '7DaysToDie.exe')).rejects.toThrow(/was not found in the install folder/)
      expect(state.data.library.confirmedExes).toEqual({})
    })

    it('clears a confirmation', async () => {
      const { svc } = make({ processes: ['7DaysToDie.exe'] })
      await svc.confirmExe('7-days-to-die', '7DaysToDie.exe')
      expect(svc.clearExe('7-days-to-die').library.confirmedExes).toEqual({})
    })
  })

  describe('create profile', () => {
    it('writes a profile with presetId, auto off, and keeps other games', async () => {
      const { svc, state } = make({ processes: ['7DaysToDie.exe'] })
      await svc.confirmExe('7-days-to-die', '7DaysToDie.exe')
      const sel = { ...defaultSelection(svc.preset('7-days-to-die'), '7DaysToDie.exe', ['roblox', 'discord']), closeApps: ['OneDrive.exe'], raisePriority: true }
      const sug = svc.preset('7-days-to-die').boost.closeSuggestions.map((s) => s.exe)
      expect(sug).toContain('OneDrive.exe')
      const next = await svc.createProfile(sel)
      expect(next.games.map((g) => g.id)).toEqual(['roblox', '7-days-to-die'])
      const g = state.data.games.find((x) => x.id === '7-days-to-die')
      expect(g).toMatchObject({ exe: '7DaysToDie.exe', presetId: '7-days-to-die', boost: { enabled: true, auto: false, closeApps: ['OneDrive.exe'], raisePriority: true, powerPlan: 'none' } })
    })

    it('adopts the owner\'s existing Roblox profile instead of clashing with it', async () => {
      const { svc, state } = make()
      const sel = defaultSelection(svc.preset('roblox'), 'RobloxPlayerBeta.exe', ['roblox', 'discord'])
      await svc.createProfile(sel)
      expect(state.data.games).toHaveLength(1)
      expect(state.data.games[0]).toMatchObject({ id: 'roblox', presetId: 'roblox', bypassProfileId: 'roblox' })
    })

    it('refuses an unconfirmed program name with a plain message', async () => {
      const { svc } = make()
      const sel = defaultSelection(svc.preset('7-days-to-die'), '7DaysToDie.exe', [])
      await expect(svc.createProfile(sel)).rejects.toThrow(/not a verified or confirmed program name/)
    })

    it('refuses the same program in two different presets', async () => {
      const { svc } = make({ processes: ['League of Legends.exe'] })
      await svc.confirmExe('league-of-legends', 'League of Legends.exe')
      await svc.confirmExe('teamfight-tactics', 'League of Legends.exe')
      await svc.createProfile(defaultSelection(svc.preset('league-of-legends'), 'League of Legends.exe', []))
      await expect(svc.createProfile(defaultSelection(svc.preset('teamfight-tactics'), 'League of Legends.exe', []))).rejects.toThrow(/another preset/)
    })
  })

  describe('ping targets', () => {
    it('adds the chosen hosts and skips duplicates', () => {
      const { svc, state } = make()
      const hosts = svc.preset('roblox').network.pingTargets.map((t) => t.host)
      const { result } = svc.addPingTargets('roblox', [hosts[0] as string, 'roblox.com'])
      expect(result.added).toEqual([hosts[0]])
      expect(result.skipped).toEqual([{ host: 'roblox.com', reason: expect.stringMatching(/not one of this game/) as unknown as string }])
      expect(state.data.settings.pingTargets.some((t) => t.host === hosts[0])).toBe(true)
      const again = svc.addPingTargets('roblox', [hosts[0] as string])
      expect(again.result.added).toEqual([])
      expect(again.result.skipped[0]?.reason).toMatch(/already/)
    })

    it('stops at the Network panel limit of 8', () => {
      const data = applySettingsPatch(legacyDefaultData(), {
        pingTargets: Array.from({ length: 7 }, (_, i) => ({ id: `t${i}`, label: `T${i}`, host: `h${i}.example.com` }))
      })
      const { svc, state } = make({ data })
      const hosts = svc.preset('roblox').network.pingTargets.map((t) => t.host)
      expect(hosts.length).toBeGreaterThanOrEqual(3)
      const { result } = svc.addPingTargets('roblox', hosts.slice(0, 3))
      expect(result.added).toEqual([hosts[0]])
      expect(result.skipped.map((s) => s.host)).toEqual(hosts.slice(1, 3))
      expect(result.skipped[0]?.reason).toMatch(/at most 8/)
      expect(state.data.settings.pingTargets).toHaveLength(8)
    })

    it('refuses a host the preset does not list', () => {
      const { svc, state } = make()
      const { result } = svc.addPingTargets('roblox', ['evil.example.net'])
      expect(result.added).toEqual([])
      expect(state.data.settings.pingTargets).toHaveLength(4)
    })
  })

  describe('opening things', () => {
    it('only opens a source that a loaded preset cites', () => {
      const { svc } = make()
      const url = svc.preset('roblox').sources[0]?.url as string
      expect(() => svc.assertKnownSource(url)).not.toThrow()
      expect(() => svc.assertKnownSource('https://evil.example.com/')).toThrow(/not a source/)
    })

    it('only opens ms-settings pages', () => {
      const { svc } = make()
      expect(() => svc.assertSettingsUri('ms-settings:gaming-gamemode')).not.toThrow()
      expect(() => svc.assertSettingsUri('cmd.exe')).toThrow(/not a Windows Settings page/)
    })
  })
})
