/**
 * The anti-cheat gate as the main process runs it: the bundled table, the profile of each game,
 * the choices made for this session, and the decision at a game start.
 *
 * It decides; it does not switch anything itself. The controller asks `decide` when a game with a
 * strong program-name match starts, skips what the decision says (through the same paths the
 * features already have), and tells this service when the game exits so its session skips go away.
 * The game itself is never stopped or delayed.
 */
// acgate: begin
import fs from 'node:fs'
import path from 'node:path'
import {
  antiCheatLine,
  buildAcProfile,
  gateNotice,
  parseAcTable,
  planGate,
  presetForGame,
  resolveGateMode,
  scanDrivers,
  type AcProfile,
  type AcTable,
  type DriverFacts,
  type DriverScanResult,
  type GateDecision,
  type GateFeature
} from '../../shared/acgate'
import type { GamePreset } from '../../shared/preset-schema'
import type { GameProfile } from '../../shared/schemas'
import { t } from '../i18n'

export const AC_TABLE_FILE = 'anti-cheat-table.json'

/** Read and validate the bundled table. A missing or invalid file raises: there is no empty fallback. */
export function loadAcTable(resourcesDir: string): AcTable {
  const file = path.join(resourcesDir, AC_TABLE_FILE)
  let raw: unknown
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (err) {
    throw new Error(t('games.acTable.unreadable', { file, error: (err as Error).message }), { cause: err })
  }
  return parseAcTable(raw, t)
}

export interface AcGateStart {
  profile: AcProfile
  decision: GateDecision
  /** The notice to show and the line for the session record; null when there is nothing to say. */
  notice: { title: string; body: string; record: string } | null
}

export interface AcGateDeps {
  table: AcTable
  /** The validated presets (the library snapshot). */
  presets: () => readonly GamePreset[]
  /** Reads this PC's drivers and settings (read-only). The real one is in driver-scan.ts; tests pass fakes. */
  readFacts: () => Promise<DriverFacts>
  now?: () => Date
}

export class AcGateService {
  private readonly skips = new Map<string, Set<GateFeature>>()

  constructor(private readonly d: AcGateDeps) {}

  get table(): AcTable {
    return this.d.table
  }

  profileForGame(game: Pick<GameProfile, 'presetId' | 'exe'>): AcProfile {
    return buildAcProfile(presetForGame(this.d.presets(), game), this.d.table, t)
  }

  decide(game: GameProfile, actions: readonly GateFeature[]): AcGateStart {
    const profile = this.profileForGame(game)
    const decision = planGate(profile, resolveGateMode(game), actions)
    return { profile, decision, notice: gateNotice(profile, decision, game.name, t) }
  }

  /** The risky-driver scan: the one path the Doctor, the Games page and the game start all use. */
  async scan(): Promise<DriverScanResult> {
    return scanDrivers(this.d.table, await this.d.readFacts(), (this.d.now ?? (() => new Date()))(), t)
  }

  addSkips(gameId: string, features: readonly GateFeature[]): void {
    if (features.length === 0) return
    this.skips.set(gameId, new Set([...(this.skips.get(gameId) ?? []), ...features]))
  }

  skipped(gameId: string): ReadonlySet<GateFeature> {
    return this.skips.get(gameId) ?? new Set<GateFeature>()
  }

  gameExited(gameId: string): void {
    this.skips.delete(gameId)
  }
  /** "Easy Anti-Cheat, kernel-level" for log lines. */
  describe(game: Pick<GameProfile, 'presetId' | 'exe'>): string {
    return antiCheatLine(this.profileForGame(game), t)
  }
}
// acgate: end
