import { describe, expect, it } from 'vitest'
import { GamePresets, type GamePresetsMic } from '../src/main/audio/game-presets'
import { applyMicPreset, MIC_DEFAULT_SETTINGS, type MicPresetName, type MicSettings } from '../src/shared/mic'

class FakeMic implements GamePresetsMic {
  current: MicSettings = { ...MIC_DEFAULT_SETTINGS }
  presets: Record<string, MicPresetName> = {}
  kept: MicSettings | null = null
  calls: string[] = []
  failPreset = false
  failRestore = false
  settings(): MicSettings {
    return this.current
  }
  gamePresets(): Readonly<Record<string, MicPresetName>> {
    return this.presets
  }
  gameRestore(): MicSettings | null {
    return this.kept
  }
  async setPreset(name: MicPresetName): Promise<void> {
    if (this.failPreset) throw new Error('the engine did not answer')
    this.calls.push(`preset:${name}`)
    this.current = applyMicPreset(this.current, name)
  }
  async restoreSettings(saved: MicSettings): Promise<void> {
    if (this.failRestore) throw new Error('engine is gone')
    this.calls.push(`restore:${saved.preset}`)
    this.current = saved
  }
  keepRestore(saved: MicSettings | null): void {
    this.kept = saved
  }
}

describe('a microphone preset per game', () => {
  it('applies the game preset when it starts and puts the earlier settings back when it exits', async () => {
    const mic = new FakeMic()
    mic.presets = { 'g-valorant': 'Loud' }
    const g = new GamePresets(mic)
    await g.gameStarted('g-valorant')
    expect(mic.current.preset).toBe('Loud')
    expect(mic.current.target).toBe(-9)
    expect(mic.kept?.preset).toBe('Clear') // kept on disk while the game runs
    expect(g.current).toBe('g-valorant')
    expect(await g.gameExited('g-valorant')).toEqual([])
    expect(mic.current).toEqual({ ...MIC_DEFAULT_SETTINGS })
    expect(mic.kept).toBeNull()
  })

  it('a hand-made mix comes back exactly, not just the preset name', async () => {
    const mic = new FakeMic()
    mic.current = { ...MIC_DEFAULT_SETTINGS, preset: 'Custom', target: -11, clarity: 9, gate_threshold: -60 }
    const mine = { ...mic.current }
    mic.presets = { g1: 'Max' }
    const g = new GamePresets(mic)
    await g.gameStarted('g1')
    expect(mic.current.preset).toBe('Max')
    await g.gameExited('g1')
    expect(mic.current).toEqual(mine)
  })

  it('a game with no chosen preset changes nothing, and nothing is kept', async () => {
    const mic = new FakeMic()
    const g = new GamePresets(mic)
    await g.gameStarted('g-none')
    expect(mic.calls).toEqual([])
    expect(mic.kept).toBeNull()
    expect(await g.gameExited('g-none')).toEqual([])
    expect(mic.calls).toEqual([])
  })

  it('two games: the last started decides, and the earlier settings return only when the last exits', async () => {
    const mic = new FakeMic()
    mic.presets = { a: 'Loud', b: 'Broadcast' }
    const g = new GamePresets(mic)
    await g.gameStarted('a')
    await g.gameStarted('b')
    expect(mic.current.preset).toBe('Broadcast')
    await g.gameExited('b')
    expect(mic.current.preset).toBe('Loud') // back to the first game's choice
    expect(mic.kept).not.toBeNull()
    await g.gameExited('a')
    expect(mic.current.preset).toBe('Clear')
    expect(mic.kept).toBeNull()
  })

  it('the first game exiting while the second still runs keeps the second preset', async () => {
    const mic = new FakeMic()
    mic.presets = { a: 'Loud', b: 'Broadcast' }
    const g = new GamePresets(mic)
    await g.gameStarted('a')
    await g.gameStarted('b')
    await g.gameExited('a')
    expect(mic.current.preset).toBe('Broadcast')
    await g.gameExited('b')
    expect(mic.current.preset).toBe('Clear')
  })

  it('exiting a game that never had its preset applied does nothing', async () => {
    const mic = new FakeMic()
    mic.presets = { a: 'Loud' }
    const g = new GamePresets(mic)
    expect(await g.gameExited('a')).toEqual([])
    expect(mic.calls).toEqual([])
  })

  it('a preset the engine refused raises, and leaves nothing half applied', async () => {
    const mic = new FakeMic()
    mic.presets = { a: 'Loud' }
    mic.failPreset = true
    const g = new GamePresets(mic)
    await expect(g.gameStarted('a')).rejects.toThrow('did not answer')
    expect(mic.current.preset).toBe('Clear')
    expect(mic.kept).toBeNull()
    expect(g.current).toBeNull()
  })

  it('a way back the engine refused is returned as a problem for the exit report', async () => {
    const mic = new FakeMic()
    mic.presets = { a: 'Loud' }
    const g = new GamePresets(mic)
    await g.gameStarted('a')
    mic.failRestore = true
    const problems = await g.gameExited('a')
    expect(problems).toHaveLength(1)
    expect(problems[0]).toMatch(/engine is gone/)
  })

  it('after a crash during a game, the next start puts the kept settings back', async () => {
    const mic = new FakeMic()
    const before: MicSettings = { ...MIC_DEFAULT_SETTINGS, preset: 'Natural', target: -16 }
    mic.current = applyMicPreset(before, 'Max') // the game's preset was in the file when the app died
    mic.kept = before
    const g = new GamePresets(mic)
    const note = await g.recoverOnStartup()
    expect(note).toMatch(/put back/)
    expect(mic.current).toEqual(before)
    expect(mic.kept).toBeNull()
  })

  it('recovery with nothing kept does nothing', async () => {
    const mic = new FakeMic()
    expect(await new GamePresets(mic).recoverOnStartup()).toBeNull()
    expect(mic.calls).toEqual([])
  })

  it('closing the app during a game puts the settings back first', async () => {
    const mic = new FakeMic()
    mic.presets = { a: 'Loud' }
    const g = new GamePresets(mic)
    await g.gameStarted('a')
    await g.endAll()
    expect(mic.current.preset).toBe('Clear')
    expect(mic.kept).toBeNull()
  })
})
