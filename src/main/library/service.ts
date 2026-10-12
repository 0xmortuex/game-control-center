/**
 * The game library as the main process sees it: the validated presets, the
 * last detection run, program-name confirmation, and turning ticked choices
 * into an ordinary game profile. Everything that changes data goes through
 * the DataStore's pure operations, so nothing here gets new powers.
 */
import { buildProfileFromSelection, isAllowedSettingsUri, MAX_PING_TARGETS, PresetSelectionError, type PresetSelection } from '../../shared/library'
import type { GamePreset } from '../../shared/preset-schema'
import type { AppData } from '../../shared/schemas'
import type { AddPingTargetsResult, DetectionResult, ExeCandidate, LibrarySnapshot, ProcessInfo } from '../../shared/types'
import { applySettingsPatch, upsertGame } from '../store'
import { detectInstalledGames, listExeCandidates, type DetectContext } from './detect'
import { loadPresets } from './presets'

export interface LibraryDeps {
  presetsDir: string
  log: (line: string) => void
  detectContext: () => Promise<DetectContext>
  listProcesses: () => Promise<ProcessInfo[]>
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
    const running = inFolder || (await this.d.listProcesses()).some((p) => p.name.toLowerCase() === key)
    if (!inFolder && !running) {
      throw new Error(`${exe} was not found in the install folder of ${preset.name} and is not running. Start the game, then pick it from the running programs.`)
    }
    return this.d.update((data) => ({ ...data, library: { ...data.library, confirmedExes: { ...data.library.confirmedExes, [presetId]: exe } } }))
  }

  clearExe(presetId: string): AppData {
    this.preset(presetId)
    return this.d.update((data) => {
      const rest = Object.fromEntries(Object.entries(data.library.confirmedExes).filter(([id]) => id !== presetId))
      return { ...data, library: { ...data.library, confirmedExes: rest } }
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
