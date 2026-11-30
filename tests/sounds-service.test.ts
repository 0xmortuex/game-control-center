import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DuckingBus, type DuckingEvent } from '../src/main/sounds/ducking'
import { EngineBridge, type EngineTransport } from '../src/main/sounds/engine-bridge'
import { SoundHotkeys, type Registrar } from '../src/main/sounds/hotkeys'
import { pickNext, pickRandom } from '../src/main/sounds/pick'
import { SoundsService, type SoundsDeps, type SoundsEngine } from '../src/main/sounds/service'
import { createDefaultSoundsFile, type SoundsSnapshot } from '../src/shared/sounds'
import type { EngineEvent, EngineRequest, EngineResponse } from '../src/shared/sounds-engine'

// ---- fakes ----------------------------------------------------------------------------

class FakeRegistrar implements Registrar {
  taken = new Set<string>()
  active = new Map<string, () => void>()
  register(accelerator: string, callback: () => void): boolean {
    if (this.taken.has(accelerator)) return false
    this.active.set(accelerator, callback)
    return true
  }
  unregister(accelerator: string): void {
    this.active.delete(accelerator)
  }
  press(accelerator: string): void {
    const cb = this.active.get(accelerator)
    if (!cb) throw new Error(`${accelerator} is not registered`)
    cb()
  }
}

class FakeEngine implements SoundsEngine {
  played: { soundId: string; signature: string; trimStartMs: number | null; trimEndMs: number | null; loop: boolean }[] = []
  stopped: (string | null)[] = []
  state: { state: 'off' | 'starting' | 'ready' | 'error'; message: string | null } = { state: 'off', message: null }
  durationMs = 4000
  failWith: string | null = null
  private stateL: ((p: string[]) => void)[] = []
  status() {
    return this.state
  }
  onState(l: (p: string[]) => void): void {
    this.stateL.push(l)
  }
  onDevicesChanged(): void {}
  onEngineError(): void {}
  setPlaying(p: string[]): void {
    for (const l of this.stateL) l(p)
  }
  devices() {
    return Promise.resolve({ devices: [{ deviceId: 'default', label: 'Default' }], labelsHidden: false })
  }
  async play(params: Parameters<SoundsEngine['play']>[0], loadBytes: () => Promise<Uint8Array>) {
    if (this.failWith) throw new Error(this.failWith)
    this.state = { state: 'ready', message: null }
    const bytes = await loadBytes()
    expect(bytes.byteLength).toBeGreaterThan(0)
    this.played.push({ soundId: params.soundId, signature: params.signature, trimStartMs: params.trimStartMs, trimEndMs: params.trimEndMs, loop: params.loop })
    this.setPlaying([params.soundId])
    return { warnings: [], durationMs: this.durationMs }
  }
  peaks() {
    return Promise.resolve({ peaks: [0.1, 0.5], durationMs: this.durationMs })
  }
  stop(id: string): Promise<void> {
    this.stopped.push(id)
    this.setPlaying([])
    return Promise.resolve()
  }
  stopAll(): Promise<void> {
    this.stopped.push(null)
    this.setPlaying([])
    return Promise.resolve()
  }
}

interface Rig {
  dir: string
  media: string
  engine: FakeEngine
  reg: FakeRegistrar
  svc: SoundsService
  snapshots: SoundsSnapshot[]
  errors: string[]
  gameActive: { value: boolean }
  picked: { paths: string[] }
}

let rig: Rig
function makeRig(over: Partial<SoundsDeps> = {}): Rig {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-sounds-svc-'))
  const media = path.join(dir, 'media')
  fs.mkdirSync(media)
  for (const n of ['a.mp3', 'b.wav', 'c.ogg']) fs.writeFileSync(path.join(media, n), 'AUDIO-' + n)
  fs.writeFileSync(path.join(media, 'notes.txt'), 'x')
  fs.writeFileSync(path.join(media, 'empty.mp3'), '')
  const engine = new FakeEngine()
  const reg = new FakeRegistrar()
  const snapshots: SoundsSnapshot[] = []
  const errors: string[] = []
  const gameActive = { value: false }
  const picked = { paths: [] as string[] }
  let n = 0
  const svc = new SoundsService({
    dataDir: dir,
    safeMode: false,
    engine,
    registrar: reg,
    appHotkeys: () => [
      { name: 'the overlay hotkey', accelerator: 'CommandOrControl+Shift+O' },
      { name: 'the gamma hotkey', accelerator: 'CommandOrControl+Shift+G' }
    ],
    isGameActive: () => gameActive.value,
    pickFiles: () => Promise.resolve(picked.paths),
    soundpad: { getState: () => Promise.reject(new Error('unused')), run: () => Promise.reject(new Error('unused')) },
    openSoundpad: () => Promise.resolve(),
    emit: (s) => snapshots.push(s),
    reportError: (m) => errors.push(m),
    random: () => 0,
    newId: (p) => `${p}-${++n}`,
    ...over
  })
  svc.start()
  return { dir, media, engine, reg, svc, snapshots, errors, gameActive, picked }
}

