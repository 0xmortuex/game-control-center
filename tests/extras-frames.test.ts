/**
 * Frame-time statistics, the per-game collector, the sessions.json version 2 migration and the
 * CSV columns for the session summary.
 */
import { describe, expect, it } from 'vitest'
import { FrameAccumulator, FrameCollector, MIN_SUMMARY_FRAMES } from '../src/main/extras/frames'
import { SESSIONS_SPEC } from '../src/main/sessions/service'
import { SessionTracker, recoverSessions } from '../src/main/sessions/tracker'
import { parseVersioned } from '../src/main/versioned-store'
import { averageFps, countSpikes, lowFps, windowStats } from '../src/shared/frame-stats'
import { emptyApplied, sessionSchema, type SessionRecord } from '../src/shared/sessions'
import { CSV_HEADER, sessionsToCsv } from '../src/shared/sessions-logic'

/** n frames of 10 ms (100 FPS) with `slow` frames of `slowMs` spread evenly. */
function frames(n: number, slow = 0, slowMs = 50): number[] {
  const out = Array.from({ length: n }, () => 10)
  for (let i = 0; i < slow; i++) out[Math.floor(((i + 0.5) * n) / slow)] = slowMs
  return out
}

describe('frame statistics', () => {
  it('average and lows come from frame times', () => {
    expect(averageFps([10, 10, 10, 10])).toBeCloseTo(100)
    expect(averageFps([])).toBeNull()
    expect(lowFps(frames(1000, 10, 50), 0.01)).toBeCloseTo(20) // the slowest 1% are all 50 ms
    expect(lowFps([], 0.01)).toBeNull()
  })

  it('gives the lows only from enough frames', () => {
    const few = windowStats(frames(50))
    expect(few.low1Fps).toBeNull()
    expect(few.low01Fps).toBeNull()
    const some = windowStats(frames(500))
    expect(some.low1Fps).not.toBeNull()
    expect(some.low01Fps).toBeNull()
    expect(windowStats(frames(1200)).low01Fps).not.toBeNull()
  })

  it('counts a spike as over 3 times the recent average and over 20 ms', () => {
    expect(countSpikes(frames(300, 3, 80))).toBe(3)
    // 18 ms against a 5 ms average is more than 3x but not over 20 ms.
    expect(countSpikes([...Array.from({ length: 100 }, () => 5), 18])).toBe(0)
    // a game that is slow all the time (60 ms frames) has no spikes.
    expect(countSpikes(Array.from({ length: 300 }, () => 60))).toBe(0)
  })
})

describe('the accumulator', () => {
  it('matches the exact numbers within the histogram resolution', () => {
    const acc = new FrameAccumulator()
    const list = frames(2000, 20, 50)
    for (const ms of list) acc.add(ms)
    expect(acc.count).toBe(2000)
    expect(acc.low(0.01)).toBeCloseTo(lowFps(list, 0.01) as number, 0)
    expect(acc.low(0.001)).toBeCloseTo(lowFps(list, 0.001) as number, 0)
    expect(acc.maxMs).toBe(50)
    expect(acc.spikes).toBe(20)
  })

  it('handles frames over 500 ms without losing them', () => {
    const acc = new FrameAccumulator()
    for (const ms of frames(1000)) acc.add(ms)
    acc.add(900)
    expect(acc.maxMs).toBe(900)
    expect(acc.low(0.0005)).toBeCloseTo(1000 / 900, 3)
  })

  it('ignores impossible frame times', () => {
    const acc = new FrameAccumulator()
    for (const ms of [0, -3, Number.NaN, Number.POSITIVE_INFINITY, 100_000, 8]) acc.add(ms)
    expect(acc.count).toBe(1)
  })
})

describe('the collector', () => {
  const batch = (pid: number, swapChain: string, list: number[]) => ({ pid, swapChain, frametimesMs: list })

  it('summarises the game\'s own swap chain, not a launcher\'s', () => {
    const c = new FrameCollector()
    c.begin('Game.exe')
    c.onFrames('game.exe', [batch(1, 'a', frames(1500, 15, 40)), batch(2, 'launcher', frames(60, 0))])
    c.onSensors(['GAME.exe'], 40, 80)
    c.onSensors(['GAME.exe'], 60, null)
    const s = c.take('game.EXE')
    expect(s).toMatchObject({ frames: 1500, spikes: 15, maxFrametimeMs: 40, avgCpuLoad: 50, avgGpuLoad: 80 })
    expect(s?.avgFps).toBeGreaterThan(90)
    expect(s?.low1Fps).not.toBeNull()
    expect(s?.low01Fps).not.toBeNull()
    expect(c.take('game.exe')).toBeNull() // forgotten after take
  })

  it('has no summary when there were too few frames (no capture)', () => {
    const c = new FrameCollector()
    c.begin('game.exe')
    c.onFrames('game.exe', [batch(1, 'a', frames(MIN_SUMMARY_FRAMES - 1))])
    expect(c.take('game.exe')).toBeNull()
    expect(c.take('never-seen.exe')).toBeNull()
  })

  it('leaves the lows empty under 100 frames', () => {
    const c = new FrameCollector()
    c.begin('g.exe')
    c.onFrames('g.exe', [batch(1, 'a', frames(60))])
    expect(c.take('g.exe')).toMatchObject({ frames: 60, low1Fps: null, low01Fps: null, avgCpuLoad: null, avgGpuLoad: null })
  })

  it('a new start of the same program forgets the earlier run', () => {
    const c = new FrameCollector()
    c.onFrames('g.exe', [batch(1, 'a', frames(500))])
    c.begin('g.exe')
    expect(c.take('g.exe')).toBeNull()
  })

  it('hands the graph only the frames since it last asked', () => {
    const c = new FrameCollector()
    c.begin('g.exe')
    c.onFrames('g.exe', [batch(1, 'a', [10, 11, 12])])
    expect(c.drainRecent(['g.exe'])).toEqual([10, 11, 12])
    expect(c.drainRecent(['g.exe'])).toEqual([])
    c.onFrames('g.exe', [batch(1, 'a', [9])])
    expect(c.drainRecent(['g.exe'])).toEqual([9])
  })
})

