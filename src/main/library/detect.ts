/**
 * Finds which library games are installed on this PC. Read-only and offline.
 *
 * What it reads (and nothing else):
 *   - Steam: HKCU\Software\Valve\Steam SteamPath (or the default folder),
 *     steamapps\libraryfolders.vdf, and each library's appmanifest_*.acf.
 *   - Epic: the launcher's Manifests\*.item files (name, install folder).
 *   - Folder NAMES under the standard install roots of Riot, Battle.net,
 *     the EA app and Ubisoft Connect.
 *   - Roblox's Versions folders and the Minecraft launcher's folder.
 * It never opens saved logins, account files, tokens or launcher caches.
 *
 * A match only means "this game seems to be installed here". It never decides
 * which program is the game: that is confirmed by the owner.
 */
import fs from 'node:fs'
import path from 'node:path'
import type { GamePreset } from '../../shared/preset-schema'
import { isGameRole, isGenericPreset, isSteamNonGame } from '../../shared/library'
import type { DetectedGame, DetectionResult, ExeCandidate, LauncherId, LauncherReport, UnmatchedSteamApp } from '../../shared/types'
import { parseAppManifest, parseLibraryFolders } from './vdf'
import { t } from '../i18n'

const win = path.win32

export interface DetectFs {
  /** File text, or null when the file does not exist. Other errors are thrown. */
  readText(file: string): string | null
  isDir(p: string): boolean
  isFile(p: string): boolean
  /** Entry names, or [] when the folder does not exist. Other errors are thrown. */
  listDir(p: string): string[]
  fileSize(p: string): number
}

export const realDetectFs: DetectFs = {
  readText(file) {
    try {
      return fs.readFileSync(file, 'utf8')
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') return null
      throw err
    }
  },
  isDir(p) {
    try {
      return fs.statSync(p).isDirectory()
    } catch {
      return false
    }
  },
  isFile(p) {
    try {
      return fs.statSync(p).isFile()
    } catch {
      return false
    }
  },
  listDir(p) {
    try {
      return fs.readdirSync(p)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') return []
      throw err
    }
  },
  fileSize(p) {
    return fs.statSync(p).size
  }
}

export interface DetectContext {
  fs: DetectFs
  env: Readonly<Record<string, string | undefined>>
  /** SteamPath from the registry, or null when the key is missing. */
  steamPathFromRegistry: string | null
  now?: () => Date
}

// ---- names -------------------------------------------------------------------------

/** Lower case letters and digits only, parenthesised parts dropped: "Roblox (Roblox Player)" -> "roblox". */
export function normalizeName(s: string): string {
  return s
    .replace(/\([^)]*\)/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
}

/**
 * Folder names some launchers use that are not the game's name. Kept tiny and
 * explicit; anything not listed here must match the preset name exactly.
 */
const FOLDER_ALIASES: Readonly<Record<string, readonly string[]>> = {
  'overwatch-2': ['Overwatch'],
  'call-of-duty-battlenet': ['Call of Duty']
}

export function presetNameKeys(p: Pick<GamePreset, 'id' | 'name'>): string[] {
  const keys = new Set<string>([normalizeName(p.name), normalizeName(p.id.replace(/-/g, ' '))])
  for (const alias of FOLDER_ALIASES[p.id] ?? []) keys.add(normalizeName(alias))
  keys.delete('')
  return [...keys]
}

/** A folder or manifest name must equal exactly one preset's key to count as a match. */
function matchByName(presets: readonly GamePreset[], name: string, platform: GamePreset['platforms'][number]): { preset: GamePreset | null; ambiguous: boolean } {
  const key = normalizeName(name)
  if (key === '') return { preset: null, ambiguous: false }
  const hits = presets.filter((p) => !isGenericPreset(p) && p.platforms.includes(platform) && presetNameKeys(p).includes(key))
  if (hits.length === 1) return { preset: hits[0] ?? null, ambiguous: false }
  return { preset: null, ambiguous: hits.length > 1 }
}

