/**
 * Per-game display refresh rate. Changes ONLY the refresh rate of the primary display: never the
 * resolution or the colour depth, and only to a rate the display itself lists for its current
 * resolution. The mode before the change is written to display.json first, so it can be put back
 * after a game exit, after the app quits, and at the next start if the app crashed.
 *
 * All access to Windows goes through `DisplayBackend`; tests and safe mode use the fake one.
 */
import {
  DISPLAY_FILE_VERSION,
  displayFileSchema,
  type DisplayFile,
  type DisplayModeInfo,
  type DisplayState
} from '../../shared/extras'
import { VersionedStore, type VersionedFileSpec } from '../versioned-store'
import type { ChangeRecorder } from '../restore/types' // restore

export interface DisplayBackend {
  /** The primary display's mode right now. */
  current(): DisplayModeInfo
  /** Refresh rates (Hz, ascending, unique) offered at the current resolution and colour depth. */
  supportedHz(): number[]
  /** Switch to this refresh rate for this session of Windows only (the saved display settings are not changed). */
  setRefreshHz(hz: number): void
  /** Drop a temporary change: back to the display settings Windows has saved. */
  resetToSaved(): void
}

export const DISPLAY_SPEC: VersionedFileSpec<DisplayFile> = {
  label: 'display.json',
  version: DISPLAY_FILE_VERSION,
  schema: displayFileSchema,
  migrations: {},
  createDefault: () => ({ version: DISPLAY_FILE_VERSION, perGame: {}, active: null })
}

export interface DisplayDeps {
  filePath: string
  safeMode: boolean
  backend: DisplayBackend
  log: (line: string) => void
  /** The change journal (restore points). */
  recorder?: ChangeRecorder // restore
}

export interface DisplayGameRef {
  id: string
  name: string
}

export class DisplayService {
  private readonly store: VersionedStore<DisplayFile>

  constructor(private readonly d: DisplayDeps) {
    this.store = VersionedStore.open(d.filePath, DISPLAY_SPEC)
  }

  get loadError(): string | null {
    return this.store.loadError
  }

  state(): DisplayState {
    const f = this.store.get()
    try {
      return {
        current: this.d.backend.current(),
        supportedHz: this.d.backend.supportedHz(),
        perGame: { ...f.perGame },
        active: f.active,
        problem: this.store.loadError,
        safeMode: this.d.safeMode
      }
    } catch (err) {
      return {
        current: { width: 0, height: 0, bitsPerPixel: 0, refreshHz: 0 },
        supportedHz: [],
        perGame: { ...f.perGame },
        active: f.active,
        problem: `The display's modes could not be read: ${(err as Error).message}`,
        safeMode: this.d.safeMode
      }
    }
  }

  /** Choose the refresh rate for a game (null = leave the display alone). Refuses a rate the display does not list. */
  setGameHz(gameId: string, hz: number | null): DisplayState {
    if (hz !== null) {
      const supported = this.d.backend.supportedHz()
      if (!supported.includes(hz)) {
        throw new Error(`${hz} Hz is not one of the refresh rates this display offers at its current resolution (${supported.join(', ')} Hz).`)
      }
    }
    this.store.update((f) => {
      const others = Object.fromEntries(Object.entries(f.perGame).filter(([id]) => id !== gameId))
      return { ...f, perGame: hz === null ? others : { ...others, [gameId]: hz } }
    })
    return this.state()
  }

  /** acgate: true when a refresh rate is chosen for this game (what the anti-cheat gate looks at). */
  hasChoice(game: DisplayGameRef): boolean {
    return this.store.get().perGame[game.id] !== undefined
  }

  // conductor: begin
  chosenHz(game: DisplayGameRef): number | null {
    return this.store.get().perGame[game.id] ?? null
  }

  holds(game: DisplayGameRef): boolean {
    return this.store.get().active?.gameId === game.id
  }
  // conductor: end

  /** The game started: switch to its refresh rate when one is chosen and it is not already in use. */
  gameStarted(game: DisplayGameRef): string | null {
    const hz = this.store.get().perGame[game.id]
    if (hz === undefined) return null
    return this.switchTo(game, hz, true)
  }

  // scenes: begin
  /**
   * A scene asks for this refresh rate now. Same path, same restore record and same crash recovery
   * as a game's rate; `journal` is false because the scene writes its own restore-point line.
   * Returns a sentence when the display was left alone, null when it is at the rate.
   */
  switchForScene(who: DisplayGameRef, hz: number): string | null {
    return this.switchTo(who, hz, false)
  }
  // scenes: end