beforeEach(() => {
  rig = makeRig()
})
afterEach(() => fs.rmSync(rig.dir, { recursive: true, force: true }))

const add = async (...names: string[]) => rig.svc.addFiles(names.map((n) => path.join(rig.media, n)), { copy: false, categoryId: null })

// ---- tests ----------------------------------------------------------------------------

describe('adding sounds', () => {
  it('adds by reference, names by file name, skips what is not a usable sound', async () => {
    const r = await add('a.mp3', 'notes.txt', 'empty.mp3', 'nope.wav')
    expect(r.report.added).toHaveLength(1)
    expect(r.report.skipped.map((s) => path.basename(s.path))).toEqual(['notes.txt', 'empty.mp3', 'nope.wav'])
    expect(r.report.skipped[0]?.reason).toMatch(/mp3, wav/)
    expect(r.report.skipped[1]?.reason).toMatch(/empty/)
    expect(r.report.skipped[2]?.reason).toMatch(/cannot be read/)
    const s = r.snapshot.file.sounds[0]
    expect(s?.name).toBe('a')
    expect(s?.file).toEqual({ path: path.join(rig.media, 'a.mp3'), copied: false })
  })

  it('does not add the same file twice', async () => {
    await add('a.mp3')
    const again = await add('a.mp3')
    expect(again.report.added).toEqual([])
    expect(again.report.skipped[0]?.reason).toMatch(/already/)
  })

  it('copies into the app folder when asked, and a copy is deleted with its sound', async () => {
    const r = await rig.svc.addFiles([path.join(rig.media, 'b.wav')], { copy: true, categoryId: null })
    const s = r.snapshot.file.sounds[0]
    expect(s?.file.copied).toBe(true)
    expect(s?.file.path.startsWith(path.join(rig.dir, 'sounds', 'files'))).toBe(true)
    expect(fs.readFileSync(s?.file.path ?? '', 'utf8')).toBe('AUDIO-b.wav')
    await rig.svc.removeSound(s?.id ?? '')
    expect(fs.existsSync(s?.file.path ?? '')).toBe(false)
    expect(fs.existsSync(path.join(rig.media, 'b.wav'))).toBe(true)
  })

  it('removing a referenced sound never deletes the original file', async () => {
    const r = await add('a.mp3')
    await rig.svc.removeSound(r.report.added[0] ?? '')
    expect(fs.existsSync(path.join(rig.media, 'a.mp3'))).toBe(true)
  })

  it('copy-in later turns a reference into a copy', async () => {
    const r = await add('c.ogg')
    const snap = await rig.svc.copyIntoFolder(r.report.added[0] ?? '')
    expect(snap.file.sounds[0]?.file.copied).toBe(true)
  })

  it('the file picker path goes through the same checks', async () => {
    rig.picked.paths = [path.join(rig.media, 'a.mp3'), path.join(rig.media, 'notes.txt')]
    const r = await rig.svc.pickFiles({ copy: false, categoryId: null })
    expect(r.report.added).toHaveLength(1)
    expect(r.report.skipped).toHaveLength(1)
    rig.picked.paths = []
    expect((await rig.svc.pickFiles({ copy: false, categoryId: null })).report).toEqual({ added: [], skipped: [] })
  })
})

describe('missing files', () => {
  it('are listed in the snapshot, and playing one raises a plain message instead of crashing', async () => {
    const r = await add('a.mp3')
    const id = r.report.added[0] ?? ''
    fs.rmSync(path.join(rig.media, 'a.mp3'))
    expect(rig.svc.snapshot().missing).toEqual([id])
    await expect(rig.svc.play(id)).rejects.toThrow(/is missing/)
    expect(rig.engine.played).toEqual([])
  })
})

