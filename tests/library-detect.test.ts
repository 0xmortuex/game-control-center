import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { detectInstalledGames, listExeCandidates, normalizeName, parseSteamPathFromReg, presetNameKeys, type DetectContext, type DetectFs } from '../src/main/library/detect'
import { loadPresets } from '../src/main/library/presets'

const win = path.win32
const presets = loadPresets(path.join(__dirname, '..', 'resources', 'game-presets')).presets

/** An in-memory Windows tree. Keys are full file paths; folders are implied. Values are file text. */
function fakeFs(files: Record<string, string>, extraDirs: string[] = []): DetectFs {
  const norm = (p: string): string => win.normalize(p).replace(/[\\/]+$/, '').toLowerCase()
  const fileMap = new Map(Object.entries(files).map(([k, v]) => [norm(k), v]))
  const dirs = new Set<string>(extraDirs.map(norm))
  for (const k of fileMap.keys()) {
    let d = win.dirname(k)
    while (d !== win.dirname(d)) {
      dirs.add(norm(d))
      d = win.dirname(d)
    }
    dirs.add(norm(d))
  }
  const children = (dir: string): string[] => {
    const base = norm(dir)
    const out = new Set<string>()
    const original = new Map<string, string>()
    for (const k of [...Object.keys(files), ...extraDirs]) {
      const nk = norm(k)
      if (nk.startsWith(`${base}\\`)) {
        const rest = win.normalize(k).slice(win.normalize(dir).replace(/[\\/]+$/, '').length + 1)
        const first = rest.split('\\')[0] as string
        out.add(first.toLowerCase())
        original.set(first.toLowerCase(), first)
      }
    }
    return [...out].map((n) => original.get(n) as string)
  }
  return {
    readText: (f) => fileMap.get(norm(f)) ?? null,
    isDir: (p) => dirs.has(norm(p)),
    isFile: (p) => fileMap.has(norm(p)),
    listDir: (p) => (dirs.has(norm(p)) ? children(p) : []),
    fileSize: (p) => (fileMap.get(norm(p)) ?? '').length
  }
}

const ENV = {
  ProgramFiles: 'C:\\Program Files',
  'ProgramFiles(x86)': 'C:\\Program Files (x86)',
  ProgramData: 'C:\\ProgramData',
  LOCALAPPDATA: 'C:\\Users\\Owner\\AppData\\Local',
  APPDATA: 'C:\\Users\\Owner\\AppData\\Roaming',
  SystemDrive: 'C:'
}

const acf = (appid: number, name: string, installdir: string): string =>
  `"AppState"\n{\n\t"appid"\t\t"${appid}"\n\t"name"\t\t"${name}"\n\t"StateFlags"\t\t"4"\n\t"installdir"\t\t"${installdir.replaceAll('\\', '\\\\')}"\n}\n`

const libraryFolders = (...paths: string[]): string =>
  `"libraryfolders"\n{\n${paths.map((p, i) => `\t"${i}"\n\t{\n\t\t"path"\t\t"${p.replace(/\\/g, '\\\\')}"\n\t}\n`).join('')}}\n`

function ctx(fs: DetectFs, steamPathFromRegistry: string | null = null): DetectContext {
  return { fs, env: ENV, steamPathFromRegistry, now: () => new Date('2026-10-12T10:00:00Z') }
}

describe('name matching', () => {
  it('normalizes to letters and digits and drops parenthesised parts', () => {
    expect(normalizeName("Tom Clancy's Rainbow Six Siege")).toBe('tomclancysrainbowsixsiege')
    expect(normalizeName('Roblox (Roblox Player)')).toBe('roblox')
    expect(normalizeName('  ')).toBe('')
  })

  it('keys a preset by its name, its id and a tiny explicit alias list', () => {
    const ow = presets.find((p) => p.id === 'overwatch-2')
    expect(ow).toBeDefined()
    expect(presetNameKeys(ow as NonNullable<typeof ow>)).toEqual(expect.arrayContaining(['overwatch2', 'overwatch']))
  })
})

describe('Steam registry output', () => {
  it('takes SteamPath and turns slashes into backslashes', () => {
    const out = '\r\nHKEY_CURRENT_USER\\Software\\Valve\\Steam\r\n    SteamPath    REG_SZ    c:/program files (x86)/steam\r\n\r\n'
    expect(parseSteamPathFromReg(out)).toBe('c:\\program files (x86)\\steam')
    expect(parseSteamPathFromReg('ERROR: The system was unable to find the specified registry key or value.')).toBeNull()
  })
})

