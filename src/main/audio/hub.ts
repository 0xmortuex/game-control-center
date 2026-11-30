/**
 * The Audio hub in the main process: the one place where the microphone service and the
 * soundboard service meet. It does three things and nothing else:
 *
 *  1. "Duck the microphone while a sound plays": connects the soundboard's "a sound is playing"
 *     bus to the microphone engine's level, through the engine's normal `set` command (see
 *     shared/audio-duck.ts for the rules);
 *  2. a microphone preset per game, applied when the game starts and put back when it exits;
 *  3. "Test my mic".
 *
 * Both services stay as they were and keep their own files (mic.json, sounds.json). Everything
 * system-facing is behind the two services, so the tests drive this with the fake engine.
 */
import { MicDucker, type DuckOptions, type DuckTarget, type DuckTimers } from '../../shared/audio-duck'
import type { MicTestResult } from '../../shared/audio-test'
import type { MicPresetName, MicSettings } from '../../shared/mic'
import type { MicService } from '../mic/service'
import type { SoundsService } from '../sounds/service'
import { GamePresets } from './game-presets'
import { t } from '../i18n'
import type { ChangeRecorder } from '../restore/types' // restore
import type { MixerService } from '../mixer/service' // mixer

export interface AudioHubDeps {
  mic: MicService
  sounds: SoundsService
  /** Something went wrong in the background; shown to the owner. */
  reportError: (message: string) => void
  log?: (line: string) => void
  timers?: DuckTimers
  /** The change journal (restore points). */
  recorder?: ChangeRecorder // restore
  /** mixer: the per-app volume rules of a game (applied with the microphone preset, put back with it). */
  mixer?: MixerService // mixer
}

export class AudioHub {
  readonly ducker: MicDucker
  readonly gamePresets: GamePresets
  private lastLive = false
  private off: (() => void) | null = null

  constructor(private readonly d: AudioHubDeps) {
    const { mic, sounds } = d
    const options = (): DuckOptions => {
      const s = sounds.snapshot().file.settings
      return { amountDb: s.duckAmountDb, attackMs: s.duckAttackMs, releaseMs: s.duckReleaseMs }
    }
    const target: DuckTarget = {
      base: () => mic.store.get().settings,
      live: () => {
        const st = mic.manager.status()
        return st.phase === 'ready' && st.running
      },
      reachable: () => mic.manager.status().phase === 'ready',
      send: async (patch) => {
        await mic.manager.set(patch)
      },
      restore: async (patch, presetName) => {
        await mic.manager.set(patch)
        // The engine calls the sound "Custom" after any number is set; the name goes back with the number.
        if (presetName !== null) await mic.manager.preset(presetName)
      }
    }
    this.ducker = new MicDucker(target, options, (err) => d.reportError(t('audio.hub.duckError', { error: (err as Error).message })), d.timers)
    mic.attachDucker(this.ducker)
    this.gamePresets = new GamePresets({
      settings: () => mic.store.get().settings,
      gamePresets: () => mic.store.get().app.gamePresets,
      gameRestore: () => mic.store.get().app.gameRestore,
      setPreset: (name: MicPresetName) => mic.setPreset(name),
      restoreSettings: (saved: MicSettings) => mic.restoreSettings(saved),
      keepRestore: (saved) => void mic.saveApp({ gameRestore: saved })
    }, d.recorder) // restore: recorder
  }

  // restore: begin (restore points: the preset in effect now, and putting the earlier settings back)
  microphoneRestorePoint(): { now: string | null; inEffect: boolean } {
    return { now: `preset ${this.d.mic.store.get().settings.preset}`, inEffect: this.gamePresets.inEffect }
  }

  async undoGamePreset(): Promise<void> {
    await this.gamePresets.endAll()
  }
  // restore: end

  /** Connect the sound bus and the engine's state. Call once, after both services exist. */
  start(): void {
    const offBus = this.d.sounds.ducking.subscribe({
      setDucked: (e) => {
        if (e.active) this.ducker.duck()
        else this.ducker.release()
      }
    })
    const onStatus = (): void => {
      const st = this.d.mic.manager.status()
      const live = st.phase === 'ready' && st.running
      if (live === this.lastLive) return
      this.lastLive = live
      if (live) this.ducker.resync()
      else if (st.phase === 'ready') void this.ducker.restoreNow()
      else this.ducker.reset()
    }
    this.d.mic.manager.on('status', onStatus)
    this.off = () => {
      offBus()
      this.d.mic.manager.off('status', onStatus)
    }
    // A sound already playing and the engine already running when the hub starts: nothing to do; the next event decides.
  }

  /** acgate: true when a microphone preset is chosen for this game. */
  hasPreset(gameId: string): boolean {
    return this.gamePresets.hasPreset(gameId)
  }

  /** The microphone preset (and the app volumes, mixer) of the game that started, if chosen. */
  async gameStarted(gameId: string, gameName: string = gameId): Promise<void> {
    // mixer: begin (each part runs even when the other raises; both errors are said)
    const errors: string[] = []
    try {
      await this.gamePresets.gameStarted(gameId)
    } catch (err) {
      errors.push((err as Error).message)
    }
    try {
      await this.d.mixer?.gameStarted(gameId, gameName)
    } catch (err) {
      errors.push((err as Error).message)
    }
    if (errors.length > 0) throw new Error(errors.join(' | '))
    // mixer: end
  }

  async gameExited(gameId: string): Promise<string[]> {
    const problems = await this.gamePresets.gameExited(gameId)
    // mixer: begin
    try {
      problems.push(...((await this.d.mixer?.gameExited(gameId)) ?? []).map((p) => t('audio.hub.appVolumesProblem', { problem: p })))
    } catch (err) {
      problems.push(t('audio.hub.appVolumesProblem', { problem: (err as Error).message }))
    }
    // mixer: end
    return problems
  }

  /** At app start: put back what a game's preset replaced when the last run ended during a game. */
  async recoverOnStartup(): Promise<string | null> {
    // mixer: begin
    const notes: string[] = []
    const errors: string[] = []
    try {
      const n = await this.gamePresets.recoverOnStartup()
      if (n) notes.push(n)
    } catch (err) {
      errors.push((err as Error).message)
    }
    try {
      const n = await this.d.mixer?.recoverOnStartup()
      if (n) notes.push(n)
    } catch (err) {
      errors.push((err as Error).message)
    }
    if (errors.length > 0) throw new Error(errors.join(' | '))
    return notes.length > 0 ? notes.join(' ') : null
    // mixer: end
  }

  testMic(durationMs?: number): Promise<MicTestResult> {
    return this.d.mic.testMic(durationMs)
  }

  /** The app is closing: give the microphone its real level back before the engine is asked to quit. */
  async shutdown(): Promise<void> {
    this.off?.()
    this.off = null
    await this.ducker.restoreNow()
    await this.gamePresets.endAll()
    // mixer: begin
    const problems = (await this.d.mixer?.shutdown()) ?? []
    if (problems.length > 0) throw new Error(t('audio.hub.shutdownProblems', { problems: problems.join('; ') }))
    // mixer: end
  }
}
