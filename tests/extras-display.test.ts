/**
 * Per-game display refresh rate with a fake display: choice, refusal of an unlisted rate, restore
 * at exit and quit, another game already holding a change, and recovery after a crash.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DisplayService, MemoryDisplayBackend } from '../src/main/extras/display'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function make(backend = new MemoryDisplayBackend(), dir?: string) {
  const d = dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-display-'))
  if (!dir) dirs.push(d)
  const svc = new DisplayService({ filePath: path.join(d, 'display.json'), safeMode: true, backend, log: () => undefined })
  return { svc, backend, dir: d }
}
const cs2 = { id: 'cs2', name: 'Counter-Strike 2' }
const roblox = { id: 'roblox', name: 'Roblox' }

describe('choosing a refresh rate', () => {
  it('lists the modes the display offers at its current resolution and keeps the choice per game', () => {
    const { svc } = make()
    const s = svc.setGameHz('cs2', 144)
    expect(s.supportedHz).toEqual([60, 75, 120, 144, 165])
    expect(s.perGame).toEqual({ cs2: 144 })
    expect(svc.setGameHz('cs2', null).perGame).toEqual({})
  })

  it('refuses a rate the display does not list and stores nothing', () => {
    const { svc, dir } = make()
    expect(() => svc.setGameHz('cs2', 240)).toThrow(/not one of the refresh rates/)
    expect(fs.existsSync(path.join(dir, 'display.json'))).toBe(false)
  })

  it('a game without a choice leaves the display alone', () => {
    const { svc, backend } = make()
    expect(svc.gameStarted(cs2)).toBeNull()
    expect(backend.calls).toEqual([])
  })
})

describe('start and exit', () => {
  it('switches at start, records the previous mode first, and puts it back at exit', () => {
    const { svc, backend, dir } = make()
    svc.setGameHz('cs2', 144)
    svc.gameStarted(cs2)
    expect(backend.mode.refreshHz).toBe(144)
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'display.json'), 'utf8')) as { active: { previous: { refreshHz: number; width: number }; appliedHz: number } }
    expect(onDisk.active.previous).toMatchObject({ refreshHz: 60, width: 1920 })
    expect(onDisk.active.appliedHz).toBe(144)
    expect(svc.gameExited(cs2)).toEqual([])
    expect(backend.mode.refreshHz).toBe(60)
    expect(svc.state().active).toBeNull()
  })

  it('never changes resolution or colour depth', () => {
    const { svc, backend } = make()
    svc.setGameHz('cs2', 165)
    svc.gameStarted(cs2)
    expect(backend.mode).toMatchObject({ width: 1920, height: 1080, bitsPerPixel: 32, refreshHz: 165 })
  })

  it('does nothing when the display is already at that rate', () => {
    const { svc, backend } = make(new MemoryDisplayBackend([60, 144], { refreshHz: 144 }))
    svc.setGameHz('cs2', 144)
    svc.gameStarted(cs2)
    expect(backend.calls).toEqual([])
    expect(svc.state().active).toBeNull()
  })

  it('keeps the display alone for a second game while the first holds the change', () => {
    const { svc, backend } = make()
    svc.setGameHz('cs2', 144)
    svc.setGameHz('roblox', 120)
    svc.gameStarted(cs2)
    const note = svc.gameStarted(roblox)
    expect(note).toMatch(/already switched/)
    expect(backend.mode.refreshHz).toBe(144)
    expect(svc.gameExited(roblox)).toEqual([])
    expect(backend.mode.refreshHz).toBe(144) // the second game did not own the change
    svc.gameExited(cs2)
    expect(backend.mode.refreshHz).toBe(60)
  })

  it('raises when Windows refuses the change and leaves no record that it is changed', () => {
    const backend = new MemoryDisplayBackend()
    backend.failSet = new Error('display change code -2')
    const { svc } = make(backend)
    svc.setGameHz('cs2', 144)
    expect(() => svc.gameStarted(cs2)).toThrow('display change code -2')
    expect(svc.state().active).toBeNull()
  })

  it('refuses at start when the mode is no longer offered (resolution changed since)', () => {
    const first = make(new MemoryDisplayBackend([60, 144]))
    first.svc.setGameHz('cs2', 144)
    const second = make(new MemoryDisplayBackend([60, 75]), first.dir)
    expect(() => second.svc.gameStarted(cs2)).toThrow(/not offered/)
    expect(second.backend.calls).toEqual([])
    expect(second.svc.state().active).toBeNull()
  })
})

describe('putting it back', () => {
  it('quitting restores a change a game still holds', () => {
    const { svc, backend } = make()
    svc.setGameHz('cs2', 144)
    svc.gameStarted(cs2)
    expect(svc.shutdown()).toEqual([])
    expect(backend.mode.refreshHz).toBe(60)
    expect(svc.state().active).toBeNull()
  })

  it('after a crash the next start puts the earlier rate back and says so', () => {
    const backend = new MemoryDisplayBackend()
    const first = make(backend)
    first.svc.setGameHz('cs2', 144)
    first.svc.gameStarted(cs2)
    // The app died here: the temporary mode is still on in this fake (a driver that kept it).
    backend.saved = { ...backend.saved }
    const notes: string[] = []
    const problems: string[] = []
    const second = make(backend, first.dir)
    second.svc.recoverOnStartup(notes, problems)
    expect(backend.mode.refreshHz).toBe(60)
    expect(notes[0]).toMatch(/put back to 60 Hz/)
    expect(problems).toEqual([])
    expect(second.svc.state().active).toBeNull()
  })

  it('a driver that keeps the temporary mode is corrected by setting the earlier rate explicitly', () => {
    const backend = new MemoryDisplayBackend()
    const { svc } = make(backend)
    svc.setGameHz('cs2', 144)
    svc.gameStarted(cs2)
    backend.stickyReset = true
    expect(svc.gameExited(cs2)).toEqual([])
    expect(backend.mode.refreshHz).toBe(60)
    expect(backend.calls).toContain('set 60')
  })

  it('reports (and keeps the record for the next start) when it cannot be put back', () => {
    const backend = new MemoryDisplayBackend()
    const { svc } = make(backend)
    svc.setGameHz('cs2', 144)
    svc.gameStarted(cs2)
    backend.stickyReset = true
    backend.failSet = new Error('driver busy')
    const problems = svc.gameExited(cs2)
    expect(problems[0]).toMatch(/could not put the refresh rate back to 60 Hz: driver busy/)
    expect(svc.state().active).not.toBeNull()
  })

  it('says the modes could not be read instead of inventing a list', () => {
    const backend = new MemoryDisplayBackend()
    backend.failRead = new Error('EnumDisplaySettings failed')
    const { svc } = make(backend)
    const s = svc.state()
    expect(s.supportedHz).toEqual([])
    expect(s.problem).toMatch(/could not be read/)
  })
})
