import { describe, expect, it } from 'vitest'
import { groupByName, parseCsvLine, parseTasklistCsv } from '../src/main/processes/list'
import { diffWatched, matchWatched, ProcessWatcher, type Scheduler, type WatchEvent } from '../src/main/processes/watcher'
import type { ProcessInfo } from '../src/main/processes/list'

describe('tasklist parsing', () => {
  it('parses CSV lines with quotes and commas', () => {
    expect(parseCsvLine('"a","b,c","d ""e"""')).toEqual(['a', 'b,c', 'd "e"'])
  })

  it('parses tasklist /fo csv /nh output', () => {
    const text = '"System Idle Process","0","Services","0","8 K"\r\n"Discord.exe","1234","Console","1","120,000 K"\r\n\r\n'
    expect(parseTasklistCsv(text)).toEqual([
      { name: 'System Idle Process', pid: 0 },
      { name: 'Discord.exe', pid: 1234 }
    ])
  })

  it('throws on lines it does not understand', () => {
    expect(() => parseTasklistCsv('INFO: No tasks are running')).toThrow(/unexpected tasklist line/)
  })

  it('groups by exe name case-insensitively', () => {
    const g = groupByName([
      { name: 'Discord.exe', pid: 1 },
      { name: 'discord.exe', pid: 2 },
      { name: 'Steam.exe', pid: 3 }
    ])
    expect(g).toEqual([
      { name: 'Discord.exe', pids: [1, 2] },
      { name: 'Steam.exe', pids: [3] }
    ])
  })
})

const watched = new Map([['robloxplayerbeta.exe', 'RobloxPlayerBeta.exe']])
const p = (name: string, pid: number): ProcessInfo => ({ name, pid })

describe('diffWatched', () => {
  it('reports already-running games as started on the first look', () => {
    expect(diffWatched(null, [p('RobloxPlayerBeta.exe', 10)], watched)).toEqual([{ type: 'started', exe: 'RobloxPlayerBeta.exe', pids: [10] }])
  })

  it('reports a start once, not for every extra process', () => {
    const prev = [p('RobloxPlayerBeta.exe', 10)]
    const next = [p('RobloxPlayerBeta.exe', 10), p('robloxplayerbeta.exe', 11)]
    expect(diffWatched(prev, next, watched)).toEqual([])
  })

  it('reports exit only when the last process is gone', () => {
    const a = [p('RobloxPlayerBeta.exe', 10), p('RobloxPlayerBeta.exe', 11)]
    const b = [p('RobloxPlayerBeta.exe', 11)]
    expect(diffWatched(a, b, watched)).toEqual([])
    expect(diffWatched(b, [], watched)).toEqual([{ type: 'exited', exe: 'RobloxPlayerBeta.exe', pids: [11] }])
  })

  it('ignores unwatched processes', () => {
    expect(matchWatched([p('notepad.exe', 5)], watched).size).toBe(0)
  })
})

class ManualScheduler implements Scheduler {
  fn: (() => void) | null = null
  setInterval(fn: () => void): unknown {
    this.fn = fn
    return 1
  }
  clearInterval(): void {
    this.fn = null
  }
}

describe('ProcessWatcher', () => {
  it('turns successive snapshots into start/exit events', async () => {
    const snapshots: ProcessInfo[][] = [[p('explorer.exe', 1)], [p('explorer.exe', 1), p('RobloxPlayerBeta.exe', 20)], [p('explorer.exe', 1)]]
    let i = 0
    const events: WatchEvent[] = []
    const w = new ProcessWatcher({
      list: async () => snapshots[i++] ?? [],
      intervalMs: 1000,
      scheduler: new ManualScheduler(),
      onEvent: (e) => events.push(e),
      onError: (e) => {
        throw e
      }
    })
    w.setWatched(['RobloxPlayerBeta.exe'])
    await w.tick()
    await w.tick()
    expect(w.running().get('RobloxPlayerBeta.exe')).toEqual([20])
    await w.tick()
    expect(events).toEqual([
      { type: 'started', exe: 'RobloxPlayerBeta.exe', pids: [20] },
      { type: 'exited', exe: 'RobloxPlayerBeta.exe', pids: [20] }
    ])
  })

  it('reports lister errors through onError instead of throwing', async () => {
    const errors: Error[] = []
    const w = new ProcessWatcher({
      list: async () => {
        throw new Error('tasklist failed')
      },
      intervalMs: 1000,
      scheduler: new ManualScheduler(),
      onEvent: () => undefined,
      onError: (e) => errors.push(e)
    })
    await w.tick()
    expect(errors.map((e) => e.message)).toEqual(['tasklist failed'])
  })

  it('announces a newly watched game that is already running', async () => {
    const events: WatchEvent[] = []
    const w = new ProcessWatcher({
      list: async () => [p('Game.exe', 7)],
      intervalMs: 1000,
      scheduler: new ManualScheduler(),
      onEvent: (e) => events.push(e),
      onError: (e) => {
        throw e
      }
    })
    await w.tick()
    expect(events).toEqual([])
    w.setWatched(['Game.exe'])
    expect(events).toEqual([{ type: 'started', exe: 'Game.exe', pids: [7] }])
  })

  it('start and stop use the scheduler', () => {
    const s = new ManualScheduler()
    const w = new ProcessWatcher({ list: async () => [], intervalMs: 1000, scheduler: s, onEvent: () => undefined, onError: () => undefined })
    w.start()
    expect(s.fn).not.toBeNull()
    w.stop()
    expect(s.fn).toBeNull()
  })
})
