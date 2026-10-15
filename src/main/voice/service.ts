/**
 * Voice commands service: owns voice.json, the push-to-listen key, the listening state and the
 * "heard" log. The recogniser, the key registration and the actions themselves come in through
 * `VoiceDeps`, so all of this is tested with a fake recogniser (no microphone, no Windows).
 *
 * Rules this class enforces:
 *   - off by default; turning it on first proves the Windows recogniser can be created
 *   - the microphone is open only while `listening` is true, and that is what the page shows
 *   - a phrase below the confidence threshold is refused ("didn't catch that")
 *   - an action runs only through `execute` (the app's existing, validated action paths)
 *   - failures are shown in the log, never swallowed
 */
import { checkAssignmentKey } from './key-check'
import {
  actionLabel,
  buildGrammar,
  createDefaultVoiceFile,
  decide,
  PUSH_LISTEN_SECONDS,
  VOICE_FILE_VERSION,
  VOICE_LOG_MAX,
  voiceFileSchema,
  type VoiceAction,
  type VoiceFile,
  type VoiceLogEntry,
  type VoicePatch,
  type VoiceSound,
  type VoiceState
} from '../../shared/voice'
import type { AppHotkey } from '../../shared/sound-hotkeys'
import { VersionedStore, type VersionedFileSpec } from '../versioned-store'
import type { ListenSession, VoiceRecogniser } from './recogniser'

export const VOICE_MIGRATIONS: Record<number, (raw: unknown) => unknown> = {}

export const VOICE_SPEC: VersionedFileSpec<VoiceFile> = {
  label: 'voice.json',
  version: VOICE_FILE_VERSION,
  schema: voiceFileSchema,
  migrations: VOICE_MIGRATIONS,
  createDefault: createDefaultVoiceFile
}

export interface VoiceRegistrar {
  register(accelerator: string, callback: () => void): boolean
  unregister(accelerator: string): void
}

export interface VoiceDeps {
  filePath: string
  safeMode: boolean
  /** A reason no hotkey is registered (safe mode), or null. */
  hotkeysOff: string | null
  recogniser: VoiceRecogniser
  /** true when the recogniser is the test one (GCC_VOICE_FAKE); the page says so. */
  simulated: boolean
  /** Feeds a phrase to the test recogniser; false when it is not listening. Only given when simulated. */
  simulate?: (text: string, confidence: number) => boolean
  registrar: VoiceRegistrar
  sounds: () => VoiceSound[]
  /** Keys the rest of the app owns, named for a sentence. */
  others: () => AppHotkey[]
  /** Carry out one action through the existing validated paths. Resolves to a plain-English result; rejects with the reason. */
  execute: (action: VoiceAction) => Promise<string>
  changed: (state: VoiceState) => void
  now?: () => Date
}

export class VoiceService {
  private readonly store: VersionedStore<VoiceFile>
  private session: ListenSession | null = null
  private registeredKey: string | null = null
  private keyProblem: string | null = null
  private unavailable: string | null = null
  private log: VoiceLogEntry[] = []
  private busy = false

  constructor(private readonly d: VoiceDeps) {
    this.store = VersionedStore.open(d.filePath, VOICE_SPEC)
  }

  // ---- state ----------------------------------------------------------------------------------

  state(): VoiceState {
    const file = this.store.get()
    return {
      file,
      unavailable: this.unavailable,
      listening: this.session !== null,
      keyProblem: this.keyProblem,
      commands: buildGrammar(file, this.d.sounds()),
      log: [...this.log],
      safeMode: this.d.safeMode,
      simulated: this.d.simulated,
      loadError: this.store.loadError
    }
  }

  private emit(): void {
    this.d.changed(this.state())
  }

  private add(entry: Omit<VoiceLogEntry, 'at'>): void {
    const at = (this.d.now ?? (() => new Date()))().toISOString()
    this.log = [{ at, ...entry }, ...this.log].slice(0, VOICE_LOG_MAX)
  }

  /** The keys this feature holds, for the other pages' conflict checks. */
  ownHotkeysNamed(): AppHotkey[] {
    const k = this.store.get().pushKey
    return k === null ? [] : [{ name: 'the voice command push-to-listen key', accelerator: k }]
  }

  // ---- start up / shut down -----------------------------------------------------------------------

  /** Call once at app start: re-arms what was saved as on. */
  async start(): Promise<void> {
    const file = this.store.get()
    if (!file.enabled) {
      this.applyKey()
      return
    }
    if (this.d.safeMode && !this.d.simulated) {
      this.unavailable = 'Safe mode: voice commands are not listening.'
      this.applyKey()
      this.emit()
      return
    }
    this.unavailable = await this.d.recogniser.check()
    this.applyKey()
    if (this.unavailable === null && file.mode === 'wake') this.listen(false)
    this.emit()
  }

  shutdown(): void {
    this.closeSession()
    this.unregisterKey()
  }

  // ---- settings -------------------------------------------------------------------------------

  async patch(p: VoicePatch): Promise<VoiceState> {
    const before = this.store.get()
    const next = { ...before, ...p }
    if (p.enabled === true && !before.enabled) {
      if (this.d.safeMode && !this.d.simulated) throw new Error('Voice commands are off in safe mode (the microphone is not opened).')
      const why = await this.d.recogniser.check()
      this.unavailable = why
      if (why !== null) {
        this.emit()
        throw new Error(why)
      }
    }
    this.store.update((f) => ({ ...f, ...p }))
    this.closeSession()
    if (!next.enabled) this.unavailable = null
    this.applyKey()
    if (next.enabled && next.mode === 'wake') this.listen(false)
    this.emit()
    return this.state()
  }

