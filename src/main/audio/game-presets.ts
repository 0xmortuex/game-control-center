/**
 * A microphone preset per game: chosen on the Audio page, applied when that game starts and put
 * back when it exits.
 *
 * "Put back" means the WHOLE earlier microphone settings, not just the preset name: if you had a
 * hand-made mix (Custom), you get exactly that mix back. The earlier settings are also written to
 * mic.json (`app.gameRestore`) so a crash in the middle of a game is repaired at the next start.
 *
 * With two games running, the last one started decides the preset, and the earlier settings come
 * back only when the last game has exited.
 */
import type { MicPresetName, MicSettings } from '../../shared/mic'
import type { ChangeRecorder } from '../restore/types' // restore

export interface GamePresetsMic {
  settings(): MicSettings
  /** The saved choices: game id -> preset. */
  gamePresets(): Readonly<Record<string, MicPresetName>>
  /** The settings kept from before a game's preset, or null. */
  gameRestore(): MicSettings | null
  setPreset(name: MicPresetName): Promise<void>
  restoreSettings(saved: MicSettings): Promise<void>
  /** Write (or clear, with null) the settings kept from before a game's preset. */
  keepRestore(saved: MicSettings | null): void
}

export class GamePresets {
  private baseline: MicSettings | null = null
  /** Game ids whose preset is in effect, oldest first. */
  private active: string[] = []

  /** The journal line of the change in effect (restore points). */
  private journalId = '' // restore

  constructor(
    private readonly mic: GamePresetsMic,
    /** The change journal (restore points). */
    private readonly recorder?: ChangeRecorder // restore
  ) {}

  // restore: begin
  /** Is a game's preset in effect now (the earlier settings are kept)? */
  get inEffect(): boolean {
    return this.baseline !== null
  }
  // restore: end

  /** The game id whose preset is in effect now, or null. */
  get current(): string | null {
    return this.active.length > 0 ? (this.active[this.active.length - 1] as string) : null
  }

  /** acgate: true when a preset is chosen for this game (what the anti-cheat gate looks at). */
  hasPreset(gameId: string): boolean {
    return this.mic.gamePresets()[gameId] !== undefined
  }

  async gameStarted(gameId: string): Promise<void> {
    const preset = this.mic.gamePresets()[gameId]
    if (preset === undefined) return
    if (this.baseline === null) {
      this.baseline = this.mic.settings()
      this.mic.keepRestore(this.baseline)
    }
    this.active = [...this.active.filter((id) => id !== gameId), gameId]
    let created = false // restore
    try {
      // restore: begin (written before the engine is asked; one line for the whole time presets are in effect)
      if (this.recorder && this.journalId === '') {
        created = true
        this.journalId = this.recorder.begin({
          source: 'mic',
          what: `Microphone preset "${preset}" for a game`,
          target: 'microphone settings',
          before: `preset ${this.baseline?.preset ?? 'unknown'}`,
          after: `preset ${preset}`,
          reversible: 'yes'
        })
      }
      // restore: end
      await this.mic.setPreset(preset)
      if (created) this.recorder?.applied(this.journalId) // restore
    } catch (err) {
      if (created) {
        this.recorder?.failed(this.journalId, (err as Error).message) // restore
        this.journalId = '' // restore
      }
      // The preset did not apply; the earlier settings are untouched, so there is nothing to put back for this game.
      this.active = this.active.filter((id) => id !== gameId)
      await this.finishIfIdle()
      throw err
    }
  }

  /** Returns what could not be put back (empty when all is well). */
  async gameExited(gameId: string): Promise<string[]> {
    if (!this.active.includes(gameId)) return []
    this.active = this.active.filter((id) => id !== gameId)
    const problems: string[] = []
    try {
      const next = this.current
      if (next !== null) {
        const preset = this.mic.gamePresets()[next]
        if (preset !== undefined) await this.mic.setPreset(preset)
      } else {
        await this.finishIfIdle()
      }
    } catch (err) {
      problems.push(`microphone preset: ${(err as Error).message}`)
    }
    return problems
  }

  /** The app is closing while a game's preset is in effect: put the earlier settings back now. */
  async endAll(): Promise<void> {
    this.active = []
    await this.finishIfIdle()
  }

  /** At app start: a game's preset was still in effect when the app ended. Put the earlier settings back. */
  async recoverOnStartup(): Promise<string | null> {
    const saved = this.mic.gameRestore()
    if (saved === null) return null
    try {
      await this.mic.restoreSettings(saved)
      this.mic.keepRestore(null)
      this.recorder?.reverted('mic', 'microphone settings', { ok: true, note: 'Put back at the next start.' }) // restore
      return 'The microphone settings from before the last game were put back (the app ended while a game preset was on).'
    } catch (err) {
      this.recorder?.reverted('mic', 'microphone settings', { ok: false, error: (err as Error).message }) // restore
      throw new Error(`Could not put back the microphone settings from before the last game: ${(err as Error).message}`, { cause: err })
    }
  }

  private async finishIfIdle(): Promise<void> {
    if (this.active.length > 0 || this.baseline === null) return
    const saved = this.baseline
    this.baseline = null
    try {
      await this.mic.restoreSettings(saved)
      this.recorder?.reverted('mic', 'microphone settings', { ok: true }) // restore
    } catch (err) {
      this.recorder?.reverted('mic', 'microphone settings', { ok: false, error: (err as Error).message }) // restore
      throw err
    } finally {
      this.journalId = '' // restore
      // The copy is cleared even when the engine refused: the app's own file holds the settings now.
      this.mic.keepRestore(null)
    }
  }
}
