/**
 * Weak program names (deny-list and names shared by several games), and installed Steam apps that
 * no preset matches ("Installed, no preset yet" and "Create a basic profile").
 */
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { DetectFs } from '../src/main/library/detect'
import { loadPresets } from '../src/main/library/presets'
import { LibraryService, type LibraryDeps } from '../src/main/library/service'
import { createDefaultData } from '../src/main/store'
import { buildProfileFromSelection, defaultSelection, isSteamNonGame, presetMatchesQuery } from '../src/shared/library'
import type { AppData } from '../src/shared/schemas'
import {
  buildWeakNameIndex,
  isPathInside,
  listWeakNames,
  WEAK_EXE_DENYLIST,
  weakNameNote,
  weakReason,
  weakReasonText
} from '../src/shared/weak-names'
import { i18nFor } from '../src/shared/i18n'

const en = i18nFor('en').t

const PRESETS = path.join(__dirname, '..', 'resources', 'game-presets')
const shipped = loadPresets(PRESETS).presets
const win = path.win32

/** An in-memory Windows file tree: file path -> content. Folders are derived from the file paths. */
function memFs(files: Record<string, string>): DetectFs {
  const norm = (p: string): string => win.normalize(p).replace(/[\\/]+$/, '').toLowerCase()
  const fileMap = new Map(Object.entries(files).map(([p, c]) => [norm(p), c]))
  const dirs = new Map<string, Set<string>>()
  for (const p of Object.keys(files)) {
    let child = win.normalize(p)
    for (;;) {
      const parent = win.dirname(child)
      if (parent === child) break
      const set = dirs.get(norm(parent)) ?? new Set<string>()
      set.add(win.basename(child))
      dirs.set(norm(parent), set)
      child = parent
    }
  }
  return {
    readText: (f) => fileMap.get(norm(f)) ?? null,
    isDir: (p) => dirs.has(norm(p)),
    isFile: (p) => fileMap.has(norm(p)),
    listDir: (p) => [...(dirs.get(norm(p)) ?? [])],
    fileSize: () => 1000
  }
}

const acf = (appid: number, name: string, installdir: string): string =>
  `"AppState"\n{\n\t"appid"\t\t"${appid}"\n\t"name"\t\t"${name}"\n\t"installdir"\t\t"${installdir}"\n}\n`

function make(files: Record<string, string>, over: { paths?: Record<number, string | null>; data?: AppData } = {}): { svc: LibraryService; state: { data: AppData } } {
  const state = { data: over.data ?? createDefaultData() }
  const deps: LibraryDeps = {
    presetsDir: PRESETS,
    log: () => undefined,
    detectContext: () => Promise.resolve({ fs: memFs(files), env: {}, steamPathFromRegistry: 'C:\\Steam' }),
    listProcesses: () => Promise.resolve([]),
    processPaths: (pids) => Promise.resolve(new Map(pids.map((p) => [p, over.paths?.[p] ?? null]))),
    data: () => state.data,
    update: (change) => (state.data = change(state.data))
  }
  return { svc: new LibraryService(deps), state }
}

