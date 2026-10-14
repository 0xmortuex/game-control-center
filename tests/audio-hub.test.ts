/**
 * The Audio hub against the REAL microphone service and the REAL engine manager talking to the
 * fake engine over real pipes (no audio exists), and the REAL sounds service with a fake player.
 * What this proves: a sound lowers the microphone through the engine's own `set` command, the app's
 * file never holds the lowered number, and every way out (sound ends, stream ends, engine crash)
 * leaves the exact original value in the engine.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AudioHub } from '../src/main/audio/hub'
import { MicService, type MicServiceDeps } from '../src/main/mic/service'
import { SoundsService, type SoundsEngine } from '../src/main/sounds/service'
import { FAKE_ENGINE, FAST, tempDir, waitFor } from './fixtures/mic-helpers'

class PlayerEngine implements SoundsEngine {
  private listeners: ((p: string[]) => void)[] = []
  status() {
    return { state: 'ready' as const, message: null }
  }
  onState(l: (p: string[]) => void): void {
    this.listeners.push(l)
  }
  onDevicesChanged(): void {}
  onEngineError(): void {}
  setPlaying(p: string[]): void {
    for (const l of this.listeners) l(p)
  }
  devices() {
    return Promise.resolve({ devices: [], labelsHidden: false })
  }
  play() {
    return Promise.resolve({ warnings: [], durationMs: 1000 })
  }
  peaks() {
    return Promise.resolve({ peaks: [0.5], durationMs: 1000 })
  }
  stop(): Promise<void> {
    return Promise.resolve()
  }
  stopAll(): Promise<void> {
    return Promise.resolve()
  }
}

let dir: string
let mic: MicService
let sounds: SoundsService
let player: PlayerEngine
let hub: AudioHub
let errors: string[]

beforeEach(() => {
  dir = tempDir('gcc-audio-hub-')
  errors = []
  const deps: MicServiceDeps = {
    dataDir: dir,
    safeMode: true,
    resourcesDir: path.join(dir, 'resources'),
    homeDir: path.join(dir, 'home'),
    execPath: process.execPath,
    ownPids: new Set([process.pid]),
    log: () => undefined,
    listProcesses: () => Promise.resolve([]),
    processPaths: () => Promise.resolve(new Map()),
    pushState: () => undefined,
    pushMeters: () => undefined,
    browse: () => Promise.resolve(null),
    manager: FAST
  }
  mic = new MicService(deps)
  mic.saveApp({ enginePath: FAKE_ENGINE })
  player = new PlayerEngine()
  sounds = new SoundsService({
    dataDir: path.join(dir, 'sounds-data'),
    safeMode: true,
    engine: player,
    registrar: { register: () => true, unregister: () => undefined },
    appHotkeys: () => [],
    isGameActive: () => false,
    pickFiles: () => Promise.resolve([]),
    soundpad: { getState: () => Promise.reject(new Error('unused')), run: () => Promise.reject(new Error('unused')) },
    openSoundpad: () => Promise.resolve(),
    emit: () => undefined,
    reportError: (m) => errors.push(m)
  })
  fs.mkdirSync(path.join(dir, 'sounds-data'), { recursive: true })
  sounds.start()
  hub = new AudioHub({ mic, sounds, reportError: (m) => errors.push(m) })
  hub.start()
  sounds.updateSettings({ duckVoice: true, duckAmountDb: 10, duckAttackMs: 60, duckReleaseMs: 100 })
})

afterEach(async () => {
  await hub.shutdown()
  await mic.shutdown()
  fs.rmSync(dir, { recursive: true, force: true })
  fs.rmSync(path.join(os.tmpdir(), 'nothing-here'), { recursive: true, force: true })
})

const engineTarget = async (): Promise<number> => (await mic.manager.get()).target
const enginePreset = async (): Promise<string> => (await mic.manager.get()).preset

async function waitEngine(pred: (target: number, preset: string) => boolean, what: string): Promise<void> {
  const end = Date.now() + 6000
  for (;;) {
    try {
      const s = await mic.manager.get()
      if (pred(s.target, s.preset)) return
    } catch {
      // the engine may be restarting; keep waiting
    }
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 25))
  }
}

describe('duck the microphone while a sound plays', () => {
  it('lowers the engine by the chosen amount, never saves the lowered number, and restores exactly', async () => {
    await mic.start()
    expect(await engineTarget()).toBe(-14)

    player.setPlaying(['s-1'])
    await waitEngine((t) => t === -24, 'the engine to be 10 dB lower')
    // the app's own copy still says -14 and "Clear" even after the engine echoed -24 / "Custom"
    expect(mic.store.get().settings.target).toBe(-14)
    expect(mic.store.get().settings.preset).toBe('Clear')
    expect(mic.snapshot().settings.target).toBe(-14)
    expect(sounds.snapshot().ducked).toBe(true)

    player.setPlaying([])
    await waitEngine((t, p) => t === -14 && p === 'Clear', 'the engine to be back at -14 and Clear')
    expect(mic.store.get().settings.target).toBe(-14)
    expect(sounds.snapshot().ducked).toBe(false)
    expect(errors).toEqual([])
  })

  it('does nothing while the setting is off', async () => {
    sounds.updateSettings({ duckVoice: false })
    await mic.start()
    player.setPlaying(['s-1'])
    await new Promise((r) => setTimeout(r, 300))
    expect(await engineTarget()).toBe(-14)
  })

  it('does not start the engine for a sound', async () => {
    player.setPlaying(['s-1'])
    await new Promise((r) => setTimeout(r, 200))
    expect(mic.manager.status().phase).toBe('idle')
    expect(mic.manager.alive).toBe(false)
  })

  it('stopping the microphone while it is lowered puts the real number back in the engine', async () => {
    await mic.start()
    player.setPlaying(['s-1'])
    await waitEngine((t) => t === -24, 'the engine to be lowered')
    await mic.stop()
    await waitEngine((t, p) => t === -14 && p === 'Clear', 'the engine to be back at -14 after Stop')
    // a later Start must not begin quiet
    await mic.start()
    expect(await engineTarget()).toBe(-14)
    player.setPlaying([])
    await new Promise((r) => setTimeout(r, 150))
    expect(await engineTarget()).toBe(-14)
  })

  it('a sound still playing when the microphone is started lowers it then', async () => {
    player.setPlaying(['s-1'])
    await mic.start()
    await waitEngine((t) => t === -24, 'the engine to be lowered after the start')
    player.setPlaying([])
    await waitEngine((t) => t === -14, 'the engine to come back')
  })

  it('survives an engine crash: restarts at the real number, lowers again while the sound plays, restores exactly', async () => {
    await mic.start()
    player.setPlaying(['s-1'])
    await waitEngine((t) => t === -24, 'the engine to be lowered')
    const pid = mic.manager.status().pid
    if (pid === null) throw new Error('no engine pid')
    process.kill(pid) // the fake engine child this test started
    await waitFor(() => mic.manager.status().phase !== 'ready', 5000, 'the crash to be seen')
    await waitFor(() => mic.manager.status().phase === 'ready' && mic.manager.status().running, 8000, 'the engine to be back and running')
    // the app's file was never lowered, so the engine restarted at the real number and then ducked again
    expect(mic.store.get().settings.target).toBe(-14)
    await waitEngine((t) => t === -24, 'the engine to be lowered again after the restart')
    player.setPlaying([])
    await waitEngine((t, p) => t === -14 && p === 'Clear', 'the engine to be back at -14 and Clear')
    expect(mic.store.get().settings.target).toBe(-14)
  })

  it('a slider moved while lowered becomes the number that comes back', async () => {
    await mic.start()
    player.setPlaying(['s-1'])
    await waitEngine((t) => t === -24, 'the engine to be lowered')
    await mic.set({ target: -10 })
    await waitEngine((t) => t === -20, 'the engine to follow the new number lowered')
    player.setPlaying([])
    await waitEngine((t) => t === -10, 'the engine to come back to the new number')
    expect(mic.store.get().settings.target).toBe(-10)
  })

  it('uses the fixed gain when Steady volume is off', async () => {
    await mic.set({ auto_level: false, gain: 30 })
    await mic.start()
    player.setPlaying(['s-1'])
    await new Promise((r) => setTimeout(r, 400))
    const lowered = await mic.manager.get()
    expect(lowered.gain).toBe(20)
    expect(lowered.target).toBe(-14)
    player.setPlaying([])
    await new Promise((r) => setTimeout(r, 400))
    expect((await mic.manager.get()).gain).toBe(30)
  })
})

describe('a microphone preset per game, through the real service', () => {
  it('applies when the game starts and the exact earlier settings come back when it exits', async () => {
    await mic.start()
    mic.saveApp({ gamePresets: { 'g-1': 'Loud' } })
    await hub.gameStarted('g-1')
    expect(mic.store.get().settings.preset).toBe('Loud')
    expect(await enginePreset()).toBe('Loud')
    expect(await engineTarget()).toBe(-9)
    expect(mic.store.get().app.gameRestore?.preset).toBe('Clear')

    expect(await hub.gameExited('g-1')).toEqual([])
    expect(mic.store.get().settings.preset).toBe('Clear')
    expect(await enginePreset()).toBe('Clear')
    expect(await engineTarget()).toBe(-14)
    expect(mic.store.get().app.gameRestore).toBeNull()
  })

  it('works with the microphone stopped: only the app copy changes, and it is put back', async () => {
    mic.saveApp({ gamePresets: { 'g-1': 'Max' } })
    await hub.gameStarted('g-1')
    expect(mic.store.get().settings.preset).toBe('Max')
    expect(mic.manager.alive).toBe(false) // the engine was not started for a preset
    await hub.gameExited('g-1')
    expect(mic.store.get().settings.preset).toBe('Clear')
  })

  it('recovers at the next start when the app ended during a game', async () => {
    mic.saveApp({ gamePresets: { 'g-1': 'Loud' } })
    await hub.gameStarted('g-1') // the app "dies" here: the new hub below is the next run
    expect(mic.store.get().app.gameRestore?.preset).toBe('Clear')
    const next = new AudioHub({ mic, sounds, reportError: (m) => errors.push(m) })
    const note = await next.recoverOnStartup()
    expect(note).toMatch(/put back/)
    expect(mic.store.get().settings.preset).toBe('Clear')
    expect(mic.store.get().app.gameRestore).toBeNull()
  })
})

describe('Test my mic through the real service', () => {
  it('reads the meters for the asked time, gives a verdict, and leaves the microphone as it found it', async () => {
    expect(mic.manager.status().running).toBe(false)
    const r = await mic.testMic(900)
    expect(r.stats.frames).toBeGreaterThanOrEqual(8)
    expect(['good', 'quiet', 'noisy', 'clipping', 'silent']).toContain(r.verdict)
    expect(r.headline.length).toBeGreaterThan(5)
    expect(mic.manager.status().running).toBe(false)
  })

  it('does not stop a microphone that was already running', async () => {
    await mic.start()
    await mic.testMic(700)
    expect(mic.manager.status().running).toBe(true)
  })
})