describe('detectInstalledGames: Steam', () => {
  const steam = 'C:\\Program Files (x86)\\Steam'
  const lib2 = 'D:\\SteamLibrary'
  const files: Record<string, string> = {
    [`${steam}\\steamapps\\libraryfolders.vdf`]: libraryFolders(steam, lib2),
    [`${steam}\\steamapps\\appmanifest_730.acf`]: acf(730, 'Counter-Strike 2', 'Counter-Strike Global Offensive'),
    [`${steam}\\steamapps\\common\\Counter-Strike Global Offensive\\game\\bin\\win64\\cs2.exe`]: 'x',
    [`${lib2}\\steamapps\\appmanifest_252490.acf`]: acf(252490, 'Rust', 'Rust'),
    [`${lib2}\\steamapps\\common\\Rust\\RustClient.exe`]: 'x',
    // installed according to a manifest, but the folder is gone: not "installed"
    [`${lib2}\\steamapps\\appmanifest_578080.acf`]: acf(578080, 'PUBG', 'PUBG'),
    // not in the library at all
    [`${lib2}\\steamapps\\appmanifest_99999.acf`]: acf(99999, 'Some Indie', 'Some Indie'),
    [`${lib2}\\steamapps\\common\\Some Indie\\indie.exe`]: 'x',
    // matched by install-folder name when the app id is not in the data
    [`${lib2}\\steamapps\\appmanifest_111.acf`]: acf(111, 'Terraria', 'Terraria'),
    [`${lib2}\\steamapps\\common\\Terraria\\Terraria.exe`]: 'x'
  }

  it('matches by app id across every library folder and by install-folder name', () => {
    const r = detectInstalledGames(presets, ctx(fakeFs(files), steam))
    const byId = Object.fromEntries(r.games.map((g) => [g.presetId, g]))
    expect(byId['counter-strike-2']?.matchedBy).toBe('steam-app-id')
    expect(byId['counter-strike-2']?.installDir).toBe(`${steam}\\steamapps\\common\\Counter-Strike Global Offensive`)
    expect(byId['rust']?.installDir).toBe(`${lib2}\\steamapps\\common\\Rust`)
    expect(byId['pubg-battlegrounds']).toBeUndefined()
    expect(r.steam.source).toBe('registry')
    expect(r.steam.libraries).toEqual([steam, lib2])
    expect(r.steam.installedApps).toBe(4)
    expect(r.problems).toEqual([])
    // Terraria's app id IS in the data (105600), so a manifest with another id falls back to the folder name
    expect(byId['terraria']?.matchedBy).toBe('steam-install-folder')
  })

  it('uses the default folder when the registry has nothing, and says so', () => {
    const r = detectInstalledGames(presets, ctx(fakeFs(files, []), null))
    expect(r.steam.source).toBe('default')
    expect(r.games.some((g) => g.presetId === 'rust')).toBe(true)
  })

  it('explains an empty result: no Steam anywhere', () => {
    const r = detectInstalledGames(presets, ctx(fakeFs({}), null))
    expect(r.steam.path).toBeNull()
    expect(r.steam.source).toBe('none')
    expect(r.games).toEqual([])
    const steamReport = r.launchers.find((l) => l.launcher === 'steam')
    expect(steamReport?.found).toBe(false)
    expect(steamReport?.detail).toMatch(/not found/i)
  })

  it('reports a manifest it cannot read and keeps going', () => {
    const broken = { ...files, [`${steam}\\steamapps\\appmanifest_5.acf`]: '"AppState" { "appid" "x" ' }
    const r = detectInstalledGames(presets, ctx(fakeFs(broken), steam))
    expect(r.problems.some((p) => p.includes('appmanifest_5.acf'))).toBe(true)
    expect(r.games.some((g) => g.presetId === 'counter-strike-2')).toBe(true)
  })

  it('refuses an install folder name that walks out of the library', () => {
    const evil = { ...files, [`${steam}\\steamapps\\appmanifest_730.acf`]: acf(730, 'x', '..\\..\\Windows') }
    const r = detectInstalledGames(presets, ctx(fakeFs(evil), steam))
    expect(r.games.some((g) => g.presetId === 'counter-strike-2')).toBe(false)
    expect(r.problems.some((p) => /plain folder name/.test(p))).toBe(true)
  })

  it('never lists a generic preset', () => {
    const r = detectInstalledGames(presets, ctx(fakeFs(files), steam))
    expect(r.games.some((g) => g.presetId.startsWith('generic-'))).toBe(false)
  })
})