describe('weak program names: the rules', () => {
  const index = buildWeakNameIndex(shipped)

  it('every name on the deny-list is weak, whatever its case', () => {
    expect(WEAK_EXE_DENYLIST).toEqual(
      expect.arrayContaining(['game.exe', 'game_ra.exe', 'launcher.exe', 'start_protected_game.exe', 'eaanticheat.gameservicelauncher.exe', 'hyp.exe', 'crashpad_handler.exe', 'unitycrashhandler64.exe', 'crashreportclient.exe', 'steam.exe', 'javaw.exe'])
    )
    for (const n of ['game.exe', 'GAME_RA.exe', 'Launcher.exe', 'start_protected_game.exe', 'EAAntiCheat.GameServiceLauncher.exe', 'HYP.exe', 'crashpad_handler.exe', 'UnityCrashHandler64.exe', 'CrashReportClient.exe', 'steam.exe', 'javaw.exe']) {
      expect(weakReason(n, new Map()), n).toEqual({ kind: 'generic' })
    }
  })

  it('names made of one generic word are weak (game, launcher, start, setup, install, bootstrap, client, updater, unins000)', () => {
    for (const n of ['start.exe', 'Setup.exe', 'install.exe', 'bootstrap.exe', 'client.exe', 'UPDATER.EXE', 'unins000.exe', 'unins.exe', 'launcher.exe']) {
      expect(weakReason(n, new Map()), n).toEqual({ kind: 'generic' })
    }
    // a name that merely contains such a word is not caught by the pattern
    for (const n of ['GameClient.exe', 'ValorantLauncher.exe', 'start_game.exe', 'RobloxPlayerBeta.exe']) {
      expect(weakReason(n, new Map()), n).toBeNull()
    }
  })

  it('a name listed for more than one non-generic preset is weak, and the reason names them', () => {
    const cod = weakReason('COD.EXE', index)
    expect(cod?.kind).toBe('shared')
    expect(cod && cod.kind === 'shared' ? [...cod.presetIds].sort() : []).toEqual(['call-of-duty-battlenet', 'call-of-duty-steam'])
    const lol = weakReason('league of legends.exe', index)
    expect(lol?.kind).toBe('shared')
    expect(lol && lol.kind === 'shared' ? lol.presetIds : []).toEqual(expect.arrayContaining(['league-of-legends', 'teamfight-tactics']))
  })

  it('a name used by one game only is strong', () => {
    for (const n of ['RobloxPlayerBeta.exe', 'cs2.exe', 'VALORANT-Win64-Shipping.exe', 'FortniteClient-Win64-Shipping.exe']) {
      expect(weakReason(n, index), n).toBeNull()
    }
  })

  it('generic "any game of this kind" presets do not make a name shared', () => {
    const idx = buildWeakNameIndex([
      { id: 'one', exes: [{ name: 'One.exe', role: 'game', verified: true }], launcherExes: [] },
      { id: 'generic-fps', exes: [{ name: 'One.exe', role: 'game', verified: false }], launcherExes: [] }
    ])
    expect(weakReason('One.exe', idx)).toBeNull()
  })

  it('the same preset listing a name as game and as launcher counts once', () => {
    const idx = buildWeakNameIndex([{ id: 'one', exes: [{ name: 'One.exe', role: 'game', verified: true }], launcherExes: [{ name: 'one.exe', verified: false }] }])
    expect(weakReason('One.exe', idx)).toBeNull()
  })

  it('the weak names in the shipped data are the deny-listed ones plus the shared ones', () => {
    const weak = listWeakNames(shipped)
    expect(weak.size).toBeGreaterThan(30)
    for (const [name, reason] of weak) {
      if (reason.kind === 'shared') expect(reason.presetIds.length, name).toBeGreaterThan(1)
    }
    expect(weak.get('cod.exe')?.kind).toBe('shared')
    expect(weak.get('launcher.exe')?.kind).toBe('generic')
    expect(weak.get('start_protected_game.exe')?.kind).toBe('generic')
  })

  it('explains itself in the words the interface uses', () => {
    expect(weakNameNote(en)).toBe("Shared or generic program name: matched only inside the game's own folder.")
    expect(weakReasonText({ kind: 'shared', presetIds: ['a', 'b'] }, en)).toContain(weakNameNote(en))
    expect(weakReasonText({ kind: 'generic' }, en)).toContain(weakNameNote(en))
  })
})

describe('isPathInside', () => {
  it('is Windows-style: either slash, any case, whole folders only', () => {
    expect(isPathInside('C:\\Games\\Cod\\cod.exe', 'c:/games/cod')).toBe(true)
    expect(isPathInside('C:\\Games\\Cod\\bin\\x64\\cod.exe', 'C:\\Games\\Cod\\')).toBe(true)
    expect(isPathInside('C:\\Games\\Cod2\\cod.exe', 'C:\\Games\\Cod')).toBe(false)
    expect(isPathInside('D:\\Games\\Cod\\cod.exe', 'C:\\Games\\Cod')).toBe(false)
    expect(isPathInside('C:\\Games\\Cod', 'C:\\Games\\Cod')).toBe(false)
  })

  it('never treats a path with ".." as inside', () => {
    expect(isPathInside('C:\\Games\\Cod\\..\\Evil\\cod.exe', 'C:\\Games\\Cod')).toBe(false)
  })
})

