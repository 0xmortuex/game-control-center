import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it } from 'vitest'
import { detectSoundpadExe, launchSoundpad, SoundpadBridge, type SoundpadBridgeDeps } from '../src/main/sounds/soundpad'
import { FakeSoundpad, uniquePipePath } from './fixtures/fake-soundpad'

const EXE = 'C:\\Program Files\\Soundpad\\Soundpad.exe'

function deps(over: Partial<SoundpadBridgeDeps> = {}): SoundpadBridgeDeps {
  return {
    pipePath: uniquePipePath(),
    safeMode: false,
    isRunning: () => Promise.resolve(true),
    findExe: () => EXE,
    timeoutMs: 1500,
    idleMs: 20,
    ...over
  }
}

let fake: FakeSoundpad | null = null
afterEach(async () => {
  await fake?.stop()
  fake = null
})

async function startFake(options: ConstructorParameters<typeof FakeSoundpad>[1] = {}): Promise<{ pipe: string; fake: FakeSoundpad }> {
  const pipe = uniquePipePath()
  fake = new FakeSoundpad(pipe, options)
  await fake.start()
  return { pipe, fake }
}

describe('Soundpad bridge against a fake pipe server', () => {
  it('connects and reads version, state, volume, sounds and categories', async () => {
    const { pipe, fake: f } = await startFake()
    const state = await new SoundpadBridge(deps({ pipePath: pipe })).getState()
    expect(state.connection).toBe('connected')
    expect(state.version).toBe('4.0.35')
    expect(state.rcVersion).toBe('1.1.2')
    expect(state.trial).toBe(false)
    expect(state.playStatus).toBe('STOPPED')
    expect(state.volume).toBe(80)
    expect(state.muted).toBe(false)
    expect(state.sounds.map((s) => s.title)).toEqual(['Air horn', 'Rimshot "ba-dum"', 'Sad trombone'])
    expect(state.categories.map((c) => c.name)).toEqual(['All sounds', 'Memes', 'Nested'])
    expect(state.warnings).toEqual([])
    expect(f.commands).toContain('GetSoundlist()')
    expect(f.commands).toContain('GetCategories(true, false)')
  })

  it('assembles a reply that arrives in small pieces', async () => {
    const { pipe } = await startFake({ chunkBytes: 40 })
    const state = await new SoundpadBridge(deps({ pipePath: pipe, idleMs: 60 })).getState()
    expect(state.connection).toBe('connected')
    expect(state.sounds).toHaveLength(3)
  })

  it('plays, stops, pauses and changes volume by index', async () => {
    const { pipe, fake: f } = await startFake()
    const b = new SoundpadBridge(deps({ pipePath: pipe }))
    let s = await b.run({ op: 'play', index: 2, speakers: true, mic: false })
    expect(f.commands).toContain('DoPlaySound(2, true, false)')
    expect(s.playStatus).toBe('PLAYING')
    s = await b.run({ op: 'togglePause' })
    expect(s.playStatus).toBe('PAUSED')
    s = await b.run({ op: 'stop' })
    expect(s.playStatus).toBe('STOPPED')
    s = await b.run({ op: 'setVolume', volume: 35 })
    expect(s.volume).toBe(35)
    s = await b.run({ op: 'toggleMute' })
    expect(s.muted).toBe(true)
  })

  it('plays a random sound of a category', async () => {
    const { pipe, fake: f } = await startFake()
    await new SoundpadBridge(deps({ pipePath: pipe })).run({ op: 'playRandom', categoryIndex: 1, speakers: true, mic: true })
    expect(f.commands).toContain('DoPlayRandomSoundFromCategory(1, true, true)')
  })

  it('raises the reply of a failed command, with its code', async () => {
    const { pipe } = await startFake()
    await expect(new SoundpadBridge(deps({ pipePath: pipe })).run({ op: 'play', index: 99, speakers: true, mic: true })).rejects.toThrow(/R-404/)
  })

  it('keeps going when one query fails and says so', async () => {
    const { pipe } = await startFake({ override: (c) => (c === 'GetVolume()' ? 'R-500 volume unavailable' : undefined) })
    const state = await new SoundpadBridge(deps({ pipePath: pipe })).getState()
    expect(state.connection).toBe('connected')
    expect(state.volume).toBeNull()
    expect(state.warnings.join(' ')).toMatch(/volume/i)
  })

  it('a reply that is not the expected XML is a warning, not a crash', async () => {
    const { pipe } = await startFake({ override: (c) => (c === 'GetSoundlist()' ? 'R-500 busy' : undefined) })
    const state = await new SoundpadBridge(deps({ pipePath: pipe })).getState()
    expect(state.sounds).toEqual([])
    expect(state.warnings.join(' ')).toMatch(/sound list/i)
  })

  it('times out when Soundpad never answers', async () => {
    const { pipe } = await startFake({ silent: true })
    const state = await new SoundpadBridge(deps({ pipePath: pipe, timeoutMs: 200 })).getState()
    expect(state.connection).toBe('error')
    expect(state.message).toMatch(/did not answer/)
  })

  it('says "not running" with steps when the pipe is missing and Soundpad is not running', async () => {
    const state = await new SoundpadBridge(deps({ isRunning: () => Promise.resolve(false) })).getState()
    expect(state.connection).toBe('not-running')
    expect(state.message).toMatch(/Soundpad is not running/)
    expect(state.steps.join(' ')).toMatch(/Open Soundpad/)
    expect(state.exePath).toBe(EXE)
  })

  it('says the remote control pipe is missing when Soundpad is running, without inventing a setting', async () => {
    const state = await new SoundpadBridge(deps({ isRunning: () => Promise.resolve(true) })).getState()
    expect(state.connection).toBe('pipe-missing')
    expect(state.message).toMatch(/remote.control/i)
    expect(state.steps.length).toBeGreaterThanOrEqual(3)
    expect(state.steps.join(' ')).toMatch(/no setting|documentation/i)
  })

  it('says "not installed" when Soundpad is not running and was not found', async () => {
    const state = await new SoundpadBridge(deps({ isRunning: () => Promise.resolve(false), findExe: () => null })).getState()
    expect(state.connection).toBe('not-installed')
    expect(state.exePath).toBeNull()
  })

  it('a run() with no connection raises the same plain explanation', async () => {
    const b = new SoundpadBridge(deps({ isRunning: () => Promise.resolve(false) }))
    await expect(b.run({ op: 'stop' })).rejects.toThrow(/Soundpad is not running/)
  })

  it('is off in safe mode unless a test pipe is given, and then never starts the real app', async () => {
    const state = await new SoundpadBridge(deps({ safeMode: true, pipePath: null })).getState()
    expect(state.connection).toBe('safe-mode')
    const { pipe } = await startFake()
    const withFake = await new SoundpadBridge(deps({ safeMode: true, pipePath: pipe })).getState()
    expect(withFake.connection).toBe('connected')
  })
})