describe('detectInstalledGames: other launchers', () => {
  const epicDir = 'C:\\ProgramData\\Epic\\EpicGamesLauncher\\Data\\Manifests'
  const files: Record<string, string> = {
    [`${epicDir}\\ABC123.item`]: JSON.stringify({
      FormatVersion: 0,
      DisplayName: 'Fortnite',
      InstallLocation: 'C:\\Program Files\\Epic Games\\Fortnite',
      LaunchExecutable: 'FortniteGame\\Binaries\\Win64\\FortniteClient-Win64-Shipping.exe',
      AccessToken: 'must never be read or returned'
    }),
    [`${epicDir}\\BAD.item`]: '{ nope',
    'C:\\Program Files\\Epic Games\\Fortnite\\FortniteLauncher.exe': 'x',
    'C:\\Riot Games\\VALORANT\\live\\VALORANT.exe': 'x',
    'C:\\Riot Games\\League of Legends\\LeagueClient.exe': 'x',
    'C:\\Program Files (x86)\\Overwatch\\Overwatch Launcher.exe': 'x',
    'C:\\Program Files (x86)\\Random App\\app.exe': 'x',
    'C:\\Users\\Owner\\AppData\\Local\\Roblox\\Versions\\version-0123456789abcdef\\RobloxPlayerBeta.exe': 'x',
    'C:\\Program Files (x86)\\Minecraft Launcher\\MinecraftLauncher.exe': 'x'
  }

  it('reads Epic manifests, Riot and Battle.net folder names, Roblox versions and the Minecraft launcher', () => {
    const r = detectInstalledGames(presets, ctx(fakeFs(files)))
    const by = Object.fromEntries(r.games.map((g) => [g.presetId, g]))
    expect(by['fortnite']).toMatchObject({ launcher: 'epic', matchedBy: 'epic-manifest', installDir: 'C:\\Program Files\\Epic Games\\Fortnite', exeHint: 'FortniteClient-Win64-Shipping.exe' })
    expect(by['valorant']).toMatchObject({ launcher: 'riot', installDir: 'C:\\Riot Games\\VALORANT' })
    expect(by['league-of-legends']).toMatchObject({ launcher: 'riot' })
    expect(by['overwatch-2']).toMatchObject({ launcher: 'battle-net', foundAs: 'Overwatch' })
    expect(by['roblox']).toMatchObject({ launcher: 'roblox', matchedBy: 'roblox-versions', exeHint: 'RobloxPlayerBeta.exe' })
    expect(by['minecraft-java']).toMatchObject({ launcher: 'minecraft' })
    // unknown folders are not games of the library
    expect(r.games.some((g) => g.foundAs === 'Random App')).toBe(false)
    // a broken manifest is reported, not swallowed
    expect(r.problems.some((p) => p.includes('BAD.item'))).toBe(true)
    // the manifest's secrets are not part of the result
    expect(JSON.stringify(r)).not.toContain('must never be read')
  })

  it('does not match a Program Files folder for a game that is not a Battle.net game', () => {
    const r = detectInstalledGames(presets, ctx(fakeFs({ 'C:\\Program Files (x86)\\Rust\\Rust.exe': 'x' })))
    expect(r.games.some((g) => g.presetId === 'rust')).toBe(false)
  })

  it('does not guess when a folder name fits two presets', () => {
    // Both call-of-duty presets carry the name "Call of Duty"; only the Battle.net one lists battle-net.
    const r = detectInstalledGames(presets, ctx(fakeFs({ 'C:\\Program Files (x86)\\Call of Duty\\cod.exe': 'x' })))
    expect(r.games.filter((g) => g.presetId.startsWith('call-of-duty'))).toHaveLength(1)
    expect(r.games.find((g) => g.presetId.startsWith('call-of-duty'))?.presetId).toBe('call-of-duty-battlenet')
  })
})

describe('listExeCandidates', () => {
  const root = 'C:\\Games\\Sample'
  const fs = fakeFs({
    [`${root}\\Sample.exe`]: '1234',
    [`${root}\\unins000.exe`]: 'x',
    [`${root}\\CrashReportClient.exe`]: 'x',
    [`${root}\\readme.txt`]: 'x',
    [`${root}\\bin\\Sample-Win64-Shipping.exe`]: '12345678',
    [`${root}\\bin\\x64\\deep.exe`]: 'x',
    [`${root}\\bin\\x64\\deeper\\too-deep.exe`]: 'x',
    [`${root}\\_CommonRedist\\vcredist_x64.exe`]: 'x'
  })

  it('lists program files in the top levels, skips installers and crash tools, puts listed names first', () => {
    const c = listExeCandidates(root, { exes: [{ name: 'sample-win64-shipping.exe', role: 'game', verified: false }] }, fs, 2)
    expect(c.map((x) => x.relPath)).toEqual(['bin\\Sample-Win64-Shipping.exe', 'Sample.exe', 'bin\\x64\\deep.exe'])
    expect(c[0]).toMatchObject({ listedByPreset: true, sizeBytes: 8 })
    expect(c.some((x) => x.name === 'too-deep.exe')).toBe(false)
  })

  it('searches three levels by default, which finds Source 2 games (game/bin/win64) but not deeper folders', () => {
    const cs = fakeFs({
      'C:\\Games\\cs\\game\\bin\\win64\\cs2.exe': 'x',
      'C:\\Games\\cs\\game\\bin\\win64\\vendor\\too-far.exe': 'x'
    })
    const c = listExeCandidates('C:\\Games\\cs', { exes: [] }, cs)
    expect(c.map((x) => x.relPath)).toEqual(['game\\bin\\win64\\cs2.exe'])
  })
  it('returns nothing for a folder that does not exist', () => {
    expect(listExeCandidates('C:\\Nope', { exes: [] }, fs)).toEqual([])
  })
})
