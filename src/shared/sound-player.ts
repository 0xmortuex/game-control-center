/**
 * The playback controller: overlap policy, stop, loop, and one source per output device.
 * It never touches audio itself. A backend (Web Audio inside the hidden player window, or a
 * fake in tests) opens the real sources.
 */
import { planOutputs, type OutputDevice } from './sound-devices'
import { playbackWindow } from './sound-trim'
import type { SoundsSettings } from './sounds'
import { i18nFor, type Language } from './i18n'

export interface StartVoiceParams {
  soundId: string
  /** Identifies the decoded file (path + size + modified time); the backend looks the samples up by it. */
  signature: string
  /** '' = the system default device. */
  sinkId: string
  gain: number
  offsetSec: number
  /** null = to the end of the file. */
  lengthSec: number | null
  loop: boolean
  /** Called once when this source has finished or been stopped. */
  onEnded: () => void
}

export interface VoiceHandle {
  stop(): void
}

export interface AudioBackend {
  listOutputs(): Promise<OutputDevice[]>
  startVoice(p: StartVoiceParams): Promise<VoiceHandle>
}

export interface PlayRequest {
  soundId: string
  signature: string
  volume: number
  loop: boolean
  trimStartMs: number | null
  trimEndMs: number | null
  durationMs: number
  settings: SoundsSettings
  /** The app's language: the player window has no setting of its own, so each request says it. */
  lang: Language
}

export interface PlayResult {
  voiceId: number
  warnings: string[]
}

export interface PlaybackState {
  /** Distinct sound ids that are playing now. */
  playing: string[]
}

export class PlaybackError extends Error {
  override name = 'PlaybackError'
}

interface Voice {
  id: number
  soundId: string
  handles: VoiceHandle[]
  alive: number
}

export class PlaybackController {
  private voices: Voice[] = []
  private nextId = 1

  constructor(
    private readonly backend: AudioBackend,
    private readonly onChange: (state: PlaybackState) => void
  ) {}

  playing(): string[] {
    return [...new Set(this.voices.map((v) => v.soundId))]
  }

  async play(req: PlayRequest): Promise<PlayResult> {
    const { t } = i18nFor(req.lang)
    const win = playbackWindow(req.trimStartMs, req.trimEndMs, req.durationMs, t)
    const devices = await this.backend.listOutputs()
    const plan = planOutputs(req.settings, devices, req.volume, t)
    if (plan.targets.length === 0) throw new PlaybackError(plan.problems.join(' '))

    const warnings = [...plan.problems]
    const voice: Voice = { id: this.nextId++, soundId: req.soundId, handles: [], alive: 0 }
    for (const target of plan.targets) {
      voice.alive++
      let ended = false
      try {
        const handle = await this.backend.startVoice({
          soundId: req.soundId,
          signature: req.signature,
          sinkId: target.sinkId,
          gain: target.gain,
          offsetSec: win.offsetSec,
          lengthSec: win.lengthSec,
          loop: req.loop,
          onEnded: () => {
            if (ended) return
            ended = true
            this.sourceEnded(voice)
          }
        })
        voice.handles.push(handle)
      } catch (err) {
        ended = true
        voice.alive--
        warnings.push(t('sounds.player.couldNotPlay', { device: target.label, error: err instanceof Error ? err.message : String(err) }))
      }
    }
    if (voice.handles.length === 0) throw new PlaybackError(warnings.join(' '))

    // Only now that the new sound really started do the old ones stop (a failed start leaves them alone).
    const previous = req.settings.overlap === 'stop-previous' ? [...this.voices] : []
    if (voice.alive > 0) this.voices.push(voice)
    for (const p of previous) this.stopVoice(p)
    this.emit()
    return { voiceId: voice.id, warnings }
  }

  stop(soundId: string): void {
    for (const v of this.voices.filter((x) => x.soundId === soundId)) this.stopVoice(v)
  }

  stopAll(): void {
    for (const v of [...this.voices]) this.stopVoice(v)
  }

  private stopVoice(v: Voice): void {
    for (const h of v.handles) h.stop()
  }

  private sourceEnded(v: Voice): void {
    v.alive--
    if (v.alive > 0) return
    const i = this.voices.indexOf(v)
    if (i >= 0) {
      this.voices.splice(i, 1)
      this.emit()
    }
  }

  private emit(): void {
    this.onChange({ playing: this.playing() })
  }
}
