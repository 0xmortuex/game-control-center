/**
 * The ETW trace session of a live capture: terminate leftovers in a step of its own, then start
 * under a name that did not exist, end the session on stop, sweep leftovers, restart a silent
 * capture once, and write the PresentMon lines to helper.log.
 * Every HelperHandlers here gets a fake logman: no test may run the real logman.exe, because it
 * would stop the live trace session of whatever runs on the machine.
 */
import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import type { CaptureChild } from '../src/helper/fps-capture'
import { HelperHandlers } from '../src/helper/handlers'
import type { HelperEvent } from '../src/main/helper/protocol'
import { parseOwnSessionName, presentMonCaptureArgs, uniqueSessionName } from '../src/main/overlay/presentmon'

class FakeChild extends EventEmitter implements CaptureChild {
  stdout = new PassThrough()
  stderr = new PassThrough()
  pid = 5176
  kill(): boolean {
    setImmediate(() => {
      this.stdout.end()
      this.stderr.end()
      this.emit('exit', null, null)
      this.emit('close', null, null)
    })
    return true
  }
}
const settle = (ms = 20): Promise<void> => new Promise((r) => setTimeout(r, ms))

function make(opts: { noOutputMs?: number; listing?: string; pidAlive?: (pid: number) => boolean; gameGoneAfterFirstList?: boolean } = {}) {
  const calls: string[] = []
  const events: HelperEvent[] = []
  const hostLog: string[] = []
  const children: FakeChild[] = []
  let lists = 0
  const h = new HelperHandlers({
    zapretDir: 'C:\\z',
    winwsSha256: '',
    elevated: true,
    emit: (e) => events.push(e),
    log: (l) => hostLog.push(l),
    presentMon: { sourceFile: 'C:\\a\\PresentMon.exe', prepare: () => Promise.resolve('C:\\h\\PresentMon-2.6.0-b2a706bc6ad4.exe') },
    fpsHooks: {
      listProcesses: () => {
        lists++
        return Promise.resolve(opts.gameGoneAfterFirstList && lists > 1 ? [] : [{ name: 'Game.exe', pid: 4242 }])
      },
      spawn: (_file, args) => {
        calls.push(`spawn ${args.at(-1)}`)
        const c = new FakeChild()
        children.push(c)
        queueMicrotask(() => c.emit('spawn'))
        return c as unknown as ChildProcess
      },
      logman: (args) => {
        calls.push(`logman ${(args ?? []).join(' ')}`)
        return Promise.resolve(args?.[0] === 'query' ? (opts.listing ?? '') : 'The command completed successfully.')
      },
      pidAlive: opts.pidAlive ?? (() => false),
      ...(opts.noOutputMs !== undefined ? { noOutputMs: opts.noOutputMs } : { noOutputMs: 60_000 })
    }
  })
  const fpsLogs = (): string[] => events.filter((e): e is Extract<HelperEvent, { type: 'fps.log' }> => e.type === 'fps.log').map((e) => e.line)
  return { h, calls, events, hostLog, children, fpsLogs }
}

describe('session names', () => {
  it('unique names are valid PresentMon names and are told apart from foreign sessions', () => {
    const n = uniqueSessionName('GameControlCenter', 5420, 3)
    expect(n).toBe('GameControlCenter_5420_3')
    expect(() => presentMonCaptureArgs(n)).not.toThrow()
    expect(parseOwnSessionName(n)).toEqual({ name: n, helperPid: 5420 })
    expect(parseOwnSessionName('GameControlCenter')).toEqual({ name: 'GameControlCenter', helperPid: null })
    expect(parseOwnSessionName('GameControlCenterTest_7_1')?.helperPid).toBe(7)
    for (const foreign of ['PresentMon', 'NT Kernel Logger', 'GameControlCenterEvil', 'GameControlCenter_1', 'xGameControlCenter', 'GameControlCenter_a_b']) {
      expect(parseOwnSessionName(foreign)).toBeNull()
    }
  })
})

