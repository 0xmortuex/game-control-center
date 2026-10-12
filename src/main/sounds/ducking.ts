/**
 * The "Lower my voice while a sound plays" hook.
 *
 * This is ONLY an internal event bus. There is no microphone engine here and nothing in this
 * file changes any audio. A later integration (the microphone engine) connects by calling
 * `subscribe()` with an adapter:
 *
 *   const off = sounds.ducking.subscribe({
 *     setDucked(e) {
 *       // e.active === true  : a sound started playing and the setting is on -> lower the voice
 *       // e.active === false : the last sound ended, was stopped, or the setting was turned off
 *       micEngine.setVoiceGain(e.active ? 0.4 : 1.0)
 *     }
 *   })
 *
 * Rules the bus keeps:
 *  - setDucked is called only when `active` changes (no repeats for every sound that starts);
 *  - turning the setting off while a sound plays emits active=false once;
 *  - an adapter that throws is reported through `onAdapterError` and does not stop the others.
 */

export interface DuckingEvent {
  active: boolean
  /** Sound ids playing when the event was made. */
  playing: readonly string[]
  reason: 'sound-started' | 'sounds-ended' | 'setting-off' | 'setting-on'
  at: number
}

export interface VoiceDuckingAdapter {
  setDucked(event: DuckingEvent): void
}

export class DuckingBus {
  private adapters = new Set<VoiceDuckingAdapter>()
  private enabled = false
  private playing: string[] = []
  private active = false

  constructor(
    private readonly onAdapterError: (err: unknown) => void,
    private readonly now: () => number = Date.now
  ) {}

  /** Returns the function that disconnects the adapter. */
  subscribe(adapter: VoiceDuckingAdapter): () => void {
    this.adapters.add(adapter)
    return () => {
      this.adapters.delete(adapter)
    }
  }

  isActive(): boolean {
    return this.active
  }

  setEnabled(enabled: boolean): void {
    if (enabled === this.enabled) return
    this.enabled = enabled
    this.evaluate(enabled ? 'setting-on' : 'setting-off')
  }

  setPlaying(playing: readonly string[]): void {
    const wasEmpty = this.playing.length === 0
    this.playing = [...playing]
    this.evaluate(wasEmpty && playing.length > 0 ? 'sound-started' : 'sounds-ended')
  }

  private evaluate(reason: DuckingEvent['reason']): void {
    const next = this.enabled && this.playing.length > 0
    if (next === this.active) return
    this.active = next
    const event: DuckingEvent = { active: next, playing: [...this.playing], reason, at: this.now() }
    for (const a of [...this.adapters]) {
      try {
        a.setDucked(event)
      } catch (err) {
        this.onAdapterError(err)
      }
    }
  }
}