describe('sessions.json version 2', () => {
  const v1 = {
    version: 1,
    sessions: [
      {
        id: 's-1',
        gameId: 'cs2',
        gameName: 'Counter-Strike 2',
        exe: 'cs2.exe',
        startedAt: '2026-10-13T18:00:00.000Z',
        endedAt: '2026-10-13T19:00:00.000Z',
        durationMs: 3_600_000,
        applied: emptyApplied(),
        restore: 'clean',
        endReason: 'game-exited',
        problems: [],
        notes: [],
        clockWarning: false
      }
    ],
    active: []
  }

  it('upgrades a version 1 file: every old session gets summary null', () => {
    const { file, migratedFrom } = parseVersioned(SESSIONS_SPEC, v1)
    expect(migratedFrom).toBe(1)
    expect(file.version).toBe(4) // 2 added the summary, 3 the bottleneck verdict, 4 the lag detective's switches
    expect(file.sessions[0]?.summary).toBeNull()
    expect(file.sessions[0]?.gameName).toBe('Counter-Strike 2')
  })

  it('a version 2 file with a summary is upgraded to 3 and gains an empty bottleneck verdict', () => {
    const summary = { frames: 1000, avgFps: 144.2, low1Fps: 90.1, low01Fps: null, spikes: 4, maxFrametimeMs: 61.5, avgCpuLoad: 31, avgGpuLoad: 77 }
    const v2 = { ...v1, version: 2, sessions: [{ ...v1.sessions[0], summary }] }
    const { file, migratedFrom } = parseVersioned(SESSIONS_SPEC, v2)
    expect(migratedFrom).toBe(2)
    expect(file.sessions[0]?.summary).toEqual({ ...summary, bottleneck: null })
  })

  it('refuses a version 2 session without the summary key', () => {
    expect(() => parseVersioned(SESSIONS_SPEC, { ...v1, version: 2 })).toThrow()
  })

  it('the tracker stores the summary on the record; a recovered session has none', () => {
    let now = Date.parse('2026-10-13T18:00:00.000Z')
    const t = new SessionTracker({ now: () => now, newId: () => 's-0' })
    t.start({ gameId: 'cs2', gameName: 'CS2', exe: 'cs2.exe' })
    now += 60_000
    const summary = { frames: 100, avgFps: 100, low1Fps: 80, low01Fps: null, spikes: 0, maxFrametimeMs: 12, avgCpuLoad: null, avgGpuLoad: null }
    const rec = t.end('cs2', 'game-exited', [], undefined, [], summary)
    expect(rec?.summary).toEqual(summary)
    expect(sessionSchema.safeParse(rec).success).toBe(true)
    t.start({ gameId: 'cs2', gameName: 'CS2', exe: 'cs2.exe' })
    const [rec2] = recoverSessions(t.list(), [], [])
    expect(rec2?.summary).toBeNull()
  })
})

describe('the CSV', () => {
  const base: SessionRecord = {
    id: 's-1',
    gameId: 'cs2',
    gameName: 'CS2',
    exe: 'cs2.exe',
    startedAt: '2026-10-13T18:00:00.000Z',
    endedAt: '2026-10-13T19:00:00.000Z',
    durationMs: 3_600_000,
    applied: emptyApplied(),
    restore: 'clean',
    endReason: 'game-exited',
    problems: [],
    notes: [],
    clockWarning: false,
    summary: null
  }

  it('has the summary columns, empty when there is no frame data', () => {
    const lines = sessionsToCsv([base]).replace('﻿', '').trim().split('\r\n')
    expect(lines[0]?.split(',').slice(-7)).toEqual(['Average FPS', '1% low FPS', '0.1% low FPS', 'Frame spikes', 'Longest frame (ms)', 'Average CPU load (%)', 'Average GPU load (%)'])
    expect(CSV_HEADER).toHaveLength(22)
    expect(lines[1]?.split(',').slice(-7)).toEqual(['', '', '', '', '', '', ''])
  })

  it('writes the numbers when there is a summary', () => {
    const withSummary: SessionRecord = { ...base, summary: { frames: 5000, avgFps: 143.66, low1Fps: 90.04, low01Fps: null, spikes: 3, maxFrametimeMs: 61.46, avgCpuLoad: 31.2, avgGpuLoad: 77.7 } }
    const row = sessionsToCsv([withSummary]).trim().split('\r\n')[1] ?? ''
    expect(row.split(',').slice(-7)).toEqual(['144', '90', '', '3', '61.5', '31', '78'])
  })
})