describe('editing', () => {
  it('updates name, volume, loop and trim; validates the trim against the known length', async () => {
    const r = await add('a.mp3')
    const id = r.report.added[0] ?? ''
    await rig.svc.play(id) // learns the duration (4000 ms)
    const s1 = rig.svc.updateSound(id, { name: 'Air horn', volume: 1.5, loop: true, trimStartMs: 500, trimEndMs: 2500 })
    expect(s1.file.sounds[0]).toMatchObject({ name: 'Air horn', volume: 1.5, loop: true, trimStartMs: 500, trimEndMs: 2500, durationMs: 4000 })
    expect(() => rig.svc.updateSound(id, { trimStartMs: 5000 })).toThrow(/after the end/)
    expect(() => rig.svc.updateSound(id, { trimStartMs: 2600 })).toThrow(/ends/)
    const s2 = rig.svc.updateSound(id, { trimEndMs: 9000 })
    expect(s2.file.sounds[0]?.trimEndMs).toBeNull()
  })

  it('reorders only with a full permutation', async () => {
    const r = await add('a.mp3', 'b.wav', 'c.ogg')
    const [a, b, c] = r.report.added as [string, string, string]
    expect(rig.svc.reorder([c, a, b]).file.sounds.map((s) => s.id)).toEqual([c, a, b])
    expect(() => rig.svc.reorder([a, b])).toThrow(/every sound exactly once/)
    expect(() => rig.svc.reorder([a, a, b])).toThrow()
  })

  it('categories: add, reject duplicates, and keep the sounds when one is deleted', async () => {
    const c = rig.svc.addCategory('Memes').file.categories[0]
    expect(c?.id).toBe('c-1')
    expect(() => rig.svc.addCategory('memes')).toThrow(/already a category/)
    const r = await rig.svc.addFiles([path.join(rig.media, 'a.mp3')], { copy: false, categoryId: 'c-1' })
    expect(r.snapshot.file.sounds[0]?.categoryId).toBe('c-1')
    const after = rig.svc.deleteCategory('c-1')
    expect(after.file.categories).toEqual([])
    expect(after.file.sounds[0]?.categoryId).toBeNull()
  })
})

describe('playing', () => {
  it('sends the right parameters and reports playing sounds', async () => {
    const r = await add('a.mp3')
    const id = r.report.added[0] ?? ''
    rig.svc.updateSound(id, { loop: true })
    await rig.svc.play(id)
    expect(rig.engine.played[0]).toMatchObject({ soundId: id, loop: true })
    expect(rig.engine.played[0]?.signature).toMatch(/a\.mp3\|\d+\|/)
    expect(rig.svc.snapshot().playing).toEqual([id])
    await rig.svc.stop(null)
    expect(rig.svc.snapshot().playing).toEqual([])
  })

  it('stop does nothing (and does not start the player) when it was never started', async () => {
    await rig.svc.stop(null)
    expect(rig.engine.stopped).toEqual([])
  })

  it('next in a category walks the list and wraps; random never repeats the last one', async () => {
    rig.svc.addCategory('Memes')
    const r = await rig.svc.addFiles(['a.mp3', 'b.wav', 'c.ogg'].map((n) => path.join(rig.media, n)), { copy: false, categoryId: 'c-1' })
    const ids = r.report.added
    const seq: string[] = []
    for (let i = 0; i < 4; i++) seq.push((await rig.svc.playInCategory('c-1', 'next')).soundId)
    expect(seq).toEqual([ids[0], ids[1], ids[2], ids[0]])
    const rnd = await rig.svc.playInCategory('c-1', 'random')
    expect(rnd.soundId).not.toBe(ids[0])
  })

  it('an empty category raises a clear message', async () => {
    rig.svc.addCategory('Empty')
    await expect(rig.svc.playInCategory('c-1', 'next')).rejects.toThrow(/no playable sounds/)
  })
})

