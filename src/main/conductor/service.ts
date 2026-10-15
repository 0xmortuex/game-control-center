/**
 * Game Conductor: what a person chose per game (steps switched off, the order of the movable steps)
 * and the record of the last run. It has no actions of its own; the controller's game-start and
 * game-exit code reads the choice and writes the record.
 */
// conductor: begin
import {
  CONDUCTOR_FILE_VERSION,
  EMPTY_CHOICE,
  MOVABLE_STEPS,
  SWITCHABLE_STEPS,
  conductorFileSchema,
  createDefaultConductorFile,
  movableOrder,
  type ConductorChoice,
  type ConductorFile,
  type GameConductor,
  type MovableStep,
  type RunRecord,
  type SwitchableStep
} from '../../shared/conductor'
import { VersionedStore, type VersionedFileSpec } from '../versioned-store'

export const CONDUCTOR_SPEC: VersionedFileSpec<ConductorFile> = {
  label: 'conductor.json',
  version: CONDUCTOR_FILE_VERSION,
  schema: conductorFileSchema,
  migrations: {},
  createDefault: createDefaultConductorFile
}

const blank = (): GameConductor => ({ off: [], order: [], last: null })

export class ConductorService {
  private readonly store: VersionedStore<ConductorFile>

  constructor(
    filePath: string,
    /** The ids of the games that exist; the records of deleted games are dropped at the next write. */
    private readonly knownIds: () => ReadonlySet<string> = () => new Set<string>()
  ) {
    this.store = VersionedStore.open(filePath, CONDUCTOR_SPEC)
  }

  /** Why changes are refused (the file could not be read), or null. */
  get loadError(): string | null {
    return this.store.loadError
  }

  choice(gameId: string): ConductorChoice {
    const g = this.store.get().games[gameId]
    return g ? { off: [...g.off], order: [...g.order] } : { ...EMPTY_CHOICE, off: [], order: [] }
  }

  last(gameId: string): RunRecord | null {
    return this.store.get().games[gameId]?.last ?? null
  }

  /** Change what a person controls for one game. A bad name raises; nothing is changed then. */
  setChoice(gameId: string, patch: { off?: readonly string[]; order?: readonly string[] }): ConductorChoice {
    const off = patch.off?.map((s) => {
      if (!(SWITCHABLE_STEPS as readonly string[]).includes(s)) throw new Error(`"${s}" is not a step that can be switched off`)
      return s as SwitchableStep
    })
    const order = patch.order?.map((s) => {
      if (!(MOVABLE_STEPS as readonly string[]).includes(s)) throw new Error(`"${s}" is not a step that can be moved`)
      return s as MovableStep
    })
    this.store.update((f) => {
      const cur = f.games[gameId] ?? blank()
      const next: GameConductor = {
        ...cur,
        off: off ? [...new Set(off)] : cur.off,
        order: order ? movableOrder(order) : cur.order
      }
      // The default order is stored as nothing, so "reset" and "put it back by hand" look the same.
      if (order && next.order.join() === MOVABLE_STEPS.join()) next.order = []
      return { ...f, games: this.pruned({ ...f.games, [gameId]: next }, gameId) }
    })
    return this.choice(gameId)
  }

  /** Forget the choice for a game (the last run stays). */
  resetChoice(gameId: string): ConductorChoice {
    this.store.update((f) => {
      const cur = f.games[gameId]
      if (!cur) return f
      return { ...f, games: { ...f.games, [gameId]: { ...cur, off: [], order: [] } } }
    })
    return this.choice(gameId)
  }

  saveRun(run: RunRecord): void {
    this.store.update((f) => {
      const cur = f.games[run.gameId] ?? blank()
      return { ...f, games: this.pruned({ ...f.games, [run.gameId]: { ...cur, last: run } }, run.gameId) }
    })
  }

  /** Drop the records of deleted games, keeping the one being written (when the game list is known). */
  private pruned(games: ConductorFile['games'], keepId: string): ConductorFile['games'] {
    const known = this.knownIds()
    if (known.size === 0) return games
    return Object.fromEntries(Object.entries(games).filter(([id]) => id === keepId || known.has(id)))
  }
}
// conductor: end
