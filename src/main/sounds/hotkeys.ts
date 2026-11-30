/**
 * Registers the sound hotkeys with Windows (through the same globalShortcut the overlay and gamma
 * hotkeys use) and says, per hotkey, why one is not active.
 *
 * Windows reports only that a global shortcut was pressed, never that the key was released, so
 * "play while the key is held" (push to play) is NOT possible this way. A hotkey starts a
 * sound; "Stop all" stops it. This is said in the page and the README; it is not faked.
 */
import { collectBindings, findProblems, ownerKey, prettyAccelerator, type AppHotkey, type HotkeyOwner } from '../../shared/sound-hotkeys'
import type { SoundsFile } from '../../shared/sounds'
import { t } from '../i18n'

export interface Registrar {
  /** Returns false when Windows (another app) already owns the key. */
  register(accelerator: string, callback: () => void): boolean
  unregister(accelerator: string): void
}

export interface HotkeyApplyInput {
  file: SoundsFile
  app: readonly AppHotkey[]
  /** Null = register. A text = do not register anything (master switch off, safe mode, waiting for a game). */
  off: string | null
}

export class SoundHotkeys {
  private registered: string[] = []

  constructor(
    private readonly registrar: Registrar,
    private readonly run: (owner: HotkeyOwner) => void
  ) {}

  /** Replace this module's registrations with the file's. Returns owner key -> problem (null = active). */
  apply(input: HotkeyApplyInput): Record<string, string | null> {
    this.clear()
    const result: Record<string, string | null> = {}
    const bindings = collectBindings(input.file)
    if (input.off !== null) {
      for (const b of bindings) result[ownerKey(b.owner)] = input.off
      return result
    }
    const static_ = findProblems(input.file, input.app, t)
    for (const b of bindings) {
      const key = ownerKey(b.owner)
      const problem = static_.get(key)
      if (problem) {
        result[key] = problem
        continue
      }
      const ok = this.registrar.register(b.accelerator, () => this.run(b.owner))
      if (ok) {
        this.registered.push(b.accelerator)
        result[key] = null
      } else {
        result[key] = t('sounds.hk.takenByApp', { key: prettyAccelerator(b.accelerator) })
      }
    }
    return result
  }

  clear(): void {
    for (const a of this.registered) this.registrar.unregister(a)
    this.registered = []
  }
}