// ---- Steam --------------------------------------------------------------------------

/** Pull SteamPath out of `reg query "HKCU\Software\Valve\Steam" /v SteamPath`. */
export function parseSteamPathFromReg(stdout: string): string | null {
  const m = /SteamPath\s+REG_SZ\s+(.+?)\s*$/im.exec(stdout)
  const value = m?.[1]
  return value ? win.normalize(value.replace(/\//g, '\\')) : null
}

function steamLibraries(ctx: DetectContext, steamPath: string, problems: string[]): string[] {
  const libs: string[] = [steamPath]
  const file = win.join(steamPath, 'steamapps', 'libraryfolders.vdf')
  let text: string | null
  try {
    text = ctx.fs.readText(file)
  } catch (err) {
    problems.push(t('library.detect.steamListUnreadable', { file, error: (err as Error).message }))
    return libs
  }
  if (text === null) {
    problems.push(t('library.detect.steamListMissing', { file }))
    return libs
  }
  try {
    for (const p of parseLibraryFolders(text)) libs.push(win.normalize(p))
  } catch (err) {
    problems.push(t('library.detect.steamFileUnreadable', { file, error: (err as Error).message }))
  }
  const seen = new Set<string>()
  return libs.filter((l) => {
    const k = l.toLowerCase().replace(/[\\/]+$/, '')
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
}

/** An installdir comes from a file on disk; it must be one plain folder name. */
function isPlainFolderName(s: string): boolean {
  return s !== '' && s !== '.' && s !== '..' && !/[\\/:*?"<>|]/.test(s)
}

// ---- main ---------------------------------------------------------------------------

export function detectInstalledGames(presets: readonly GamePreset[], ctx: DetectContext): DetectionResult {
  const problems: string[] = []
  const launchers: LauncherReport[] = []
  const found = new Map<string, DetectedGame>()
  const add = (g: DetectedGame): void => {
    if (!found.has(g.presetId)) found.set(g.presetId, g)
  }
  const real = presets.filter((p) => !isGenericPreset(p))

  const env = ctx.env
  const pf = env['ProgramFiles'] ?? 'C:\\Program Files'
  const pf86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
  const programData = env['ProgramData'] ?? 'C:\\ProgramData'
  const localAppData = env['LOCALAPPDATA']
  const appData = env['APPDATA']
  const systemDrive = env['SystemDrive'] ?? 'C:'

  // Steam ----------------------------------------------------------------------------
  let steamPath: string | null = null
  let steamSource: DetectionResult['steam']['source'] = 'none'
  if (ctx.steamPathFromRegistry && ctx.fs.isDir(ctx.steamPathFromRegistry)) {
    steamPath = ctx.steamPathFromRegistry
    steamSource = 'registry'
  } else {
    const fallback = win.join(pf86, 'Steam')
    if (ctx.fs.isDir(fallback)) {
      steamPath = fallback
      steamSource = 'default'
    }
  }
  let libraries: string[] = []
  let installedApps = 0
  let skippedNonGames = 0
  const unmatchedSteamApps: UnmatchedSteamApp[] = []
  if (steamPath) {
    libraries = steamLibraries(ctx, steamPath, problems)
    const byAppId = new Map<number, GamePreset[]>()
    for (const p of real) {
      if (p.steamAppId !== null) byAppId.set(p.steamAppId, [...(byAppId.get(p.steamAppId) ?? []), p])
    }
    for (const lib of libraries) {
      const steamapps = win.join(lib, 'steamapps')
      let names: string[]
      try {
        names = ctx.fs.listDir(steamapps).filter((n) => /^appmanifest_\d+\.acf$/i.test(n))
      } catch (err) {
        problems.push(t('library.detect.steamDirUnlisted', { dir: steamapps, error: (err as Error).message }))
        continue
      }
      for (const name of names) {
        const file = win.join(steamapps, name)
        let manifest
        try {
          const text = ctx.fs.readText(file)
          if (text === null) continue
          manifest = parseAppManifest(text)
        } catch (err) {
          problems.push(t('library.detect.steamFileUnreadable', { file, error: (err as Error).message }))
          continue
        }
        if (!isPlainFolderName(manifest.installDir)) {
          problems.push(t('library.detect.steamBadFolderName', { file }))
          continue
        }
        const installDir = win.join(steamapps, 'common', manifest.installDir)
        if (!ctx.fs.isDir(installDir)) continue
        installedApps++
        const byId = byAppId.get(manifest.appId) ?? []
        if (byId.length > 0) {
          for (const p of byId) add({ presetId: p.id, launcher: 'steam', installDir, matchedBy: 'steam-app-id', foundAs: manifest.name, exeHint: null })
          continue
        }
        const hit = matchByName(real, manifest.installDir, 'steam')
        if (hit.preset) {
          add({ presetId: hit.preset.id, launcher: 'steam', installDir, matchedBy: 'steam-install-folder', foundAs: manifest.installDir, exeHint: null })
        } else if (hit.ambiguous) {
          problems.push(t('library.detect.steamAmbiguous', { folder: manifest.installDir }))
        } else if (isSteamNonGame(manifest.name) || isSteamNonGame(manifest.installDir)) {
          skippedNonGames++
        } else if (!unmatchedSteamApps.some((a) => a.appId === manifest.appId)) {
          unmatchedSteamApps.push({ appId: manifest.appId, name: manifest.name, installDir })
        }
      }
    }
    launchers.push({
      launcher: 'steam',
      found: true,
      detail: t('library.detect.steamFound', {
        path: steamPath,
        source: steamSource === 'registry' ? t('library.detect.steamFromRegistry') : t('library.detect.steamDefaultFolder'),
        libraries: t('library.detect.steamLibraries', { count: libraries.length }),
        apps: t('library.detect.steamApps', { count: installedApps })
      })
    })
  } else {
    launchers.push({
      launcher: 'steam',
      found: false,
      detail: t('library.detect.steamNotFound', { dir: win.join(pf86, 'Steam') })
    })
  }

  // Epic -----------------------------------------------------------------------------
  const epicDir = win.join(programData, 'Epic', 'EpicGamesLauncher', 'Data', 'Manifests')
  if (ctx.fs.isDir(epicDir)) {
    let epicSeen = 0
    for (const name of ctx.fs.listDir(epicDir).filter((n) => /\.item$/i.test(n))) {
      const file = win.join(epicDir, name)
      try {
        const text = ctx.fs.readText(file)
        if (text === null) continue
        const j: unknown = JSON.parse(text)
        if (typeof j !== 'object' || j === null) throw new Error('not an object')
        const m = j as { DisplayName?: unknown; InstallLocation?: unknown; LaunchExecutable?: unknown }
        if (typeof m.DisplayName !== 'string' || typeof m.InstallLocation !== 'string') throw new Error('no DisplayName or InstallLocation')
        const installDir = win.normalize(m.InstallLocation)
        if (!ctx.fs.isDir(installDir)) continue
        epicSeen++
        const hit = matchByName(real, m.DisplayName, 'epic')
        if (hit.preset) {
          const exe = typeof m.LaunchExecutable === 'string' ? win.basename(m.LaunchExecutable) : null
          add({ presetId: hit.preset.id, launcher: 'epic', installDir, matchedBy: 'epic-manifest', foundAs: m.DisplayName, exeHint: exe && /\.exe$/i.test(exe) ? exe : null })
        } else if (hit.ambiguous) {
          problems.push(t('library.detect.epicAmbiguous', { name: m.DisplayName }))
        }
      } catch (err) {
        problems.push(t('library.detect.epicFileUnreadable', { file, error: (err as Error).message }))
      }
    }
    launchers.push({ launcher: 'epic', found: true, detail: t('library.detect.epicFound', { dir: epicDir, count: epicSeen }) })
  } else {
    launchers.push({ launcher: 'epic', found: false, detail: t('library.detect.epicNotFound', { dir: epicDir }) })
  }

  // Folder-name launchers ------------------------------------------------------------
  interface FolderRoot {
    launcher: LauncherId
    platform: GamePreset['platforms'][number]
    roots: string[]
    /** Folder that proves the launcher itself is installed. */
    marker: string[]
    label: string
  }
  const folderRoots: FolderRoot[] = [
    { launcher: 'riot', platform: 'riot-client', roots: [win.join(systemDrive, 'Riot Games')], marker: [win.join(systemDrive, 'Riot Games'), win.join(programData, 'Riot Games')], label: 'Riot Games' },
    { launcher: 'battle-net', platform: 'battle-net', roots: [pf86, pf], marker: [win.join(programData, 'Battle.net'), win.join(pf86, 'Battle.net')], label: 'Battle.net' },
    { launcher: 'ea', platform: 'ea', roots: [win.join(pf, 'EA Games'), win.join(pf, 'Electronic Arts'), win.join(pf86, 'Origin Games')], marker: [win.join(pf, 'Electronic Arts', 'EA Desktop'), win.join(pf, 'EA Games')], label: 'EA app' },
    { launcher: 'ubisoft', platform: 'ubisoft', roots: [win.join(pf86, 'Ubisoft', 'Ubisoft Game Launcher', 'games')], marker: [win.join(pf86, 'Ubisoft', 'Ubisoft Game Launcher')], label: 'Ubisoft Connect' }
  ]
  for (const fr of folderRoots) {
    let count = 0
    for (const root of fr.roots) {
      for (const folder of ctx.fs.listDir(root)) {
        const dir = win.join(root, folder)
        if (!ctx.fs.isDir(dir)) continue
        const hit = matchByName(real, folder, fr.platform)
        if (hit.preset) {
          count++
          add({ presetId: hit.preset.id, launcher: fr.launcher, installDir: dir, matchedBy: 'install-folder', foundAs: folder, exeHint: null })
        } else if (hit.ambiguous) {
          problems.push(t('library.detect.folderAmbiguous', { launcher: fr.label, dir }))
        }
      }
    }
    const present = fr.marker.some((m) => ctx.fs.isDir(m))
    launchers.push({
      launcher: fr.launcher,
      found: present || count > 0,
      detail: present || count > 0 ? t('library.detect.folderFound', { launcher: fr.label, count }) : t('library.detect.folderNotFound', { launcher: fr.label })
    })
  }

  // Roblox ---------------------------------------------------------------------------
  const robloxPreset = real.find((p) => p.id === 'roblox')
  const robloxRoots = [localAppData ? win.join(localAppData, 'Roblox', 'Versions') : null, win.join(pf86, 'Roblox', 'Versions')].filter((r): r is string => r !== null)
  let robloxDir: string | null = null
  for (const root of robloxRoots) {
    for (const v of ctx.fs.listDir(root)) {
      const dir = win.join(root, v)
      if (ctx.fs.isFile(win.join(dir, 'RobloxPlayerBeta.exe'))) {
        robloxDir = dir
        break
      }
    }
    if (robloxDir) break
  }
  if (robloxDir && robloxPreset) {
    add({ presetId: robloxPreset.id, launcher: 'roblox', installDir: robloxDir, matchedBy: 'roblox-versions', foundAs: win.basename(robloxDir), exeHint: 'RobloxPlayerBeta.exe' })
  }
  launchers.push({
    launcher: 'roblox',
    found: robloxDir !== null,
    detail: robloxDir ? t('library.detect.robloxFound', { dir: robloxDir }) : t('library.detect.robloxNotFound')
  })

  // Minecraft launcher ---------------------------------------------------------------
  const mcLauncher = win.join(pf86, 'Minecraft Launcher')
  const mcData = appData ? win.join(appData, '.minecraft') : null
  const mcFolder = ctx.fs.isFile(win.join(mcLauncher, 'MinecraftLauncher.exe')) ? mcLauncher : mcData && ctx.fs.isDir(mcData) ? mcData : null
  const mcPreset = real.find((p) => p.id === 'minecraft-java')
  if (mcFolder && mcPreset) {
    add({ presetId: mcPreset.id, launcher: 'minecraft', installDir: mcFolder, matchedBy: 'minecraft-launcher', foundAs: win.basename(mcFolder), exeHint: null })
  }
  launchers.push({
    launcher: 'minecraft',
    found: mcFolder !== null,
    detail: mcFolder ? t('library.detect.minecraftFound', { dir: mcFolder }) : t('library.detect.minecraftNotFound')
  })

  return {
    at: (ctx.now ?? (() => new Date()))().toISOString(),
    steam: { path: steamPath, source: steamSource, libraries, installedApps, skippedNonGames },
    launchers,
    games: [...found.values()],
    unmatchedSteamApps: unmatchedSteamApps.sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' })),
    problems
  }
}

// ---- program files in an install folder --------------------------------------------

const SKIP_DIRS = /^(_commonredist|commonredist|redist|redistributables?|directx|dotnet|vcredist|__installer|installer|easyanticheat|battleye|crashpad|crashreporter|crashreportclient|prerequisites|thirdparty|third_party)$/i
const SKIP_EXES = /^(unins\d*|uninstall.*|crashreport.*|crashhandler.*|unitycrashhandler.*|crashpad.*|vc_?redist.*|dxsetup|dotnet.*|ndp.*|setup|installer|updater|bootstrapper)\.exe$/i
const EXE_NAME = /^[^\\/:*?"<>|\r\n]+\.exe$/i
const MAX_CANDIDATES = 80
/** How many folder levels below the install folder are searched (three: Source 2 games such as Counter-Strike 2 keep theirs in game\bin\win64). Raise it to find programs that sit deeper still. */
export const EXE_SCAN_DEPTH = 3
const MAX_FOLDERS = 400

/**
 * Program files in the top levels of a game's install folder (the folder, its
 * sub-folders and their sub-folders). Many games keep the real program deeper
 * than that (Unreal "-Shipping.exe", Source 2 "game\bin\win64"); the
 * running-programs picker covers it.
 */
export function listExeCandidates(installDir: string, preset: Pick<GamePreset, 'exes'>, dfs: DetectFs, maxDepth = EXE_SCAN_DEPTH): ExeCandidate[] {
  const listed = new Set(preset.exes.filter((e) => isGameRole(e.role)).map((e) => e.name.toLowerCase()))
  const out: ExeCandidate[] = []
  let folders = 0
  const walk = (dir: string, rel: string, depth: number): void => {
    if (folders++ >= MAX_FOLDERS) return
    for (const name of dfs.listDir(dir).sort((a, b) => a.localeCompare(b))) {
      if (out.length >= MAX_CANDIDATES) return
      const full = win.join(dir, name)
      if (EXE_NAME.test(name)) {
        if (SKIP_EXES.test(name) || !dfs.isFile(full)) continue
        out.push({ name, relPath: rel === '' ? name : win.join(rel, name), sizeBytes: dfs.fileSize(full), listedByPreset: listed.has(name.toLowerCase()) })
      } else if (depth < maxDepth && !SKIP_DIRS.test(name) && dfs.isDir(full)) {
        walk(full, rel === '' ? name : win.join(rel, name), depth + 1)
      }
    }
  }
  walk(installDir, '', 0)
  const depthOf = (c: ExeCandidate): number => c.relPath.split('\\').length
  return out.sort((a, b) => Number(b.listedByPreset) - Number(a.listedByPreset) || depthOf(a) - depthOf(b) || a.name.localeCompare(b.name))
}