  private switchTo(game: DisplayGameRef, hz: number, journal: boolean): string | null {
    const f = this.store.get()
    if (f.active !== null) {
      // Another game already holds a change; the display is left as it is and the earlier game restores it.
      return `${game.name}: the refresh rate was not changed because ${f.active.gameName} already switched it.`
    }
    const current = this.d.backend.current()
    if (current.refreshHz === hz) return null
    const supported = this.d.backend.supportedHz()
    if (!supported.includes(hz)) {
      throw new Error(`${hz} Hz is not offered by the display at ${current.width}x${current.height} any more (${supported.join(', ')} Hz), so ${game.name} keeps ${current.refreshHz} Hz.`)
    }
    // The previous mode is on disk before Windows is asked to change anything.
    this.store.update((s) => ({ ...s, active: { gameId: game.id, gameName: game.name, previous: current, appliedHz: hz } }))
    let jid = '' // restore
    try {
      // restore: begin
      jid =
        (journal ? this.d.recorder : undefined)?.begin({
          source: 'display',
          what: `Changed the refresh rate to ${hz} Hz for ${game.name}`,
          target: 'refresh rate of the main display',
          before: `${current.refreshHz} Hz`,
          after: `${hz} Hz`,
          reversible: 'yes',
          ref: { gameId: game.id }
        }) ?? ''
      // restore: end
      this.d.backend.setRefreshHz(hz)
      if (jid) this.d.recorder?.applied(jid) // restore
    } catch (err) {
      if (jid) this.d.recorder?.failed(jid, (err as Error).message) // restore
      this.store.update((s) => ({ ...s, active: null }))
      throw err
    }
    this.d.log(`display: ${game.name} runs at ${hz} Hz (was ${current.refreshHz} Hz)`)
    return null
  }

  /** The game exited: put the refresh rate back if this game changed it. Returns what could not be put back. */
  gameExited(game: DisplayGameRef): string[] {
    const a = this.store.get().active
    if (a === null || a.gameId !== game.id) return []
    return this.restoreActive()
  }

  // restore: begin
  /** The refresh rate in the journal's wording, and whether this app has a change on record. */
  restorePoint(): { now: string | null; active: boolean } {
    const active = this.store.get().active !== null
    try {
      return { now: `${this.d.backend.current().refreshHz} Hz`, active }
    } catch {
      return { now: null, active }
    }
  }

  /** Put the refresh rate back now (restore points). Raises with what could not be put back. */
  restoreNow(): void {
    const problems = this.store.get().active === null ? [] : this.restoreActive()
    if (problems.length > 0) throw new Error(problems.join(' '))
  }
  // restore: end

  /** The app is quitting: put it back whatever game changed it. */
  shutdown(): string[] {
    return this.store.get().active === null ? [] : this.restoreActive()
  }

  /** Startup: a change left behind by a crash is put back (and the temporary Windows change may already be gone). */
  recoverOnStartup(notes: string[], problems: string[]): void {
    const a = this.store.get().active
    if (a === null) return
    const failed = this.restoreActive()
    if (failed.length === 0) notes.push(`The display refresh rate was put back to ${a.previous.refreshHz} Hz at the next start.`)
    else problems.push(...failed)
  }

  private restoreActive(): string[] {
    const a = this.store.get().active
    if (a === null) return []
    try {
      this.d.backend.resetToSaved()
      let now = this.d.backend.current()
      if (now.refreshHz !== a.previous.refreshHz && now.width === a.previous.width && now.height === a.previous.height) {
        // Windows' saved mode is another one than the one before the game: set the earlier rate explicitly.
        this.d.backend.setRefreshHz(a.previous.refreshHz)
        now = this.d.backend.current()
      }
      if (now.refreshHz !== a.previous.refreshHz) {
        this.d.recorder?.reverted('display', 'refresh rate of the main display', { ok: false, error: `the refresh rate is ${now.refreshHz} Hz, not ${a.previous.refreshHz} Hz` }) // restore
        return [`display: the refresh rate is ${now.refreshHz} Hz, not the ${a.previous.refreshHz} Hz it was before ${a.gameName}. It will be tried again at the next start.`]
      }
    } catch (err) {
      this.d.recorder?.reverted('display', 'refresh rate of the main display', { ok: false, error: (err as Error).message }) // restore
      return [`display: could not put the refresh rate back to ${a.previous.refreshHz} Hz: ${(err as Error).message}. It will be tried again at the next start.`]
    }
    this.d.recorder?.reverted('display', 'refresh rate of the main display', { ok: true }) // restore
    this.store.update((s) => ({ ...s, active: null }))
    this.d.log(`display: refresh rate back to ${a.previous.refreshHz} Hz`)
    return []
  }
}

/** In-memory display for safe mode and tests. Starts at 1920x1080, 32 bit, 60 Hz. */
export class MemoryDisplayBackend implements DisplayBackend {
  mode: DisplayModeInfo
  /** What Windows would go back to on `resetToSaved`. */
  saved: DisplayModeInfo
  readonly calls: string[] = []
  failSet: Error | null = null
  failRead: Error | null = null
  /** When true, `resetToSaved` does nothing (a driver that keeps the temporary mode). */
  stickyReset = false

  constructor(
    private readonly rates: number[] = [60, 75, 120, 144, 165],
    start: Partial<DisplayModeInfo> = {}
  ) {
    this.mode = { width: 1920, height: 1080, bitsPerPixel: 32, refreshHz: 60, ...start }
    this.saved = { ...this.mode }
  }

  current(): DisplayModeInfo {
    if (this.failRead) throw this.failRead
    return { ...this.mode }
  }

  supportedHz(): number[] {
    if (this.failRead) throw this.failRead
    return [...this.rates]
  }

  setRefreshHz(hz: number): void {
    this.calls.push(`set ${hz}`)
    if (this.failSet) throw this.failSet
    if (!this.rates.includes(hz)) throw new Error(`fake display: ${hz} Hz is not a listed mode`)
    this.mode = { ...this.mode, refreshHz: hz }
  }

  resetToSaved(): void {
    this.calls.push('reset')
    if (!this.stickyReset) this.mode = { ...this.saved }
  }
}
