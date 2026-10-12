/**
 * The Sounds feature in the main process: the library (sounds.json), playback requests to the
 * hidden player window, the sound hotkeys, and the Soundpad bridge. Electron-specific pieces
 * (the window, dialogs, globalShortcut) come in through `SoundsDeps` so this class is tested
 * with fakes against real temporary folders.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { checkAssignment, type AppHotkey, type HotkeyOwner } from '../../shared/sound-hotkeys'
import { normalizeTrim } from '../../shared/sound-trim'
import {
  isAllowedSoundPath,
  MAX_SOUND_FILE_BYTES,
  SOUND_COLORS,
  SOUNDS_FILE,
  type AddOptions,
  type AddSoundsResult,
  type CategoryPatch,
  type PlayInCategory,
  type Sound,
  type SoundPatch,
  type SoundPeaks,
  type SoundsFile,
  type SoundsOutputs,
  type SoundsSettingsPatch,
  type SoundsSnapshot
} from '../../shared/sounds'
import type { SoundpadCommand, SoundpadState } from '../../shared/soundpad'
import type { EngineBridge } from './engine-bridge'
import { DuckingBus } from './ducking'
import { SoundHotkeys, type Registrar } from './hotkeys'
import { pickNext, pickRandom } from './pick'
import type { SoundpadBridge } from './soundpad'
import { SoundsStore } from './store'

export type SoundsEngine = Pick<EngineBridge, 'status' | 'onState' | 'onDevicesChanged' | 'onEngineError' | 'devices' | 'play' | 'peaks' | 'stop' | 'stopAll'>

export interface SoundsDeps {
  dataDir: string
  safeMode: boolean
  engine: SoundsEngine
  registrar: Registrar
  appHotkeys: () => AppHotkey[]
  isGameActive: () => boolean
  /** Opens the file picker; returns the chosen paths (empty = cancelled). */
  pickFiles: () => Promise<string[]>
  soundpad: Pick<SoundpadBridge, 'getState' | 'run'>
  openSoundpad: () => Promise<void>
  /** The snapshot changed: send it to the window. */
  emit: (snapshot: SoundsSnapshot) => void
  /** Something went wrong in the background (a hotkey press, the player window). Shown to the owner. */
  reportError: (message: string) => void
  random?: () => number
  newId?: (prefix: 's' | 'c') => string
  now?: () => number
}