describe('hotkeys', () => {
  it('registers per-sound hotkeys and plays on press', async () => {
    const r = await add('a.mp3')
    const id = r.report.added[0] ?? ''
    rig.svc.updateSound(id, { hotkey: 'CommandOrControl+Shift+1' })
    expect(rig.reg.active.has('CommandOrControl+Shift+1')).toBe(true)
    rig.reg.press('CommandOrControl+Shift+1')
    await new Promise((r2) => setTimeout(r2, 20))
    expect(rig.engine.played.map((p) => p.soundId)).toEqual([id])
  })

  it('refuses a key another sound or the app already uses, and reserved combinations', async () => {
    const r = await add('a.mp3', 'b.wav')
    const [a, b] = r.report.added as [string, string]
    rig.svc.updateSound(a, { hotkey: 'CommandOrControl+Shift+1' })
    expect(() => rig.svc.updateSound(b, { hotkey: 'Control+Shift+1' })).toThrow(/already used by the sound/)
    expect(() => rig.svc.updateSound(b, { hotkey: 'CommandOrControl+Shift+O' })).toThrow(/overlay hotkey/)
    expect(() => rig.svc.updateSound(b, { hotkey: 'Alt+F4' })).toThrow(/closes the active window/)
    expect(() => rig.svc.updateSettings({ stopAllHotkey: 'CommandOrControl+Shift+1' })).toThrow(/already used/)
  })

  it('keeps a key Windows says another app owns, and shows "taken by another app" for it', async () => {
    rig.reg.taken.add('CommandOrControl+Shift+2')
    const r = await add('a.mp3')
    const id = r.report.added[0] ?? ''
    const snap = rig.svc.updateSound(id, { hotkey: 'CommandOrControl+Shift+2' })
    expect(snap.file.sounds[0]?.hotkey).toBe('CommandOrControl+Shift+2')
    expect(snap.hotkeyProblems[`sound:${id}`]).toMatch(/already taken by another app/)
    expect(snap.hotkeysActive).toBe(true)
  })

  it('the master switch unregisters everything, and the setting persists', async () => {
    const r = await add('a.mp3')
    rig.svc.updateSound(r.report.added[0] ?? '', { hotkey: 'CommandOrControl+Shift+1' })
    const snap = rig.svc.updateSettings({ hotkeysEnabled: false })
    expect(rig.reg.active.size).toBe(0)
    expect(snap.hotkeysActive).toBe(false)
    expect(snap.hotkeysNote).toMatch(/switched off/)
    const reread = JSON.parse(fs.readFileSync(path.join(rig.dir, 'sounds.json'), 'utf8')) as { settings: { hotkeysEnabled: boolean } }
    expect(reread.settings.hotkeysEnabled).toBe(false)
    rig.svc.updateSettings({ hotkeysEnabled: true })
    expect(rig.reg.active.has('CommandOrControl+Shift+1')).toBe(true)
  })

  it('with "always" off, hotkeys register only while a configured game is running', async () => {
    const r = await add('a.mp3')
    rig.svc.updateSound(r.report.added[0] ?? '', { hotkey: 'CommandOrControl+Shift+1' })
    rig.svc.updateSettings({ hotkeysAlways: false })
    expect(rig.reg.active.size).toBe(0)
    expect(rig.svc.snapshot().hotkeysNote).toMatch(/configured game/)
    rig.gameActive.value = true
    rig.svc.syncGate()
    expect(rig.reg.active.size).toBe(1)
    rig.gameActive.value = false
    rig.svc.syncGate()
    expect(rig.reg.active.size).toBe(0)
  })

  it('a hotkey press that fails is reported, not swallowed', async () => {
    const r = await add('a.mp3')
    rig.svc.updateSound(r.report.added[0] ?? '', { hotkey: 'CommandOrControl+Shift+1' })
    rig.engine.failWith = 'player exploded'
    rig.reg.press('CommandOrControl+Shift+1')
    await new Promise((r2) => setTimeout(r2, 20))
    expect(rig.errors.join(' ')).toMatch(/player exploded/)
  })

  it('safe mode registers nothing', () => {
    const safe = makeRig({ safeMode: true })
    safe.svc.updateSettings({ stopAllHotkey: 'CommandOrControl+Shift+9' })
    expect(safe.reg.active.size).toBe(0)
    expect(safe.svc.snapshot().hotkeysNote).toMatch(/safe mode/)
    fs.rmSync(safe.dir, { recursive: true, force: true })
  })

  it('Stop all has its own hotkey', async () => {
    rig.svc.updateSettings({ stopAllHotkey: 'CommandOrControl+Shift+X' })
    const r = await add('a.mp3')
    await rig.svc.play(r.report.added[0] ?? '')
    rig.reg.press('CommandOrControl+Shift+X')
    await new Promise((r2) => setTimeout(r2, 20))
    expect(rig.engine.stopped).toContain(null)
  })
})

