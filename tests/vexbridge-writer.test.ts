import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  BRIDGE_FILE,
  MAX_BRIDGE_BYTES,
  MIN_WRITE_GAP_MS,
  REFRESH_MS,
  VexBridgeWriter,
  buildBridge,
  isActive,
  signature,
  type BridgeInput
} from '../src/main/vexbridge/writer'

/** A clock and a timer queue the test drives by hand. */
class Clock {
  t = Date.parse('2026-10-16T18:00:00Z')
  timers: { at: number; fn: () => void; id: number }[] = []
  next = 1
  now = (): number => this.t
  setTimer = (fn: () => void, ms: number): number => {
    const id = this.next++
    this.timers.push({ at: this.t + ms, fn, id })
    return id
  }
  clearTimer = (h: unknown): void => {
    this.timers = this.timers.filter((x) => x.id !== h)
  }
  advance(ms: number): void {
    const end = this.t + ms
    for (;;) {
      const due = this.timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0]
      if (!due) break
      this.timers = this.timers.filter((x) => x !== due)
      this.t = due.at
      due.fn()
    }
    this.t = end
  }
}

let dir: string
let file: string
let clock: Clock
let input: BridgeInput
let errors: string[]
let writer: VexBridgeWriter

const RUNNING: BridgeInput = { game: { name: 'Marvel Rivals', exe: 'Marvel-Win64-Shipping.exe', running: true } }
const read = (): Record<string, unknown> => JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>
const make = (): VexBridgeWriter =>
  new VexBridgeWriter({ filePath: file, now: clock.now, read: () => input, reportError: (m) => errors.push(m), setTimer: clock.setTimer, clearTimer: clock.clearTimer })

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-vexbridge-'))
  file = path.join(dir, BRIDGE_FILE)
  clock = new Clock()
  input = { game: null }
  errors = []
  writer = make()
})
afterEach(() => {
  writer.stop()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('the file', () => {
  it('has exactly the contract shape for a running game', () => {
    const f = buildBridge({ ...RUNNING, profile: 'Competitive', streamer: false, capture: true, clipsDir: 'C:\\Users\\me\\Videos\\GCC', recentClips: [{ file: 'clip1.mp4', game: 'Marvel Rivals', session: 'ranked night', at: '2026-10-16T18:20:00Z' }] }, clock.t)
    expect(f).toEqual({
      version: 1,
      updatedAt: '2026-10-16T18:00:00.000Z',
      game: { name: 'Marvel Rivals', exe: 'Marvel-Win64-Shipping.exe', running: true },
      profile: 'Competitive',
      streamer: false,
      capture: true,
      clipsDir: 'C:\\Users\\me\\Videos\\GCC',
      recentClips: [{ file: 'clip1.mp4', at: '2026-10-16T18:20:00.000Z', game: 'Marvel Rivals', session: 'ranked night' }]
    })
  })

  it('leaves out what GCC does not know, and says game null when nothing runs', () => {
    expect(buildBridge({ game: null }, clock.t)).toEqual({ version: 1, updatedAt: '2026-10-16T18:00:00.000Z', game: null })
  })

  it('refuses what the contract forbids, with a sentence', () => {
    expect(() => buildBridge({ game: { name: '', exe: 'a.exe', running: true } }, 0)).toThrow(/game.name/)
    expect(() => buildBridge({ game: null, clipsDir: 'relative\\dir' }, 0)).toThrow(/absolute/)
    expect(() => buildBridge({ game: null, recentClips: [{ file: 'C:\\x\\a.mp4', at: '2026-10-16T18:00:00Z' }] }, 0)).toThrow(/name, not a path/)
    expect(() => buildBridge({ game: null, recentClips: [{ file: 'a.mp4', at: 'yesterday' }] }, 0)).toThrow(/not a time/)
  })

  it('keeps the newest 50 clips and stays under 64 KB', () => {
    const clips = Array.from({ length: 80 }, (_, i) => ({ file: `c${i}.mp4`, at: '2026-10-16T18:00:00Z' }))
    const f = buildBridge({ game: null, recentClips: clips }, 0)
    expect(f.recentClips).toHaveLength(50)
    expect(f.recentClips?.[0]?.file).toBe('c30.mp4')
    expect(f.recentClips?.[49]?.file).toBe('c79.mp4')
    const fat = { game: { name: 'x'.repeat(120), exe: 'y'.repeat(260), running: true }, recentClips: Array.from({ length: 50 }, (_, i) => ({ file: 'f'.repeat(250) + i, game: 'g'.repeat(120), session: 's'.repeat(120), at: '2026-10-16T18:00:00Z' })) }
    const bytes = Buffer.byteLength(JSON.stringify(buildBridge(fat, 0)))
    expect(bytes).toBeLessThan(MAX_BRIDGE_BYTES)
  })

  it('the signature ignores the time only', () => {
    const a = buildBridge(RUNNING, 1000)
    const b = buildBridge(RUNNING, 999999)
    expect(signature(a)).toBe(signature(b))
    expect(signature(a)).not.toBe(signature(buildBridge({ game: null }, 1000)))
    expect(isActive(a)).toBe(true);
    expect(isActive(buildBridge({ game: null, streamer: true }, 1))).toBe(true)
    expect(isActive(buildBridge({ game: null }, 1))).toBe(false)
  })
})

describe('when it is written', () => {
  it('writes the profile (the active scene name) when it changes while a game runs', () => {
    input = RUNNING
    writer.refresh()
    expect(read()['profile']).toBeUndefined()
    clock.advance(MIN_WRITE_GAP_MS)
    input = { ...RUNNING, profile: 'Competitive' }
    writer.refresh()
    expect(read()['profile']).toBe('Competitive')
    clock.advance(MIN_WRITE_GAP_MS)
    input = { ...RUNNING, profile: null }
    writer.refresh()
    expect(read()['profile']).toBeUndefined()
  })

  it('writes nothing while nothing has ever run', () => {
    writer.refresh()
    clock.advance(5 * 60_000)
    expect(fs.existsSync(file)).toBe(false)
  })

  it('writes when a game starts, atomically (no temp file is left)', () => {
    input = RUNNING
    writer.refresh()
    expect(read()).toMatchObject({ version: 1, game: { name: 'Marvel Rivals', running: true } })
    expect(fs.readdirSync(dir)).toEqual([BRIDGE_FILE])
  })

  it('does not write again for the same words, but refreshes the time every 30 s while a game runs', () => {
    input = RUNNING
    writer.refresh()
    const first = read()['updatedAt']
    clock.advance(10_000)
    writer.refresh()
    expect(read()['updatedAt']).toBe(first)
    clock.advance(REFRESH_MS)
    expect(read()['updatedAt']).not.toBe(first)
    // Always fresher than Vex's 2 minute limit across several refreshes.
    for (let i = 0; i < 6; i++) {
      clock.advance(REFRESH_MS)
      expect(clock.t - Date.parse(read()['updatedAt'] as string)).toBeLessThan(2 * 60_000)
    }
  })

  it('says so once when the game ends, then stops writing', () => {
    input = RUNNING
    writer.refresh()
    clock.advance(20_000)
    input = { game: null }
    writer.refresh()
    expect(read()['game']).toBe(null)
    const at = read()['updatedAt']
    clock.advance(10 * 60_000)
    expect(read()['updatedAt']).toBe(at)
    expect(clock.timers).toEqual([])
  })

  it('a change inside the same second is written when the second is up, not lost', () => {
    input = RUNNING
    writer.refresh()
    input = { game: { name: 'Other', exe: 'other.exe', running: true } }
    writer.refresh()
    expect((read()['game'] as { name: string }).name).toBe('Marvel Rivals')
    clock.advance(MIN_WRITE_GAP_MS)
    expect((read()['game'] as { name: string }).name).toBe('Other')
  })

  it('a streamer flag on its own keeps the file fresh and ends with a final write', () => {
    input = { game: null, streamer: true }
    writer.refresh()
    clock.advance(REFRESH_MS + 1)
    expect(read()['streamer']).toBe(true)
    input = { game: null, streamer: false }
    writer.refresh()
    clock.advance(MIN_WRITE_GAP_MS)       // a change right after a write waits out the second
    expect(read()['streamer']).toBe(false)
  })

  it('stop() writes the last word at once even inside the second, and nothing after', () => {
    input = RUNNING
    writer.refresh()
    input = { game: null }
    writer.stop()
    expect(read()['game']).toBe(null)
    input = RUNNING
    writer.refresh()
    expect(read()['game']).toBe(null)
  })
})

describe('trouble', () => {
  it('a write that fails is reported, not swallowed, and tried again at the next change', () => {
    const bad = new VexBridgeWriter({
      filePath: path.join(dir, 'missing', 'deeper', BRIDGE_FILE),
      now: clock.now,
      read: () => input,
      reportError: (m) => errors.push(m),
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      write: () => {
        throw new Error('disk full')
      }
    })
    input = RUNNING
    bad.refresh()
    expect(errors.join('\n')).toMatch(/could not write.*disk full/)
    errors.length = 0
    bad.refresh()                       // still not recorded as written: it tries again
    expect(errors).toHaveLength(1)
    bad.stop()
  })

  it('an input the contract refuses is reported and writes nothing', () => {
    input = { game: { name: '', exe: 'a.exe', running: true } }
    writer.refresh()
    expect(errors.join('\n')).toMatch(/Vex link: Vex bridge: game.name/)
    expect(fs.existsSync(file)).toBe(false)
  })

  it('never touches anything but its own file: the folder holds only the bridge file', () => {
    input = RUNNING
    writer.refresh()
    clock.advance(3 * REFRESH_MS)
    input = { game: null }
    writer.refresh()
    expect(fs.readdirSync(dir)).toEqual([BRIDGE_FILE])
  })
})