describe('live capture session lifecycle', () => {
  it('ends the legacy sessions BEFORE spawning, uses a fresh name per start and ends each session on stop', async () => {
    const t = make()
    await t.h.handle({ type: 'fps.start', pid: 4242 })
    const pid = process.pid
    expect(t.calls).toEqual([
      'logman stop GameControlCenter -ets',
      'logman stop GameControlCenterTest -ets',
      `spawn GameControlCenter_${pid}_1`
    ])
    t.h.stopFps()
    await settle(50)
    expect(t.calls.at(-1)).toBe(`logman stop GameControlCenter_${pid}_1 -ets`)
    await t.h.handle({ type: 'fps.start', pid: 4242 })
    const spawns = t.calls.filter((c) => c.startsWith('spawn '))
    expect(spawns).toEqual([`spawn GameControlCenter_${pid}_1`, `spawn GameControlCenter_${pid}_2`])
    // The legacy names were ended once, not before every start.
    expect(t.calls.filter((c) => c === 'logman stop GameControlCenter -ets')).toHaveLength(1)
    // And the second start came after the first session was ended.
    expect(t.calls.indexOf(`logman stop GameControlCenter_${pid}_1 -ets`)).toBeLessThan(t.calls.indexOf(`spawn GameControlCenter_${pid}_2`))
    await t.h.stopAllFps()
    expect(t.calls.at(-1)).toBe(`logman stop GameControlCenter_${pid}_2 -ets`)
  })

  it('a capture that exits on its own has its session ended too', async () => {
    const t = make()
    await t.h.handle({ type: 'fps.start', pid: 4242 })
    t.children[0]?.kill()
    await settle(900)
    expect(t.calls).toContain(`logman stop GameControlCenter_${process.pid}_1 -ets`)
  })

  it('logs logman results and does not raise when stopping a session fails', async () => {
    const t = make()
    const failing = new HelperHandlers({
      zapretDir: 'C:\\z',
      winwsSha256: '',
      elevated: true,
      emit: (e) => t.events.push(e),
      presentMon: { sourceFile: 'C:\\a\\PresentMon.exe', prepare: () => Promise.resolve('C:\\h\\PresentMon-2.6.0.exe') },
      fpsHooks: {
        listProcesses: () => Promise.resolve([{ name: 'Game.exe', pid: 4242 }]),
        spawn: () => new FakeChild() as unknown as ChildProcess,
        logman: () => Promise.reject(new Error('logman.exe failed: Access is denied'))
      }
    })
    await failing.handle({ type: 'fps.start', pid: 4242 })
    expect(t.fpsLogs().join('\n')).toMatch(/trace session GameControlCenter: logman\.exe failed: Access is denied/)
    await failing.stopAllFps()
  })
})

describe('sweep', () => {
  const listing = [
    'Data Collector Set   Type   Status',
    'NT Kernel Logger   Trace   Running',
    'GameControlCenter   Trace   Running',
    'GameControlCenterTest_99999_1   Trace   Running',
    'GameControlCenter_4000_7   Trace   Running',
    `GameControlCenter_${process.pid}_1   Trace   Running`,
    'GameControlCenterEvil   Trace   Running',
    'PresentMon_old   Trace   Running'
  ].join('\r\n')

  it('ends only own sessions of helpers that are gone and leaves everything else alone', async () => {
    const t = make({ listing, pidAlive: (p) => p === 4000 })
    const n = await t.h.sweepSessions()
    expect(n).toBe(3)
    const stops = t.calls.filter((c) => c.startsWith('logman stop '))
    expect(stops).toEqual([
      'logman stop GameControlCenter -ets',
      'logman stop GameControlCenterTest_99999_1 -ets',
      // A session named for THIS helper's PID that this helper does not track is a leftover of an earlier helper with the same PID.
      `logman stop GameControlCenter_${process.pid}_1 -ets`
    ])
    expect(t.fpsLogs().join('\n')).toMatch(/session sweep: ending 3 of 3 leftover/)
  })

  it('never stops a session this helper started', async () => {
    const own = `GameControlCenter_${process.pid}_1`
    const t = make({ pidAlive: () => false, listing: `${own}   Trace   Running` })
    await t.h.handle({ type: 'fps.start', pid: 4242 })
    // The listing shows the session the running capture owns: the sweep must not end it.
    await expect(t.h.sweepSessions()).resolves.toBe(0)
    expect(t.calls).not.toContain(`logman stop ${own} -ets`)
    await t.h.stopAllFps()
  })

  it('a listing that fails is logged, not raised', async () => {
    const events: HelperEvent[] = []
    const h = new HelperHandlers({
      zapretDir: 'C:\\z',
      winwsSha256: '',
      elevated: true,
      emit: (e) => events.push(e),
      fpsHooks: { logman: () => Promise.reject(new Error('logman.exe failed: Access is denied')) }
    })
    await expect(h.sweepSessions()).resolves.toBe(0)
    expect(JSON.stringify(events)).toMatch(/could not list the ETW trace sessions/)
  })
})