  /** Set or clear the push-to-listen key. Raises with the reason when the key is reserved or used. */
  setPushKey(accelerator: string | null): VoiceState {
    if (accelerator !== null) {
      const reason = checkAssignmentKey(accelerator, this.d.others())
      if (reason) throw new Error(reason)
    }
    this.store.update((f) => ({ ...f, pushKey: accelerator }))
    this.applyKey()
    this.emit()
    return this.state()
  }

  resetBroken(): VoiceState {
    this.closeSession()
    this.store.resetBroken()
    this.applyKey()
    this.emit()
    return this.state()
  }

  /** Re-register the key. Call after anything that clears every global shortcut. */
  applyKey(): void {
    this.unregisterKey()
    const f = this.store.get()
    this.keyProblem = null
    if (!f.enabled || f.mode !== 'push' || f.pushKey === null) return
    if (this.d.hotkeysOff !== null) {
      this.keyProblem = this.d.hotkeysOff
      return
    }
    const clash = checkAssignmentKey(f.pushKey, this.d.others())
    if (clash) {
      this.keyProblem = clash
      return
    }
    const key = f.pushKey
    if (this.d.registrar.register(key, () => this.pushPressed())) this.registeredKey = key
    else this.keyProblem = `${key} is already taken by another app; choose another key.`
  }

  private unregisterKey(): void {
    if (this.registeredKey !== null) this.d.registrar.unregister(this.registeredKey)
    this.registeredKey = null
  }

  // ---- listening ------------------------------------------------------------------------------

  /** The push key (or the page's "Listen now" button): open the microphone for one short window. */
  pushPressed(): void {
    const f = this.store.get()
    if (!f.enabled || f.mode !== 'push') return
    if (this.unavailable !== null) {
      this.add({ heard: '', confidence: null, outcome: 'refused', message: this.unavailable })
      this.emit()
      return
    }
    if (this.session !== null) {
      // A second press closes the window early.
      this.closeSession()
      this.emit()
      return
    }
    this.listen(true)
    this.emit()
  }

  private listen(once: boolean): void {
    const file = this.store.get()
    const phrases = buildGrammar(file, this.d.sounds())
    // Capture this session so a late callback from an earlier one is ignored.
    let mine: ListenSession | null = null
    const isMine = (): boolean => mine !== null && this.session === mine
    mine = this.d.recogniser.listen(
      { phrases, once, seconds: PUSH_LISTEN_SECONDS },
      {
        onHeard: (heard) => {
          if (!isMine()) return
          void this.handleHeard(heard)
        },
        onEnd: (error) => {
          if (!isMine()) return
          this.session = null
          if (error !== null) {
            this.add({ heard: '', confidence: null, outcome: 'failed', message: `The speech recogniser stopped: ${error}` })
            if (!once) this.unavailable = error
          } else if (once && !this.heardInWindow) {
            this.add({ heard: '', confidence: null, outcome: 'low-confidence', message: "Didn't catch that (nothing was said)." })
          }
          this.heardInWindow = false
          this.emit()
        }
      }
    )
    this.heardInWindow = false
    this.session = mine
  }

  private heardInWindow = false

  private closeSession(): void {
    const s = this.session
    this.session = null
    this.heardInWindow = false
    s?.stop()
  }

  private async handleHeard(heard: { text: string; confidence: number }): Promise<void> {
    this.heardInWindow = true
    const decision = decide({ heard, file: this.store.get(), sounds: this.d.sounds(), listening: this.session !== null, safeMode: this.d.safeMode && !this.d.simulated })
    const base = { heard: heard.text.toLowerCase(), confidence: heard.confidence }
    if (decision.kind !== 'run') {
      this.add({ ...base, outcome: decision.kind, message: decision.message })
      this.emit()
      return
    }
    if (this.busy) {
      this.add({ ...base, outcome: 'refused', message: 'Still busy with the previous command.' })
      this.emit()
      return
    }
    this.busy = true
    try {
      const message = await this.d.execute(decision.action)
      this.add({ ...base, outcome: 'done', message: `${actionLabel(decision.action)}: ${message}` })
    } catch (err) {
      this.add({ ...base, outcome: 'failed', message: `${actionLabel(decision.action)} did not work: ${(err as Error).message}` })
    } finally {
      this.busy = false
      this.emit()
    }
  }

  // ---- testing ---------------------------------------------------------------------------------

  /** Test hook (GCC_VOICE_FAKE only): act as if the recogniser heard this. A phrase while not listening is refused and logged. */
  simulate(text: string, confidence: number): VoiceState {
    if (!this.d.simulated || !this.d.simulate) throw new Error('Simulated speech is only available when the test recogniser is on (GCC_VOICE_FAKE=1).')
    if (!this.d.simulate(text, confidence)) {
      const decision = decide({ heard: { text, confidence }, file: this.store.get(), sounds: this.d.sounds(), listening: false, safeMode: this.d.safeMode && !this.d.simulated })
      this.add({ heard: text.toLowerCase(), confidence, outcome: 'refused', message: decision.kind === 'run' ? 'Not listening.' : decision.message })
      this.emit()
    }
    return this.state()
  }
}
