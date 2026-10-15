/**
 * A game is a process TREE, not one program name: the library entry is often a launcher or a
 * stub (Marvel.exe) that starts the program that really draws the game, owns its window and uses
 * the CPU (Marvel-Win64-Shipping.exe). Pure: the process list and the start times come in through
 * arguments, nothing is read from the PC here.
 *
 * Two rules keep this from ever touching an unrelated program:
 *  - a process only counts when walking up its parent PIDs (at most MAX_TREE_DEPTH steps) reaches
 *    a PID of the listed game. Names are never compared by similarity.
 *  - every step up must be a real parent: the parent has to be started no later than the child.
 *    Windows reuses PIDs, and a child's recorded parent PID can name a newer, unrelated process;
 *    start times of both are required, and a step whose start times cannot be read is refused.
 */

/** How many parent steps are followed from a process up to the game's own PID. */
export const MAX_TREE_DEPTH = 6
/** How long a tree verdict is reused before the process list is read again. */
export const TREE_CACHE_MS = 2000

export interface TreeProcess {
  pid: number
  ppid: number
  name: string
}

/** Process start time (any monotone unit, e.g. FILETIME ticks); null when it cannot be read. */
export type CreatedAt = (pid: number) => number | null

/** A process that belongs to a listed game's tree and is the one that actually plays. */
export interface GameChild {
  pid: number
  name: string
  /** PID and name of the listed game process this one descends from. */
  parentPid: number
  parentName: string
  /** Why it counts: it presents frames, owns a visible window, or both. */
  via: ('frames' | 'window')[]
}

/**
 * The PID in `roots` that is an ancestor of `pid` (a process is not its own ancestor), or null.
 * Cycles, a missing parent and a parent that started after its child all end the walk with null.
 */
export function ancestorRoot(
  pid: number,
  roots: ReadonlySet<number>,
  parents: ReadonlyMap<number, number>,
  createdAt: CreatedAt,
  maxDepth: number = MAX_TREE_DEPTH
): { root: number; depth: number } | null {
  const seen = new Set<number>([pid])
  let child = pid
  for (let depth = 1; depth <= maxDepth; depth++) {
    const parent = parents.get(child)
    if (parent === undefined || parent <= 4 || seen.has(parent)) return null
    const parentStart = createdAt(parent)
    const childStart = createdAt(child)
    if (parentStart === null || childStart === null || parentStart > childStart) return null
    if (roots.has(parent)) return { root: parent, depth }
    seen.add(parent)
    child = parent
  }
  return null
}

export interface FindChildrenInput {
  procs: readonly TreeProcess[]
  /** PIDs of the listed game's own program (the stub). */
  rootPids: readonly number[]
  /** PIDs whose frames the capture is counting. */
  presenting: ReadonlySet<number>
  /** PIDs that own a visible top-level window of at least 200x120 (see pidsWithVisibleWindow). */
  windowPids: ReadonlySet<number>
  createdAt: CreatedAt
  /** Lower-case program names that are never a game process (Windows and app components). */
  protectedNames: ReadonlySet<string>
}

/**
 * The descendants of the game's PIDs that are the real game: they present frames or own a visible
 * window. A descendant whose program name is protected, or that has the game's own name, is left
 * out (the game's own PIDs are handled as they always were).
 */
export function findGameChildren(i: FindChildrenInput): GameChild[] {
  if (i.rootPids.length === 0) return []
  const roots = new Set(i.rootPids)
  const parents = new Map(i.procs.map((p) => [p.pid, p.ppid] as const))
  const byPid = new Map(i.procs.map((p) => [p.pid, p] as const))
  const out: GameChild[] = []
  for (const p of i.procs) {
    if (roots.has(p.pid)) continue
    if (i.protectedNames.has(p.name.toLowerCase())) continue
    const frames = i.presenting.has(p.pid)
    const window = i.windowPids.has(p.pid)
    if (!frames && !window) continue
    const up = ancestorRoot(p.pid, roots, parents, i.createdAt)
    if (!up) continue
    const via: GameChild['via'] = []
    if (frames) via.push('frames')
    if (window) via.push('window')
    out.push({ pid: p.pid, name: p.name, parentPid: up.root, parentName: byPid.get(up.root)?.name ?? '', via })
  }
  return out.sort((a, b) => a.pid - b.pid)
}

/**
 * Decides, row by row, whether a presenting PID belongs to the watched game's tree. The process
 * list is read at most once per TREE_CACHE_MS, and only when a PID that is not the game itself
 * presents; a verdict is reused for the same time, so the many rows of one process cost a map
 * lookup.
 */
export class TreeMatcher {
  private snapshotAt = -Infinity
  private parents = new Map<number, number>()
  private roots = new Set<number>()
  private readonly verdicts = new Map<number, { at: number; root: number | null }>()

  constructor(
    private readonly d: {
      read: () => readonly TreeProcess[]
      createdAt: CreatedAt
      now: () => number
      /** Whether a process name is the watched game's own program. */
      isGameName: (name: string) => boolean
      /** PIDs that are the game regardless of their name (the PID the capture was started for). */
      knownPids: readonly number[]
    }
  ) {}

  /** The game PID `pid` descends from, or null (also null for the game's own PIDs). */
  match(pid: number): number | null {
    const now = this.d.now()
    const known = this.verdicts.get(pid)
    if (known && now - known.at < TREE_CACHE_MS) return known.root
    if (now - this.snapshotAt >= TREE_CACHE_MS) {
      const procs = this.d.read()
      this.snapshotAt = now
      this.parents = new Map(procs.map((p) => [p.pid, p.ppid] as const))
      this.roots = new Set([...this.d.knownPids, ...procs.filter((p) => this.d.isGameName(p.name)).map((p) => p.pid)])
    }
    const found = this.roots.has(pid) ? null : ancestorRoot(pid, this.roots, this.parents, this.d.createdAt)
    this.verdicts.set(pid, { at: now, root: found?.root ?? null })
    return found?.root ?? null
  }
}
