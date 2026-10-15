/**
 * Which running game the FPS capture, the overlay's numbers and the frame graph belong to when
 * more than one game from the library is running (a launcher in the tray next to the game on
 * screen is the common case). Pure: the facts come in through a probe, time is passed in.
 *
 * Order of preference:
 *  1. the game that owns the window in front (its own PIDs, or a child process of one of them),
 *  2. the game that was most recently in front (this chooser remembers it),
 *  3. a game that owns a visible top-level window (a tray program has none),
 *  4. the first one listed.
 * A change of the preferred game is only followed after it has been preferred for HOLD_MS, so a
 * click on another window and back does not stop and restart the capture.
 */
import { normalizeProgramName } from './presentmon'
import type { CreatedAt, TreeProcess } from '../processes/game-tree'

export interface TargetGame {
  exe: string
  pids: number[]
}

export interface TargetProbe {
  /** PID that owns the window in front; null when there is none or it cannot be read. */
  foregroundPid?: () => number | null
  /** PID -> parent PID of every process (for "the foreground window belongs to a child of the game"). */
  parentMap?: () => ReadonlyMap<number, number> | undefined
  /** PIDs that own a visible top-level window. */
  visibleWindowPids?: () => ReadonlySet<number> | undefined
  /** Every process with its parent PID and name (for following a launcher's child programs). */
  processes?: () => readonly TreeProcess[] | undefined
  /** When a process started (to refuse a parent PID that was reused); null when it cannot be read. */
  createdAt?: CreatedAt
}

export type TargetWhy = 'foreground' | 'recent-foreground' | 'visible-window' | 'first-listed'

export interface TargetChoice<G extends TargetGame = TargetGame> {
  game: G
  why: TargetWhy
}

/** What the choice was based on, in words for the capture log. */
export function describeWhy(why: TargetWhy): string {
  switch (why) {
    case 'foreground':
      return 'it owns the window in front'
    case 'recent-foreground':
      return 'it was the last game window in front'
    case 'visible-window':
      return 'it has a visible window (the other running games have none)'
    case 'first-listed':
      return 'it is the first running game in your list'
  }
}

/** A newly preferred game must stay preferred this long before the capture moves to it. */
export const RETARGET_HOLD_MS = 4000
/** How far up the parent chain of the foreground process a game's PID is looked for. */
const MAX_PARENT_STEPS = 8

const keyOf = (g: TargetGame): string => g.exe.toLowerCase()

export class FpsTargetChooser {
  private lastForeground: string | null = null
  private current: string | null = null
  private pending: { key: string; since: number } | null = null

  /** The game to capture now, or null when none is running. */
  choose<G extends TargetGame>(games: readonly G[], probe: TargetProbe, now: number): TargetChoice<G> | null {
    const running = games.filter((g) => g.pids.length > 0)
    if (running.length === 0) {
      this.current = null
      this.pending = null
      return null
    }
    if (running.length === 1) {
      // Nothing to choose between: no window or process is looked at.
      this.current = keyOf(running[0] as G)
      this.pending = null
      return { game: running[0] as G, why: 'first-listed' }
    }
    const wanted = this.preferred(running, probe)
    const wantedKey = keyOf(wanted.game)
    const held = this.current === null ? undefined : running.find((g) => keyOf(g) === this.current)
    if (!held || running.length === 1) {
      this.current = wantedKey
      this.pending = null
      return wanted
    }
    if (wantedKey === this.current) {
      this.pending = null
      return { game: held, why: wanted.why }
    }
    if (this.pending === null || this.pending.key !== wantedKey) this.pending = { key: wantedKey, since: now }
    if (now - this.pending.since >= RETARGET_HOLD_MS) {
      this.current = wantedKey
      this.pending = null
      return wanted
    }
    return { game: held, why: this.current === this.lastForeground ? 'recent-foreground' : wanted.why }
  }

  /** Move to this program at once (used when frames from it were seen while another one was watched). */
  force(exe: string): void {
    this.current = exe.toLowerCase()
    this.lastForeground = this.current
    this.pending = null
  }

  reset(): void {
    this.lastForeground = null
    this.current = null
    this.pending = null
  }

  private preferred<G extends TargetGame>(running: readonly G[], probe: TargetProbe): TargetChoice<G> {
    const fg = probe.foregroundPid?.() ?? null
    if (fg !== null && fg > 0) {
      const owner = this.ownerOf(running, fg, probe)
      if (owner) {
        this.lastForeground = keyOf(owner)
        return { game: owner, why: 'foreground' }
      }
    }
    const recent = this.lastForeground === null ? undefined : running.find((g) => keyOf(g) === this.lastForeground)
    if (recent) return { game: recent, why: 'recent-foreground' }
    const visible = probe.visibleWindowPids?.()
    if (visible) {
      const shown = running.find((g) => g.pids.some((p) => visible.has(p)))
      if (shown) return { game: shown, why: 'visible-window' }
    }
    return { game: running[0] as G, why: 'first-listed' }
  }

  private ownerOf<G extends TargetGame>(running: readonly G[], fg: number, probe: TargetProbe): G | undefined {
    return gameOwningPid(running, fg, () => probe.parentMap?.())
  }
}

/** The game whose PID is `pid` or an ancestor of it (at most 8 steps up); the parent map is only read when needed. */
export function gameOwningPid<G extends TargetGame>(running: readonly G[], pid: number, parentMap: () => ReadonlyMap<number, number> | undefined): G | undefined {
  const direct = running.find((g) => g.pids.includes(pid))
  if (direct) return direct
  const parents = parentMap()
  if (!parents) return undefined
  const seen = new Set<number>([pid])
  let up = parents.get(pid)
  for (let step = 0; up !== undefined && up > 0 && step < MAX_PARENT_STEPS && !seen.has(up); step++) {
    const found = running.find((g) => g.pids.includes(up as number))
    if (found) return found
    seen.add(up)
    up = parents.get(up)
  }
  return undefined
}

/** The running game whose program name is one of the programs PresentMon saw frames from. */
export function runningGameAmong<G extends TargetGame>(games: readonly G[], programs: readonly string[], except: string): G | undefined {
  const names = new Set(programs.map(normalizeProgramName))
  const skip = normalizeProgramName(except)
  return games.find((g) => g.pids.length > 0 && normalizeProgramName(g.exe) !== skip && names.has(normalizeProgramName(g.exe)))
}
