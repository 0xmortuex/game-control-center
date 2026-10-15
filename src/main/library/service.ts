/**
 * The game library as the main process sees it: the validated presets, the
 * last detection run, program-name confirmation, and turning ticked choices
 * into an ordinary game profile. Everything that changes data goes through
 * the DataStore's pure operations, so nothing here gets new powers.
 */
import path from 'node:path'
import {
  BASIC_PROFILE_PRESET_ID,
  buildProfileFromSelection,
  defaultSelection,
  isAllowedSettingsUri,
  MAX_PING_TARGETS,
  PresetSelectionError,
  type PresetSelection
} from '../../shared/library'
import type { GamePreset } from '../../shared/preset-schema'
import type { AppData, GameProfile } from '../../shared/schemas'
import type { AddPingTargetsResult, DetectionResult, ExeCandidate, LibrarySnapshot, ProcessInfo, UnmatchedSteamApp } from '../../shared/types'
import { buildWeakNameIndex, isPathInside, weakReason, type WeakNameIndex, type WeakReason } from '../../shared/weak-names'
import { applySettingsPatch, upsertGame } from '../store'
import { detectInstalledGames, listExeCandidates, type DetectContext } from './detect'
import { loadPresets } from './presets'

export interface LibraryDeps {
  presetsDir: string
  log: (line: string) => void
  detectContext: () => Promise<DetectContext>
  listProcesses: () => Promise<ProcessInfo[]>
  /** Executable path per PID (null when Windows will not say). */
  processPaths: (pids: readonly number[]) => Promise<Map<number, string | null>>
  data: () => AppData
  update: (change: (d: AppData) => AppData) => AppData
}

function slug(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'target'
  )
}

export class LibraryService {
  private snap: LibrarySnapshot | null = null
  private detection: DetectionResult | null = null
  private detectCtx: DetectContext | null = null
  private weakIndex: WeakNameIndex | null = null

  constructor(private readonly d: LibraryDeps) {}

  /** Load and validate the presets (once). Invalid files are skipped and logged. */
  snapshot(): LibrarySnapshot {
    if (!this.snap) {
      this.snap = loadPresets(this.d.presetsDir, this.d.log)
      const s = this.snap
      this.d.log(`game presets: ${s.presets.length} loaded, ${s.skipped.length} skipped${s.indexNote ? `; ${s.indexNote}` : ''}`)
    }
    return this.snap
  }

  /** Which presets list each program name; built once from the validated presets. */
  private weakNames(): WeakNameIndex {
    if (!this.weakIndex) this.weakIndex = buildWeakNameIndex(this.snapshot().presets)
    return this.weakIndex
  }

  /**
   * Why a profile's program name is weak, or null. Only profiles made from a game's own preset
   * count: a profile for a "general" preset or one made by hand watches exactly what its owner picked.
   */
  weakReasonFor(game: Pick<GameProfile, 'exe' | 'presetId'>): WeakReason | null {
    if (!game.presetId || game.presetId.startsWith('generic-')) return null
    if (!this.snapshot().presets.some((p) => p.id === game.presetId)) return null
    return weakReason(game.exe, this.weakNames())
  }

  /** The game's own folders: where it was found on this PC, and the folder of the program the owner confirmed. */
  async installDirsFor(presetId: string): Promise<string[]> {
    if (!this.detection) await this.detect()
    const dirs = (this.detection?.games ?? []).filter((g) => g.presetId === presetId).map((g) => g.installDir)
    const confirmed = this.d.data().library.confirmedDirs?.[presetId]
    if (confirmed) dirs.push(confirmed)
    return dirs
  }

  // forecast: begin
  /** The game's folders as already known: never starts a scan. */
  knownInstallDirsFor(presetId: string): string[] {
    const dirs = (this.detection?.games ?? []).filter((g) => g.presetId === presetId).map((g) => g.installDir)
    const confirmed = this.d.data().library.confirmedDirs?.[presetId]
    if (confirmed) dirs.push(confirmed)
    return dirs
  }

  /** Every folder known without scanning (the forecast reads this). */
  knownGameFolders(): string[] {
    return [...(this.detection?.games ?? []).map((g) => g.installDir), ...Object.values(this.d.data().library.confirmedDirs ?? {})]
  }
  // forecast: end

