/**
 * App data (%APPDATA%\game-control-center\data.json): settings, bypass
 * profiles and per-game profiles. Every change is validated against the
 * schema before it is written. The operations are pure functions so they are
 * unit tested without touching disk.
 */
import { findCrosshair } from '../shared/crosshair-presets'
import type { Language } from '../shared/i18n/types'
import { APP_DATA_VERSION, appDataSchema, DEFAULT_CROSSHAIR_SETTINGS, type AppData, type BypassProfile, type GameProfile, type SettingsPatch, type UserCrosshair } from '../shared/schemas'
import { DISCORD_PRESET_ARGS, ROBLOX_PRESET_ARGS } from './bypass/winws-args'
import { loadAppData } from './data-migration'
import { writeJsonFile } from './json-file'

export const DEFAULT_ZAPRET_DIR = 'C:\\zapret-v72.10'

/** `language`: the one a first run picks from the Windows display language (languageFromLocales in src/shared/i18n). */
export function createDefaultData(robloxArgs: readonly string[] = ROBLOX_PRESET_ARGS, language: Language = 'en'): AppData {
  return {
    version: APP_DATA_VERSION,
    settings: {
      theme: 'dark',
      uiMode: 'simple',
      language,
      startMinimized: false,
      zapretDir: DEFAULT_ZAPRET_DIR,
      overlay: {
        hotkey: 'CommandOrControl+Shift+O',
        position: 'top-right',
        opacity: 0.85,
        showFps: true,
        showPing: true,
        showCpu: true,
        showGpu: true,
        showClock: true
      },
      gamma: {
        hotkey: 'CommandOrControl+Shift+G',
        hotkeyPreset: 'light',
        custom: { gamma: 1.4, brightness: 0.04, contrast: 1.05 }
      },
      pingTargets: [
        { id: 'cloudflare', label: 'Cloudflare 1.1.1.1', host: '1.1.1.1' },
        { id: 'google', label: 'Google 8.8.8.8', host: '8.8.8.8' },
        { id: 'discord', label: 'Discord', host: 'discord.com' },
        { id: 'roblox', label: 'Roblox', host: 'roblox.com' }
      ],
      crosshair: { ...DEFAULT_CROSSHAIR_SETTINGS }
    },
    bypassProfiles: [
      { id: 'roblox', name: 'Roblox (owner preset)', args: [...robloxArgs], builtIn: true },
      { id: 'discord', name: 'Discord', args: [...DISCORD_PRESET_ARGS], builtIn: true }
    ],
    games: [
      {
        id: 'roblox',
        name: 'Roblox',
        exe: 'RobloxPlayerBeta.exe',
        bypassProfileId: 'roblox',
        boost: {
          enabled: false,
          auto: false,
          closeApps: [],
          suspendApps: [],
          raisePriority: true,
          powerPlan: 'none',
          relaunchClosed: true
        },
        gammaPreset: 'off',
        overlay: false
      }
    ],
    library: { confirmedExes: {} },
    crosshairs: []
  }
}

function validated(data: AppData): AppData {
  return appDataSchema.parse(data)
}

export function applySettingsPatch(data: AppData, patch: SettingsPatch): AppData {
  const wanted = patch.crosshair?.defaultPresetId
  if (wanted && !findCrosshair(data.crosshairs, wanted)) throw new Error(`The default crosshair "${wanted}" does not exist.`)
  return validated({ ...data, settings: { ...data.settings, ...patch } })
}