describe('LibraryService: where a weak name may run', () => {
  const cod = shipped.find((p) => p.id === 'call-of-duty-steam')
  const appId = cod?.steamAppId ?? 0
  const root = 'C:\\Steam\\steamapps\\common\\Call of Duty'
  const files: Record<string, string> = {
    'C:\\Steam\\steamapps\\libraryfolders.vdf': '"libraryfolders" { }',
    [`C:\\Steam\\steamapps\\appmanifest_${appId}.acf`]: acf(appId, 'Call of Duty', 'Call of Duty'),
    [`${root}\\cod.exe`]: 'x'
  }

  it('the data really has cod.exe in a Steam preset', () => {
    expect(appId).toBeGreaterThan(0)
    expect(cod?.exes.some((e) => e.name === 'cod.exe')).toBe(true)
  })

  it('only presets of a specific game carry the rule; hand-made and "any game" profiles do not', () => {
    const { svc } = make(files)
    expect(svc.weakReasonFor({ exe: 'cod.exe', presetId: 'call-of-duty-steam' })?.kind).toBe('shared')
    expect(svc.weakReasonFor({ exe: 'launcher.exe', presetId: 'roblox' })).toEqual({ kind: 'generic' })
    expect(svc.weakReasonFor({ exe: 'RobloxPlayerBeta.exe', presetId: 'roblox' })).toBeNull()
    expect(svc.weakReasonFor({ exe: 'cod.exe', presetId: 'generic-any-game' })).toBeNull()
    expect(svc.weakReasonFor({ exe: 'cod.exe', presetId: null })).toBeNull()
    expect(svc.weakReasonFor({ exe: 'cod.exe' })).toBeNull()
    expect(svc.weakReasonFor({ exe: 'cod.exe', presetId: 'no-such-preset' })).toBeNull()
  })

  it('a process inside the detected install folder matches', async () => {
    const { svc } = make(files, { paths: { 1: `${root}\\cod.exe` } })
    expect(await svc.runsInsideOwnFolder({ presetId: 'call-of-duty-steam' }, [1])).toBe(true)
  })

  it('the same name running from somewhere else does not match', async () => {
    const { svc } = make(files, { paths: { 2: 'D:\\Downloads\\cod.exe', 3: `${root}-copy\\cod.exe` } })
    expect(await svc.runsInsideOwnFolder({ presetId: 'call-of-duty-steam' }, [2, 3])).toBe(false)
  })

  it('an unreadable path is not a match', async () => {
    const { svc } = make(files, { paths: { 4: null } })
    expect(await svc.runsInsideOwnFolder({ presetId: 'call-of-duty-steam' }, [4])).toBe(false)
  })

  it('a game whose folder is not known cannot match at all', async () => {
    const { svc } = make({ 'C:\\Steam\\steamapps\\libraryfolders.vdf': '"libraryfolders" { }' }, { paths: { 5: `${root}\\cod.exe` } })
    expect(await svc.runsInsideOwnFolder({ presetId: 'call-of-duty-steam' }, [5])).toBe(false)
  })

  it('confirming a running program remembers its folder, and only that folder matches afterwards', async () => {
    const state = { data: createDefaultData() }
    const confirming = new LibraryService({
      presetsDir: PRESETS,
      log: () => undefined,
      detectContext: () => Promise.resolve({ fs: memFs({}), env: {}, steamPathFromRegistry: null }),
      listProcesses: () => Promise.resolve([{ name: 'cod.exe', pid: 100 }]),
      processPaths: () => Promise.resolve(new Map([[100, 'E:\\Games\\COD\\cod.exe']])),
      data: () => state.data,
      update: (change) => (state.data = change(state.data))
    })
    const next = await confirming.confirmExe('call-of-duty-steam', 'cod.exe')
    expect(next.library.confirmedDirs).toEqual({ 'call-of-duty-steam': 'E:\\Games\\COD' })
    const later = make({}, { data: next, paths: { 100: 'E:\\Games\\COD\\cod.exe', 101: 'E:\\Elsewhere\\cod.exe' } })
    expect(await later.svc.runsInsideOwnFolder({ presetId: 'call-of-duty-steam' }, [100])).toBe(true)
    expect(await later.svc.runsInsideOwnFolder({ presetId: 'call-of-duty-steam' }, [101])).toBe(false)
    expect(later.svc.clearExe('call-of-duty-steam').library.confirmedDirs).toEqual({})
  })

  it('a weak name is searchable like any other (the rule is about recognition, not about search)', () => {
    const p = shipped.find((x) => x.id === 'call-of-duty-steam')
    expect(p && presetMatchesQuery(p, 'cod.exe')).toBe(true)
  })
})