  /** Every game folder this PC has: where each game was found, and the folders the owner confirmed. Read only. */
  async allGameFolders(): Promise<string[]> {
    if (!this.detection) await this.detect()
    const dirs = (this.detection?.games ?? []).map((g) => g.installDir)
    dirs.push(...Object.values(this.d.data().library.confirmedDirs ?? {}))
    return dirs
  }

  /** True when at least one of the processes runs a file that lives inside the game's own folder. */
  async runsInsideOwnFolder(game: Pick<GameProfile, 'presetId'>, pids: readonly number[]): Promise<boolean> {
    if (!game.presetId) return false
    const dirs = await this.installDirsFor(game.presetId)
    if (dirs.length === 0 || pids.length === 0) return false
    const paths = await this.d.processPaths(pids)
    return [...paths.values()].some((p) => p !== null && dirs.some((d) => isPathInside(p, d)))
  }

  preset(id: string): GamePreset {
    const p = this.snapshot().presets.find((x) => x.id === id)
    if (!p) throw new Error(`There is no game preset "${id}".`)
    return p
  }

  async detect(): Promise<DetectionResult> {
    this.detectCtx = await this.d.detectContext()
    this.detection = detectInstalledGames(this.snapshot().presets, this.detectCtx)
    for (const p of this.detection.problems) this.d.log(`game detection: ${p}`)
    return this.detection
  }

  /** Program files in the folder where this preset's game was found. [] when it was not found. */
  candidates(presetId: string): ExeCandidate[] {
    const preset = this.preset(presetId)
    const found = this.detection?.games.find((g) => g.presetId === presetId)
    if (!found || !this.detectCtx) return []
    return listExeCandidates(found.installDir, preset, this.detectCtx.fs)
  }

  /**
   * Store the program name the owner picked. It must be a file seen in the
   * game's install folder or a program that is running right now; a name
   * typed from nowhere is refused.
   */
  async confirmExe(presetId: string, exe: string): Promise<AppData> {
    const preset = this.preset(presetId)
    const key = exe.toLowerCase()
    const inFolder = this.candidates(presetId).some((c) => c.name.toLowerCase() === key)
    const runningPids = inFolder ? [] : (await this.d.listProcesses()).filter((p) => p.name.toLowerCase() === key).map((p) => p.pid)
    if (!inFolder && runningPids.length === 0) {
      throw new Error(`${exe} was not found in the install folder of ${preset.name} and is not running. Start the game, then pick it from the running programs.`)
    }
    // Remember which folder the program lives in: a weak (shared or generic) name is only matched there.
    let dir: string | null = this.detection?.games.find((g) => g.presetId === presetId)?.installDir ?? null
    if (!inFolder) {
      const paths = await this.d.processPaths(runningPids)
      const first = [...paths.values()].find((p): p is string => p !== null)
      dir = first ? path.win32.dirname(first) : null
    }
    return this.d.update((data) => {
      const others = Object.fromEntries(Object.entries(data.library.confirmedDirs ?? {}).filter(([id]) => id !== presetId))
      const dirs: Record<string, string> = dir ? { ...others, [presetId]: dir } : others
      return { ...data, library: { ...data.library, confirmedExes: { ...data.library.confirmedExes, [presetId]: exe }, confirmedDirs: dirs } }
    })
  }

  clearExe(presetId: string): AppData {
    this.preset(presetId)
    return this.d.update((data) => {
      const rest = Object.fromEntries(Object.entries(data.library.confirmedExes).filter(([id]) => id !== presetId))
      const dirs = Object.fromEntries(Object.entries(data.library.confirmedDirs ?? {}).filter(([id]) => id !== presetId))
      return { ...data, library: { ...data.library, confirmedExes: rest, confirmedDirs: dirs } }
    })
  }

  /** The ordinary profile for the ticked choices. Throws PresetSelectionError (or the store's error) with a plain message. */
  async createProfile(sel: PresetSelection): Promise<AppData> {
    const preset = this.preset(sel.presetId)
    const data = this.d.data()
    const running = new Set((await this.d.listProcesses()).map((p) => p.name.toLowerCase()))
    const profile = buildProfileFromSelection(preset, sel, {
      games: data.games,
      bypassProfileIds: data.bypassProfiles.map((b) => b.id),
      confirmedExes: data.library.confirmedExes,
      runningExes: running
    })
    return this.d.update((d) => upsertGame(d, profile))
  }