describe('a silent capture', () => {
  it('is restarted once under a fresh session name and never a third time', async () => {
    const t = make({ noOutputMs: 30 })
    await t.h.handle({ type: 'fps.start', pid: 4242 })
    await settle(400)
    const spawns = t.calls.filter((c) => c.startsWith('spawn '))
    expect(spawns).toEqual([`spawn GameControlCenter_${process.pid}_1`, `spawn GameControlCenter_${process.pid}_2`])
    // The first session was ended before the second PresentMon was spawned.
    expect(t.calls.indexOf(`logman stop GameControlCenter_${process.pid}_1 -ets`)).toBeLessThan(t.calls.indexOf(spawns[1] as string))
    await settle(300)
    expect(t.calls.filter((c) => c.startsWith('spawn '))).toHaveLength(2)
    const logs = t.fpsLogs().join('\n')
    expect(logs).toMatch(/received nothing for 0 s while the game runs; ending its trace session and starting once more/)
    expect(logs).toMatch(/attempt 1; trace session GameControlCenter_\d+_1/)
    expect(logs).toMatch(/attempt 2; trace session GameControlCenter_\d+_2/)
    expect(logs).toMatch(/second capture is silent too; not starting a third/)
    // The replaced capture did not report an exit to the app.
    expect(t.events.some((e) => e.type === 'fps.exit')).toBe(false)
    await t.h.stopAllFps()
  })

  it('is not restarted when the game is gone', async () => {
    const t = make({ noOutputMs: 30, gameGoneAfterFirstList: true })
    await t.h.handle({ type: 'fps.start', pid: 4242 })
    await settle(300)
    expect(t.calls.filter((c) => c.startsWith('spawn '))).toHaveLength(1)
    expect(t.fpsLogs().join('\n')).toMatch(/not restarting the silent capture: Game\.exe \(PID 4242\) is no longer running/)
    await t.h.stopAllFps()
  })

  it('is not restarted when rows arrive', async () => {
    const t = make({ noOutputMs: 60 })
    await t.h.handle({ type: 'fps.start', pid: 4242 })
    t.children[0]?.stdout.write('Application,ProcessID,SwapChainAddress,FrameTime\nGame.exe,4242,0x1,10\n')
    await settle(250)
    expect(t.calls.filter((c) => c.startsWith('spawn '))).toHaveLength(1)
    await t.h.stopAllFps()
  })
})

describe('helper.log', () => {
  it('gets the PresentMon stderr lines and the session lines, not only the in-memory capture log', async () => {
    const t = make()
    await t.h.handle({ type: 'fps.start', pid: 4242 })
    t.children[0]?.stderr.write('error: failed to start trace session: 5\n')
    await settle(60)
    expect(t.hostLog).toContain('fps: PresentMon stderr: error: failed to start trace session: 5')
    expect(t.hostLog.some((l) => /^fps: helper: starting PresentMon-2\.6\.0-b2a706bc6ad4\.exe .*trace session GameControlCenter_\d+_1/.test(l))).toBe(true)
    expect(t.hostLog.some((l) => /^fps: helper: trace session GameControlCenter ended \(logman stop -ets, exit code 0\)/.test(l))).toBe(true)
    await t.h.stopAllFps()
  })
})