export function upsertGame(data: AppData, game: GameProfile): AppData {
  if (game.bypassProfileId && !data.bypassProfiles.some((p) => p.id === game.bypassProfileId)) {
    throw new Error(`bypass profile "${game.bypassProfileId}" does not exist`)
  }
  if (game.crosshair?.show && !findCrosshair(data.crosshairs, game.crosshair.presetId)) {
    throw new Error(`The crosshair "${game.crosshair.presetId}" for ${game.name} does not exist. Choose one that is in the Crosshair library.`)
  }
  const clash = data.games.find((g) => g.id !== game.id && g.exe.toLowerCase() === game.exe.toLowerCase())
  if (clash) throw new Error(`${game.exe} is already used by the game "${clash.name}"`)
  const exists = data.games.some((g) => g.id === game.id)
  const games = exists ? data.games.map((g) => (g.id === game.id ? game : g)) : [...data.games, game]
  return validated({ ...data, games })
}

export function removeGame(data: AppData, id: string): AppData {
  if (!data.games.some((g) => g.id === id)) throw new Error(`game "${id}" does not exist`)
  return validated({ ...data, games: data.games.filter((g) => g.id !== id) })
}

export function upsertBypassProfile(data: AppData, profile: BypassProfile): AppData {
  const existing = data.bypassProfiles.find((p) => p.id === profile.id)
  // builtIn is owned by the app, never by the caller.
  const next = { ...profile, builtIn: existing?.builtIn ?? false }
  const bypassProfiles = existing
    ? data.bypassProfiles.map((p) => (p.id === profile.id ? next : p))
    : [...data.bypassProfiles, next]
  return validated({ ...data, bypassProfiles })
}

export function removeBypassProfile(data: AppData, id: string): AppData {
  const profile = data.bypassProfiles.find((p) => p.id === id)
  if (!profile) throw new Error(`bypass profile "${id}" does not exist`)
  if (profile.builtIn) throw new Error(`"${profile.name}" is built in and cannot be deleted`)
  const user = data.games.find((g) => g.bypassProfileId === id)
  if (user) throw new Error(`"${profile.name}" is used by the game "${user.name}"; change that game first`)
  return validated({ ...data, bypassProfiles: data.bypassProfiles.filter((p) => p.id !== id) })
}

export const MAX_USER_CROSSHAIRS = 100

/** Add a saved crosshair, or replace the one with the same id (used for create, rename, duplicate and undo of a delete). */
export function upsertCrosshair(data: AppData, c: UserCrosshair): AppData {
  const exists = data.crosshairs.some((x) => x.id === c.id)
  if (!exists && data.crosshairs.length >= MAX_USER_CROSSHAIRS) {
    throw new Error(`You already have ${MAX_USER_CROSSHAIRS} saved crosshairs, the most that can be kept. Delete one first.`)
  }
  const crosshairs = exists ? data.crosshairs.map((x) => (x.id === c.id ? c : x)) : [...data.crosshairs, c]
  return validated({ ...data, crosshairs })
}

export function removeCrosshair(data: AppData, id: string): AppData {
  if (!data.crosshairs.some((c) => c.id === id)) throw new Error(`The crosshair "${id}" does not exist (stock crosshairs cannot be deleted).`)
  return validated({ ...data, crosshairs: data.crosshairs.filter((c) => c.id !== id) })
}

export class DataStore {
  private constructor(
    private readonly filePath: string,
    private data: AppData
  ) {}

  /**
   * Open the data file, creating it from defaults when it does not exist. Invalid files throw.
   * An older version is migrated first (with a backup); `onMigrated` is told so it can be logged.
   */
  static open(filePath: string, makeDefaults: () => AppData, onMigrated?: (from: number, backupPath: string) => void): DataStore {
    const existing = loadAppData(filePath)
    if (existing) {
      if (existing.migratedFrom !== null && existing.backupPath) onMigrated?.(existing.migratedFrom, existing.backupPath)
      return new DataStore(filePath, existing.data)
    }
    const defaults = validated(makeDefaults())
    writeJsonFile(filePath, defaults)
    return new DataStore(filePath, defaults)
  }

  get(): AppData {
    return this.data
  }

  update(change: (data: AppData) => AppData): AppData {
    const next = change(this.data)
    writeJsonFile(this.filePath, next)
    this.data = next
    return next
  }
}