  // ---- installed Steam apps that have no preset ------------------------------------------------

  private unmatchedApp(appId: number): UnmatchedSteamApp {
    const app = this.detection?.unmatchedSteamApps.find((a) => a.appId === appId)
    if (!app) throw new Error(`Steam app ${appId} is not in the "Installed, no preset yet" list. Scan this PC again first.`)
    return app
  }

  /** Program files in the app's install folder (the same scan, three levels deep, as for presets). */
  unmatchedCandidates(appId: number): ExeCandidate[] {
    const app = this.unmatchedApp(appId)
    if (!this.detectCtx) return []
    return listExeCandidates(app.installDir, { exes: [] }, this.detectCtx.fs)
  }

  /**
   * A normal game profile for an installed app without a preset: the general-options preset, every
   * option unticked, auto-apply off, the game's own name. The program must be a file seen in the app's folder.
   */
  async createBasicProfile(appId: number, exe: string, name: string): Promise<AppData> {
    const app = this.unmatchedApp(appId)
    const key = exe.toLowerCase()
    const seen = this.unmatchedCandidates(appId)
    if (!seen.some((c) => c.name.toLowerCase() === key)) {
      throw new Error(`${exe} was not found in the install folder of ${app.name}. Pick one of the programs listed there.`)
    }
    const preset = this.preset(BASIC_PROFILE_PRESET_ID)
    const data = this.d.data()
    const sel: PresetSelection = { ...defaultSelection(preset, exe, []), name: name.trim() === '' ? app.name.slice(0, 60) : name.trim() }
    const profile = buildProfileFromSelection(preset, sel, {
      games: data.games,
      bypassProfileIds: data.bypassProfiles.map((b) => b.id),
      confirmedExes: data.library.confirmedExes,
      runningExes: new Set(),
      folderExes: new Set([key])
    })
    return this.d.update((d) => upsertGame(d, profile))
  }

  /** Add the chosen hosts to the Network panel's targets, as many as fit under its limit of 8. */
  addPingTargets(presetId: string, hosts: readonly string[]): { data: AppData; result: AddPingTargetsResult } {
    const preset = this.preset(presetId)
    const result: AddPingTargetsResult = { added: [], skipped: [] }
    const data = this.d.update((d) => {
      let targets = [...d.settings.pingTargets]
      for (const host of hosts) {
        const t = preset.network.pingTargets.find((x) => x.host.toLowerCase() === host.toLowerCase())
        if (!t) {
          result.skipped.push({ host, reason: 'not one of this game\'s listed hosts' })
          continue
        }
        if (targets.some((x) => x.host.toLowerCase() === t.host.toLowerCase())) {
          result.skipped.push({ host: t.host, reason: 'already in the Network panel' })
          continue
        }
        if (targets.length >= MAX_PING_TARGETS) {
          result.skipped.push({ host: t.host, reason: `the Network panel holds at most ${MAX_PING_TARGETS} targets` })
          continue
        }
        const taken = new Set(targets.map((x) => x.id))
        const base = slug(`${preset.id}-${t.label}`).slice(0, 60)
        let id = base
        for (let n = 2; taken.has(id); n++) id = `${base}-${n}`
        targets = [...targets, { id, label: t.label.slice(0, 40), host: t.host }]
        result.added.push(t.host)
      }
      return result.added.length > 0 ? applySettingsPatch(d, { pingTargets: targets }) : d
    })
    return { data, result }
  }

  /** https URL that one of the loaded presets cites as a source. Anything else is refused. */
  assertKnownSource(url: string): void {
    const known = this.snapshot().presets.some((p) => p.sources.some((s) => s.url === url))
    if (!known) throw new Error('That link is not a source of any game preset, so it was not opened.')
  }

  assertSettingsUri(uri: string): void {
    if (!isAllowedSettingsUri(uri)) throw new Error(`"${uri}" is not a Windows Settings page the app may open (only ms-settings:<page>).`)
  }
}

export { PresetSelectionError }