describe('installed Steam apps without a preset', () => {
  const lib = 'C:\\Steam\\steamapps'
  const files: Record<string, string> = {
    [`${lib}\\libraryfolders.vdf`]: '"libraryfolders" { }',
    // has a preset (ARC Raiders, by app id)
    [`${lib}\\appmanifest_1808500.acf`]: acf(1808500, 'ARC Raiders', 'ARC Raiders'),
    [`${lib}\\common\\ARC Raiders\\PioneerGame.exe`]: 'x',
    // no preset, a real game
    [`${lib}\\appmanifest_99001.acf`]: acf(99001, 'Indie Gem', 'Indie Gem'),
    [`${lib}\\common\\Indie Gem\\IndieGem.exe`]: 'x',
    [`${lib}\\common\\Indie Gem\\Binaries\\Win64\\IndieGem-Win64-Shipping.exe`]: 'x',
    [`${lib}\\common\\Indie Gem\\unins000.exe`]: 'x',
    // names that contain "ost", "demo" or "tool" inside another word are still games
    [`${lib}\\appmanifest_99002.acf`]: acf(99002, 'Frostpunk Demonstrator Toolbox Quest', 'FrostpunkQuest'),
    [`${lib}\\common\\FrostpunkQuest\\fq.exe`]: 'x',
    // tools, runtimes and extras
    [`${lib}\\appmanifest_228980.acf`]: acf(228980, 'Steamworks Common Redistributables', 'Steamworks Shared'),
    [`${lib}\\common\\Steamworks Shared\\x.dll`]: 'x',
    [`${lib}\\appmanifest_99003.acf`]: acf(99003, 'Cool Game Demo', 'Cool Game Demo'),
    [`${lib}\\common\\Cool Game Demo\\demo.exe`]: 'x',
    [`${lib}\\appmanifest_431960.acf`]: acf(431960, 'Wallpaper Engine', 'wallpaper_engine'),
    [`${lib}\\common\\wallpaper_engine\\we.exe`]: 'x',
    [`${lib}\\appmanifest_1493710.acf`]: acf(1493710, 'Proton Experimental', 'Proton - Experimental'),
    [`${lib}\\common\\Proton - Experimental\\p.exe`]: 'x',
    [`${lib}\\appmanifest_1628350.acf`]: acf(1628350, 'Steam Linux Runtime 3.0 (sniper)', 'SteamLinuxRuntime_sniper'),
    [`${lib}\\common\\SteamLinuxRuntime_sniper\\r.exe`]: 'x',
    [`${lib}\\appmanifest_99004.acf`]: acf(99004, 'Some Game Dedicated Server', 'SomeGameServer'),
    [`${lib}\\common\\SomeGameServer\\s.exe`]: 'x',
    [`${lib}\\appmanifest_99005.acf`]: acf(99005, 'Sound Thing Soundtrack', 'ST_OST'),
    [`${lib}\\common\\ST_OST\\a.mp3`]: 'x',
    // listed in a manifest but not on disk: not installed
    [`${lib}\\appmanifest_99006.acf`]: acf(99006, 'Ghost Game', 'Ghost Game')
  }

  it('lists the real games no preset matches, and leaves out tools, runtimes and extras', async () => {
    const { svc } = make(files)
    const r = await svc.detect()
    expect(r.games.map((g) => g.presetId)).toContain('arc-raiders')
    expect(r.unmatchedSteamApps.map((a) => a.name)).toEqual(['Frostpunk Demonstrator Toolbox Quest', 'Indie Gem'])
    expect(r.unmatchedSteamApps.find((a) => a.appId === 99001)?.installDir).toBe(`${lib}\\common\\Indie Gem`)
    expect(r.steam.skippedNonGames).toBe(7)
  })

  it('the name filter works on whole words', () => {
    for (const n of ['Steamworks Common Redistributables', 'Proton 9.0', 'Proton Experimental', 'Steam Linux Runtime 3.0 (sniper)', 'SteamVR', 'Steam Controller Configs', 'Wallpaper Engine', 'Soundpad']) {
      expect(isSteamNonGame(n), n).toBe(true)
    }
    for (const n of ['Some Dedicated Server', 'Some Benchmark', 'Hades Demo', 'Game Playtest', 'Game Soundtrack', 'Game OST', 'Level Tool', 'Game SDK', 'Visual C++ Redistributable']) {
      expect(isSteamNonGame(n), n).toBe(true)
    }
    for (const n of ['Frostpunk', 'Lost Ark', 'Demon Slayer', 'Ghostwire: Tokyo', 'Post Void', 'Stool Simulator', 'Toolkit Tycoon']) {
      expect(isSteamNonGame(n), n).toBe(false)
    }
  })

  it('finds the program candidates in the app folder (three levels deep, uninstallers skipped)', async () => {
    const { svc } = make(files)
    await svc.detect()
    expect(svc.unmatchedCandidates(99001).map((c) => c.relPath).sort()).toEqual(['Binaries\\Win64\\IndieGem-Win64-Shipping.exe', 'IndieGem.exe'])
    expect(() => svc.unmatchedCandidates(1808500)).toThrow(/not in the "Installed, no preset yet" list/)
  })

  it('creates a normal profile from the general preset: everything unticked, auto-apply off, the game\'s own name', async () => {
    const { svc, state } = make(files)
    await svc.detect()
    const next = await svc.createBasicProfile(99001, 'IndieGem.exe', 'Indie Gem')
    const g = next.games.find((x) => x.name === 'Indie Gem')
    expect(g).toMatchObject({
      id: 'indie-gem',
      name: 'Indie Gem',
      exe: 'IndieGem.exe',
      presetId: 'generic-any-game',
      bypassProfileId: null,
      gammaPreset: 'off',
      overlay: false,
      boost: { enabled: false, auto: false, closeApps: [], suspendApps: [], raisePriority: false, powerPlan: 'none' }
    })
    expect(state.data.games.some((x) => x.exe === 'IndieGem.exe')).toBe(true)
  })

  it('refuses a program that is not in the app folder, and an app that is not on the list', async () => {
    const { svc, state } = make(files)
    await svc.detect()
    const before = state.data.games.length
    await expect(svc.createBasicProfile(99001, 'notepad.exe', 'Indie Gem')).rejects.toThrow(/was not found in the install folder/)
    await expect(svc.createBasicProfile(123456, 'IndieGem.exe', 'x')).rejects.toThrow(/not in the "Installed, no preset yet" list/)
    expect(state.data.games).toHaveLength(before)
  })

  it('nothing is listed before a scan, and the generic preset still refuses a name nobody saw', () => {
    const generic = shipped.find((p) => p.id === 'generic-any-game')
    if (!generic) throw new Error('generic-any-game missing')
    expect(() =>
      buildProfileFromSelection(generic, defaultSelection(generic, 'Nobody.exe', []), {
        games: [],
        bypassProfileIds: [],
        confirmedExes: {},
        runningExes: new Set(),
        folderExes: new Set(['other.exe']),
        t: en
      })
    ).toThrow(/not running right now/)
  })
})