describe('the voice-ducking hook', () => {
  it('emits when the first sound starts and when the last ends, only while the setting is on', async () => {
    const events: DuckingEvent[] = []
    rig.svc.ducking.subscribe({ setDucked: (e) => events.push(e) })
    const r = await add('a.mp3')
    const id = r.report.added[0] ?? ''
    await rig.svc.play(id)
    expect(events).toEqual([])
    await rig.svc.stop(null)
    rig.svc.updateSettings({ duckVoice: true })
    await rig.svc.play(id)
    expect(events.map((e) => e.active)).toEqual([true])
    await rig.svc.stop(null)
    expect(events.map((e) => e.active)).toEqual([true, false])
    await rig.svc.play(id)
    rig.svc.updateSettings({ duckVoice: false })
    expect(events.map((e) => e.active)).toEqual([true, false, true, false])
  })

  it('bus: active only while enabled and something plays; adapter errors do not stop others', () => {
    const errors: unknown[] = []
    const bus = new DuckingBus((e) => errors.push(e), () => 1)
    const seen: boolean[] = []
    bus.subscribe({
      setDucked: () => {
        throw new Error('bad adapter')
      }
    })
    bus.subscribe({ setDucked: (e) => seen.push(e.active) })
    bus.setPlaying(['a'])
    expect(seen).toEqual([])
    bus.setEnabled(true)
    expect(seen).toEqual([true])
    bus.setPlaying(['a', 'b'])
    bus.setPlaying(['b'])
    expect(seen).toEqual([true])
    bus.setPlaying([])
    expect(seen).toEqual([true, false])
    bus.setPlaying(['c'])
    bus.setEnabled(false)
    expect(seen).toEqual([true, false, true, false])
    expect(errors).toHaveLength(4)
  })

  it('unsubscribe stops events', () => {
    const bus = new DuckingBus(() => undefined)
    const seen: boolean[] = []
    const off = bus.subscribe({ setDucked: (e) => seen.push(e.active) })
    bus.setEnabled(true)
    off()
    bus.setPlaying(['a'])
    expect(seen).toEqual([])
  })
})

describe('Sounds persist in their own file', () => {
  it('survives a restart and never writes data.json', async () => {
    await add('a.mp3')
    expect(fs.existsSync(path.join(rig.dir, 'data.json'))).toBe(false)
    const again = makeRig({ dataDir: rig.dir })
    expect(again.svc.snapshot().file.sounds).toHaveLength(1)
  })

  it('an unreadable sounds.json is reported in the snapshot and changes raise', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-sounds-bad-'))
    fs.writeFileSync(path.join(dir, 'sounds.json'), 'garbage')
    const bad = makeRig({ dataDir: dir })
    expect(bad.svc.snapshot().loadError).toMatch(/not valid JSON/)
    expect(() => bad.svc.addCategory('X')).toThrow(/Keep a copy/)
    const snap = bad.svc.resetBroken()
    expect(snap.loadError).toBeNull()
    expect(fs.readdirSync(dir).some((f) => f.startsWith('sounds.json.broken-'))).toBe(true)
    fs.rmSync(dir, { recursive: true, force: true })
  })
})

describe('picking', () => {
  it('next wraps and starts at the first when the last is unknown', () => {
    expect(pickNext(['a', 'b', 'c'], null)).toBe('a')
    expect(pickNext(['a', 'b', 'c'], 'c')).toBe('a')
    expect(pickNext(['a', 'b', 'c'], 'zzz')).toBe('a')
    expect(pickNext([], null)).toBeNull()
  })
  it('random avoids the last one unless it is the only one', () => {
    expect(pickRandom(['a', 'b'], 'a', () => 0)).toBe('b')
    expect(pickRandom(['a'], 'a', () => 0.9)).toBe('a')
    expect(pickRandom(['a', 'b', 'c'], null, () => 0.99)).toBe('c')
    expect(pickRandom([], null, () => 0)).toBeNull()
  })
})