const BUCKETS = 480

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export class SoundsService {
  readonly ducking: DuckingBus
  private readonly store: SoundsStore
  private readonly hotkeys: SoundHotkeys
  private readonly filesDir: string
  private playing: string[] = []
  private hotkeyProblems: Record<string, string | null> = {}
  private hotkeysActive = false
  private hotkeysNote: string | null = null
  private appliedGate: string | null | undefined = undefined
  private readonly lastInCategory = new Map<string, string>()

  constructor(private readonly d: SoundsDeps) {
    this.store = SoundsStore.open(path.join(d.dataDir, SOUNDS_FILE))
    this.filesDir = path.join(d.dataDir, 'sounds', 'files')
    this.ducking = new DuckingBus((err) => d.reportError(`A voice-ducking adapter failed: ${errText(err)}`), d.now)
    this.hotkeys = new SoundHotkeys(d.registrar, (owner) => this.runHotkey(owner))
    d.engine.onState((playing) => {
      this.playing = playing
      this.ducking.setPlaying(playing)
      this.push()
    })
    d.engine.onEngineError((m) => d.reportError(`Sound player: ${m}`))
    d.engine.onDevicesChanged(() => this.push())
  }

  /** Register the hotkeys and the ducking setting for the current file. */
  start(): void {
    this.ducking.setEnabled(this.file().settings.duckVoice)
    this.applyHotkeys()
  }

  shutdown(): void {
    this.hotkeys.clear()
    if (this.playing.length > 0 && this.d.engine.status().state !== 'off') void this.d.engine.stopAll().catch(() => undefined)
  }

  private file(): SoundsFile {
    return this.store.get()
  }

  private newId(prefix: 's' | 'c'): string {
    return this.d.newId ? this.d.newId(prefix) : `${prefix}-${crypto.randomBytes(6).toString('hex')}`
  }

  // ---- snapshot ---------------------------------------------------------------------

  snapshot(): SoundsSnapshot {
    const file = this.file()
    return {
      file,
      missing: file.sounds.filter((s) => !fs.existsSync(s.file.path)).map((s) => s.id),
      playing: this.playing,
      hotkeyProblems: this.hotkeyProblems,
      hotkeysActive: this.hotkeysActive,
      hotkeysNote: this.hotkeysNote,
      engine: this.d.engine.status(),
      filesDir: this.filesDir,
      loadError: this.store.loadError,
      safeMode: this.d.safeMode
    }
  }

  private push(): void {
    this.d.emit(this.snapshot())
  }

  private mutate(change: (f: SoundsFile) => SoundsFile): SoundsSnapshot {
    const next = this.store.update(change)
    this.ducking.setEnabled(next.settings.duckVoice)
    this.applyHotkeys()
    return this.snapshot()
  }

  // ---- hotkeys ----------------------------------------------------------------------

  /** Why no hotkey is registered right now, or null when they should be. */
  private gate(): string | null {
    const s = this.file().settings
    if (this.d.safeMode) return 'Hotkeys are off in safe mode.'
    if (!s.hotkeysEnabled) return 'All sound hotkeys are switched off.'
    if (!s.hotkeysAlways && !this.d.isGameActive()) return 'Sound hotkeys wait for a configured game to be running (the "always" option is off).'
    return null
  }

  /** Re-register everything. Also call it after the app's own hotkeys were re-registered (they clear all shortcuts). */
  applyHotkeys(): void {
    const off = this.gate()
    this.appliedGate = off
    this.hotkeyProblems = this.hotkeys.apply({ file: this.file(), app: this.d.appHotkeys(), off })
    this.hotkeysActive = off === null
    this.hotkeysNote = off
    this.push()
  }

  /** Cheap check the app runs every few seconds: a game started or stopped and the "only while a game runs" option is on. */
  syncGate(): void {
    if (this.gate() !== this.appliedGate) this.applyHotkeys()
  }

  private runHotkey(owner: HotkeyOwner): void {
    if (this.gate() !== null) return
    const fail = (what: string) => (err: unknown) => this.d.reportError(`Sound hotkey (${what}): ${errText(err)}`)
    switch (owner.kind) {
      case 'sound':
        void this.play(owner.id).catch(fail(this.file().sounds.find((s) => s.id === owner.id)?.name ?? owner.id))
        return
      case 'stop-all':
        void this.stop(null).catch(fail('Stop all'))
        return
      case 'category-next':
        void this.playInCategory(owner.id, 'next').catch(fail('next in category'))
        return
      case 'category-random':
        void this.playInCategory(owner.id, 'random').catch(fail('random in category'))
        return
    }
  }

  private checkKey(accel: string | null, owner: HotkeyOwner): void {
    if (accel === null) return
    const reason = checkAssignment(accel, owner, this.file(), this.d.appHotkeys())
    if (reason) throw new Error(reason)
  }

  // ---- library ----------------------------------------------------------------------

  async addFiles(paths: string[], opts: AddOptions): Promise<{ snapshot: SoundsSnapshot; report: AddSoundsResult }> {
    const report: AddSoundsResult = { added: [], skipped: [] }
    if (opts.categoryId !== null && !this.file().categories.some((c) => c.id === opts.categoryId)) throw new Error(`category "${opts.categoryId}" does not exist`)
    const toAdd: Sound[] = []
    const known = new Set(this.file().sounds.map((s) => s.file.path.toLowerCase()))
    for (const p of paths) {
      const skip = (reason: string): void => void report.skipped.push({ path: p, reason })
      if (!isAllowedSoundPath(p)) {
        skip('not an absolute path to an mp3, wav, ogg, flac, m4a, aac or opus file')
        continue
      }
      if (known.has(p.toLowerCase())) {
        skip('already in your sounds')
        continue
      }
      if (this.file().sounds.length + toAdd.length >= 500) {
        skip('the library is full (500 sounds)')
        continue
      }
      let stat: fs.Stats
      try {
        stat = await fs.promises.stat(p)
      } catch (err) {
        skip(`cannot be read: ${errText(err)}`)
        continue
      }
      if (!stat.isFile()) {
        skip('not a file')
        continue
      }
      if (stat.size > MAX_SOUND_FILE_BYTES) {
        skip(`too big (${Math.round(stat.size / 1048576)} MB; the limit is ${MAX_SOUND_FILE_BYTES / 1048576} MB)`)
        continue
      }
      if (stat.size === 0) {
        skip('the file is empty')
        continue
      }
      const id = this.newId('s')
      let stored = p
      if (opts.copy) {
        await fs.promises.mkdir(this.filesDir, { recursive: true })
        stored = path.join(this.filesDir, `${id}${path.extname(p).toLowerCase()}`)
        await fs.promises.copyFile(p, stored, fs.constants.COPYFILE_EXCL)
      }
      const base = path.win32.basename(p, path.win32.extname(p)).trim().slice(0, 60)
      toAdd.push({
        id,
        name: base === '' ? 'Sound' : base,
        categoryId: opts.categoryId,
        file: { path: stored, copied: opts.copy },
        volume: 1,
        hotkey: null,
        loop: false,
        trimStartMs: null,
        trimEndMs: null,
        durationMs: null,
        color: SOUND_COLORS[(this.file().sounds.length + toAdd.length) % SOUND_COLORS.length] ?? 'violet'
      })
      known.add(p.toLowerCase())
    }
    if (toAdd.length === 0) return { snapshot: this.snapshot(), report }
    const snapshot = this.mutate((f) => ({ ...f, sounds: [...f.sounds, ...toAdd] }))
    report.added = toAdd.map((s) => s.id)
    return { snapshot, report }
  }

  async pickFiles(opts: AddOptions): Promise<{ snapshot: SoundsSnapshot; report: AddSoundsResult }> {
    const paths = await this.d.pickFiles()
    if (paths.length === 0) return { snapshot: this.snapshot(), report: { added: [], skipped: [] } }
    return this.addFiles(paths, opts)
  }

  private sound(id: string): Sound {
    const s = this.file().sounds.find((x) => x.id === id)
    if (!s) throw new Error(`sound "${id}" does not exist`)
    return s
  }

  updateSound(id: string, patch: SoundPatch): SoundsSnapshot {
    const s = this.sound(id)
    if (patch.categoryId !== undefined && patch.categoryId !== null && !this.file().categories.some((c) => c.id === patch.categoryId)) {
      throw new Error(`category "${patch.categoryId}" does not exist`)
    }
    if (patch.hotkey !== undefined && patch.hotkey !== s.hotkey) this.checkKey(patch.hotkey, { kind: 'sound', id })
    let trim: { trimStartMs?: number | null; trimEndMs?: number | null } = {}
    if (patch.trimStartMs !== undefined || patch.trimEndMs !== undefined) {
      const t = normalizeTrim(patch.trimStartMs === undefined ? s.trimStartMs : patch.trimStartMs, patch.trimEndMs === undefined ? s.trimEndMs : patch.trimEndMs, s.durationMs)
      trim = { trimStartMs: t.startMs, trimEndMs: t.endMs }
    }
    return this.mutate((f) => ({ ...f, sounds: f.sounds.map((x) => (x.id === id ? { ...x, ...patch, ...trim } : x)) }))
  }

  async removeSound(id: string): Promise<SoundsSnapshot> {
    const s = this.sound(id)
    if (s.file.copied) {
      const dir = path.resolve(this.filesDir) + path.sep
      const full = path.resolve(s.file.path)
      if (!full.toLowerCase().startsWith(dir.toLowerCase())) throw new Error(`The copy ${s.file.path} is outside the app's sounds folder; it was not deleted and the sound was not removed.`)
      try {
        await fs.promises.unlink(full)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      }
    }
    if (this.playing.includes(id) && this.d.engine.status().state !== 'off') await this.d.engine.stop(id)
    return this.mutate((f) => ({ ...f, sounds: f.sounds.filter((x) => x.id !== id) }))
  }

  reorder(ids: string[]): SoundsSnapshot {
    const current = this.file().sounds
    const same = ids.length === current.length && new Set(ids).size === ids.length && current.every((s) => ids.includes(s.id))
    if (!same) throw new Error('The new order must list every sound exactly once.')
    return this.mutate((f) => ({ ...f, sounds: ids.map((id) => f.sounds.find((s) => s.id === id) as Sound) }))
  }

  async copyIntoFolder(id: string): Promise<SoundsSnapshot> {
    const s = this.sound(id)
    if (s.file.copied) throw new Error(`"${s.name}" is already a copy in the app's folder.`)
    await fs.promises.mkdir(this.filesDir, { recursive: true })
    const stored = path.join(this.filesDir, `${id}${path.extname(s.file.path).toLowerCase()}`)
    await fs.promises.copyFile(s.file.path, stored, fs.constants.COPYFILE_EXCL)
    return this.mutate((f) => ({ ...f, sounds: f.sounds.map((x) => (x.id === id ? { ...x, file: { path: stored, copied: true } } : x)) }))
  }

  // ---- categories -------------------------------------------------------------------

  addCategory(name: string): SoundsSnapshot {
    const clean = name.trim()
    if (clean === '') throw new Error('A category needs a name.')
    if (this.file().categories.some((c) => c.name.toLowerCase() === clean.toLowerCase())) throw new Error(`There is already a category called "${clean}".`)
    if (this.file().categories.length >= 30) throw new Error('There can be at most 30 categories.')
    const id = this.newId('c')
    return this.mutate((f) => ({ ...f, categories: [...f.categories, { id, name: clean, nextHotkey: null, randomHotkey: null }] }))
  }

  updateCategory(id: string, patch: CategoryPatch): SoundsSnapshot {
    const c = this.file().categories.find((x) => x.id === id)
    if (!c) throw new Error(`category "${id}" does not exist`)
    if (patch.name !== undefined && this.file().categories.some((x) => x.id !== id && x.name.toLowerCase() === patch.name?.trim().toLowerCase())) {
      throw new Error(`There is already a category called "${patch.name}".`)
    }
    if (patch.nextHotkey !== undefined && patch.nextHotkey !== c.nextHotkey) this.checkKey(patch.nextHotkey, { kind: 'category-next', id })
    if (patch.randomHotkey !== undefined && patch.randomHotkey !== c.randomHotkey) this.checkKey(patch.randomHotkey, { kind: 'category-random', id })
    return this.mutate((f) => ({ ...f, categories: f.categories.map((x) => (x.id === id ? { ...x, ...patch } : x)) }))
  }

  /** Deleting a category keeps its sounds (they stay in "All sounds"). */
  deleteCategory(id: string): SoundsSnapshot {
    if (!this.file().categories.some((c) => c.id === id)) throw new Error(`category "${id}" does not exist`)
    return this.mutate((f) => ({
      ...f,
      categories: f.categories.filter((c) => c.id !== id),
      sounds: f.sounds.map((s) => (s.categoryId === id ? { ...s, categoryId: null } : s))
    }))
  }

  // ---- settings ---------------------------------------------------------------------

  updateSettings(patch: SoundsSettingsPatch): SoundsSnapshot {
    const cur = this.file().settings
    if (patch.stopAllHotkey !== undefined && patch.stopAllHotkey !== cur.stopAllHotkey) this.checkKey(patch.stopAllHotkey, { kind: 'stop-all' })
    return this.mutate((f) => ({ ...f, settings: { ...f.settings, ...patch } }))
  }

  // ---- playing ----------------------------------------------------------------------

  private async signature(s: Sound): Promise<string> {
    let stat: fs.Stats
    try {
      stat = await fs.promises.stat(s.file.path)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`The file for "${s.name}" is missing: ${s.file.path}`, { cause: err })
      throw err
    }
    if (!stat.isFile()) throw new Error(`"${s.file.path}" is not a file.`)
    if (stat.size > MAX_SOUND_FILE_BYTES) throw new Error(`"${s.name}" is too big to play (${Math.round(stat.size / 1048576)} MB; the limit is ${MAX_SOUND_FILE_BYTES / 1048576} MB).`)
    return `${s.file.path}|${stat.size}|${stat.mtimeMs}`
  }

  private rememberDuration(id: string, durationMs: number): void {
    const s = this.file().sounds.find((x) => x.id === id)
    if (!s || s.durationMs === durationMs) return
    this.mutate((f) => ({ ...f, sounds: f.sounds.map((x) => (x.id === id ? { ...x, durationMs: Math.max(1, Math.round(durationMs)) } : x)) }))
  }

  async play(id: string): Promise<{ warnings: string[] }> {
    const s = this.sound(id)
    const signature = await this.signature(s)
    const r = await this.d.engine.play(
      { soundId: s.id, signature, volume: s.volume, loop: s.loop, trimStartMs: s.trimStartMs, trimEndMs: s.trimEndMs, settings: this.file().settings },
      async () => new Uint8Array(await fs.promises.readFile(s.file.path))
    )
    this.rememberDuration(id, r.durationMs)
    return { warnings: r.warnings }
  }

  async playInCategory(categoryId: string | null, mode: PlayInCategory): Promise<{ soundId: string; warnings: string[] }> {
    const file = this.file()
    if (categoryId !== null && !file.categories.some((c) => c.id === categoryId)) throw new Error(`category "${categoryId}" does not exist`)
    const present = file.sounds.filter((s) => (categoryId === null || s.categoryId === categoryId) && fs.existsSync(s.file.path)).map((s) => s.id)
    const key = categoryId ?? '*'
    const last = this.lastInCategory.get(key) ?? null
    const pick = mode === 'next' ? pickNext(present, last) : pickRandom(present, last, this.d.random ?? Math.random)
    if (pick === null) throw new Error(categoryId === null ? 'There are no sounds to play.' : 'This category has no playable sounds (empty, or their files are missing).')
    this.lastInCategory.set(key, pick)
    const r = await this.play(pick)
    return { soundId: pick, warnings: r.warnings }
  }

  /** Stop one sound, or everything (null). Does nothing when the player window was never started. */
  async stop(id: string | null): Promise<void> {
    if (this.d.engine.status().state === 'off') return
    if (id === null) await this.d.engine.stopAll()
    else await this.d.engine.stop(id)
  }

  async outputs(): Promise<SoundsOutputs> {
    return this.d.engine.devices()
  }

  async peaks(id: string): Promise<SoundPeaks> {
    const s = this.sound(id)
    const signature = await this.signature(s)
    const r = await this.d.engine.peaks(signature, BUCKETS, async () => new Uint8Array(await fs.promises.readFile(s.file.path)))
    this.rememberDuration(id, r.durationMs)
    return r
  }

  // ---- unreadable sounds.json -------------------------------------------------------

  resetBroken(): SoundsSnapshot {
    this.store.resetBroken(this.d.now)
    this.applyHotkeys()
    return this.snapshot()
  }

  // ---- Soundpad ---------------------------------------------------------------------

  soundpadRun(cmd: SoundpadCommand): Promise<SoundpadState> {
    return cmd.op === 'refresh' ? this.d.soundpad.getState() : this.d.soundpad.run(cmd)
  }

  openSoundpad(): Promise<void> {
    if (this.d.safeMode) return Promise.reject(new Error('Safe mode: nothing is opened outside the app window.'))
    return this.d.openSoundpad()
  }
}