describe('finding and launching Soundpad.exe', () => {
  const exists = (set: string[]) => (p: string) => set.includes(p)

  it('finds the Program Files copy first, then the Steam copy', () => {
    const steam = 'C:\\Program Files (x86)\\Steam\\steamapps\\common\\Soundpad\\Soundpad.exe'
    expect(detectSoundpadExe({}, exists([EXE, steam]))).toBe(EXE)
    expect(detectSoundpadExe({}, exists([steam]))).toBe(steam)
    expect(detectSoundpadExe({}, exists([]))).toBeNull()
  })

  it('uses the Program Files folders of this PC when the environment names them', () => {
    const p = 'D:\\Apps\\Soundpad\\Soundpad.exe'
    expect(detectSoundpadExe({ ProgramFiles: 'D:\\Apps' }, exists([p]))).toBe(p)
  })

  it('starts only the detected Soundpad.exe, without a shell', async () => {
    const calls: { file: string; args: string[]; opts: Record<string, unknown> }[] = []
    const spawn = (file: string, args: string[], opts: Record<string, unknown>): EventEmitter & { unref(): void } => {
      calls.push({ file, args, opts })
      const e = new EventEmitter() as EventEmitter & { unref(): void }
      e.unref = () => undefined
      queueMicrotask(() => e.emit('spawn'))
      return e
    }
    await launchSoundpad(EXE, { findExe: () => EXE, spawn })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.file).toBe(EXE)
    expect(calls[0]?.args).toEqual([])
    expect(calls[0]?.opts['shell']).toBe(false)
  })

  it('refuses any other file, even one named Soundpad.exe elsewhere', async () => {
    const spawn = (): never => {
      throw new Error('must not spawn')
    }
    await expect(launchSoundpad('C:\\Temp\\Soundpad.exe', { findExe: () => EXE, spawn })).rejects.toThrow(/not the detected/)
    await expect(launchSoundpad('C:\\Windows\\System32\\cmd.exe', { findExe: () => EXE, spawn })).rejects.toThrow()
    await expect(launchSoundpad(EXE, { findExe: () => null, spawn })).rejects.toThrow(/not found/)
  })

  it('raises when the program cannot start', async () => {
    const spawn = (): EventEmitter & { unref(): void } => {
      const e = new EventEmitter() as EventEmitter & { unref(): void }
      e.unref = () => undefined
      queueMicrotask(() => e.emit('error', new Error('spawn EACCES')))
      return e
    }
    await expect(launchSoundpad(EXE, { findExe: () => EXE, spawn })).rejects.toThrow(/EACCES/)
  })
})