describe('hotkey manager', () => {
  it('replaces its registrations on every apply and unregisters on clear', () => {
    const reg = new FakeRegistrar()
    const pressed: string[] = []
    const mgr = new SoundHotkeys(reg, (o) => pressed.push(o.kind))
    const f = createDefaultSoundsFile()
    f.settings.stopAllHotkey = 'CommandOrControl+Shift+X'
    expect(mgr.apply({ file: f, app: [], off: null })).toEqual({ 'stop-all': null })
    reg.press('CommandOrControl+Shift+X')
    expect(pressed).toEqual(['stop-all'])
    f.settings.stopAllHotkey = null
    mgr.apply({ file: f, app: [], off: null })
    expect(reg.active.size).toBe(0)
  })
})

describe('engine bridge', () => {
  class FakeTransport implements EngineTransport {
    sent: { reqId: number; request: EngineRequest }[] = []
    private resp: ((r: EngineResponse) => void) | null = null
    private ev: ((e: EngineEvent) => void) | null = null
    started = 0
    answer: (reqId: number, r: EngineRequest) => EngineResponse | null = (reqId) => ({ reqId, ok: true, result: null })
    ensureStarted(): Promise<void> {
      this.started++
      return Promise.resolve()
    }
    send(reqId: number, request: EngineRequest): void {
      this.sent.push({ reqId, request })
      const a = this.answer(reqId, request)
      if (a) queueMicrotask(() => this.resp?.(a))
    }
    onResponse(h: (r: EngineResponse) => void): void {
      this.resp = h
    }
    onEvent(h: (e: EngineEvent) => void): void {
      this.ev = h
    }
    status() {
      return { state: 'ready' as const, message: null }
    }
    emit(e: EngineEvent): void {
      this.ev?.(e)
    }
  }
  const params = {
    soundId: 's',
    lang: 'en' as const,
    signature: 'sig',
    volume: 1,
    loop: false,
    trimStartMs: null,
    trimEndMs: null,
    settings: createDefaultSoundsFile().settings
  }

  it('resends with the file bytes when the engine asks for them, once', async () => {
    const t = new FakeTransport()
    t.answer = (reqId, r) =>
      r.type === 'play' && r.bytes === null
        ? { reqId, ok: false, code: 'need-bytes', message: 'need bytes' }
        : { reqId, ok: true, result: { warnings: [], durationMs: 10 } }
    let loads = 0
    const b = new EngineBridge(t, 500)
    const res = await b.play(params, () => {
      loads++
      return Promise.resolve(new Uint8Array([1, 2, 3]))
    })
    expect(res.durationMs).toBe(10)
    expect(loads).toBe(1)
    expect(t.sent).toHaveLength(2)
    expect((t.sent[1]?.request as { bytes: Uint8Array }).bytes.byteLength).toBe(3)
  })

  it('a cached sound is played without loading the file again', async () => {
    const t = new FakeTransport()
    t.answer = (reqId) => ({ reqId, ok: true, result: { warnings: [], durationMs: 5 } })
    let loads = 0
    await new EngineBridge(t, 500).play(params, () => {
      loads++
      return Promise.resolve(new Uint8Array(1))
    })
    expect(loads).toBe(0)
  })

  it('raises an engine error with its message, and a timeout when nothing answers', async () => {
    const t = new FakeTransport()
    t.answer = (reqId) => ({ reqId, ok: false, code: 'error', message: 'Unable to decode audio data' })
    await expect(new EngineBridge(t, 200).play(params, () => Promise.resolve(new Uint8Array(1)))).rejects.toThrow(/Unable to decode/)
    const silent = new FakeTransport()
    silent.answer = () => null
    await expect(new EngineBridge(silent, 60).devices()).rejects.toThrow(/did not answer devices within 60 ms/)
  })

  it('forwards state, device and error events', () => {
    const t = new FakeTransport()
    const b = new EngineBridge(t)
    const got: string[] = []
    b.onState((p) => got.push(`state:${p.join(',')}`))
    b.onDevicesChanged(() => got.push('devices'))
    b.onEngineError((m) => got.push(`error:${m}`))
    t.emit({ type: 'state', playing: ['x'] })
    t.emit({ type: 'devices-changed' })
    t.emit({ type: 'error', message: 'boom' })
    expect(got).toEqual(['state:x', 'devices', 'error:boom'])
  })
})
