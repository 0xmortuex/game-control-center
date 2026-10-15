/**
 * A PresentMon that prints nothing: what the helper records (process, time to first byte, ETW
 * sessions, other PresentMon programs) and the words of the verdict for running vs exited.
 */
import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { PresentMonCapture, type CaptureChild } from '../src/helper/fps-capture'
import { HelperHandlers } from '../src/helper/handlers'
import type { HelperEvent } from '../src/main/helper/protocol'
import { noFramesVerdict, shapeTestResult } from '../src/main/overlay/fps-diag'
import { EMPTY_CAPTURE_STATS, type FpsTestRaw } from '../src/shared/fps-diag'

class FakeChild extends EventEmitter implements CaptureChild {
  stdout = new PassThrough()
  stderr = new PassThrough()
  pid = 5176
  kill(): boolean {
    setImmediate(() => this.finish(null))
    return true
  }
  finish(code: number | null, signal: string | null = null): void {
    this.stdout.end()
    this.stderr.end()
    this.emit('exit', code, signal)
    this.emit('close', code, signal)
  }
}
const settle = (ms = 20): Promise<void> => new Promise((r) => setTimeout(r, ms))

describe('capture process facts', () => {
  it('reports the PID, running state, time to first byte and a bounded stderr in the log and the stats', async () => {
    const child = new FakeChild()
    const logs: string[] = []
    let t = 1000
    const cap = new PresentMonCapture(child, { target: 'Game.exe', targetPid: 1, sink: { frames: () => undefined, stats: () => undefined, log: (l) => logs.push(l), exit: () => undefined }, now: () => t })
    child.emit('spawn')
    expect(cap.stats().process).toMatchObject({ pid: 5176, alive: true, firstByteMs: null })
    t = 1250
    child.stdout.write('some preamble\n')
    await settle()
    expect(logs).toContain('PresentMon process started: PID 5176')
    expect(logs.some((l) => /first output arrived 250 ms after it was started/.test(l))).toBe(true)
    expect(cap.stats().process?.firstByteMs).toBe(250)
    child.finish(3, 'SIGTERM')
    await cap.done
    expect(cap.stats().process).toMatchObject({ alive: false, exitCode: 3, signal: 'SIGTERM' })
    expect(logs.some((l) => /exited on its own, exit code 3, signal SIGTERM/.test(l))).toBe(true)
  })
})

describe('no-output verdict wording', () => {
  const base = { exe: 'Game.exe', sinceStartMs: 20_000 }
  it('a running PresentMon with no rows says Windows delivered no present events yet', () => {
    const v = noFramesVerdict({ ...base, stats: { ...EMPTY_CAPTURE_STATS, process: { pid: 5176, alive: true, exitCode: null, signal: null, firstByteMs: null, ageMs: 20_000 } } })
    expect(v.reason.long).toMatch(/PresentMon is running \(PID 5176\) but Windows delivered no present events yet/)
    expect(v.reason.long).not.toMatch(/has not reported/)
    expect(v.details).toContain('PresentMon process: running (PID 5176)')
    expect(v.details).toContain('First output from PresentMon: none yet')
    expect(v.reason.stage).toBe('no-rows')
  })

  it('an exited PresentMon is said to have exited, with the code', () => {
    const v = noFramesVerdict({ ...base, stats: { ...EMPTY_CAPTURE_STATS, process: { pid: 5176, alive: false, exitCode: 1, signal: null, firstByteMs: null, ageMs: 20_000 } } })
    expect(v.reason.long).toMatch(/PresentMon exited \(exit code 1\) after 20 s/)
    expect(v.reason.stage).toBe('exited')
  })

  it('the test result for a silent running PresentMon uses the same words', () => {
    const raw: FpsTestRaw = {
      exe: 'Game.exe',
      targetPid: 1,
      seconds: 5,
      spawned: true,
      startError: null,
      endedEarly: false,
      exitCode: null,
      stderr: [],
      preamble: [],
      stats: { ...EMPTY_CAPTURE_STATS, process: { pid: 9, alive: true, exitCode: null, signal: null, firstByteMs: null, ageMs: 5000 } },
      avgFps: null
    }
    const r = shapeTestResult(raw, true)
    expect(r.verdict).toBe('no-rows')
    expect(r.summary).toMatch(/was running \(PID 9\) for 5 s but Windows delivered no present events.*first output never/)
  })
})

describe('the helper looks at the trace sessions when PresentMon stays silent', () => {
  function make(logman: () => Promise<string>, others: { name: string; pid: number }[] = []) {
    const events: HelperEvent[] = []
    const children: FakeChild[] = []
    const h = new HelperHandlers({
      zapretDir: 'C:\\z',
      winwsSha256: '',
      elevated: true,
      emit: (e) => events.push(e),
      presentMon: { sourceFile: 'C:\\a\\PresentMon.exe', prepare: () => Promise.resolve('C:\\h\\PresentMon-2.6.0-b2a706bc6ad4.exe') },
      fpsHooks: {
        listProcesses: () => Promise.resolve([{ name: 'Game.exe', pid: 4242 }, ...others]),
        spawn: () => {
          const c = new FakeChild()
          children.push(c)
          queueMicrotask(() => c.emit('spawn'))
          return c as unknown as ChildProcess
        },
        logman,
        noOutputMs: 30,
        testMs: 80
      }
    })
    const logs = (): string[] => events.filter((e): e is Extract<HelperEvent, { type: 'fps.log' }> => e.type === 'fps.log').map((e) => e.line)
    return { h, children, logs }
  }

  it('live capture: after the wait it logs the process, the ETW sessions that mention PresentMon and other PresentMon programs', async () => {
    const out = ['Data Collector Set   Type   Status', '-----', 'NT Kernel Logger   Trace   Running', 'GameControlCenter   Trace   Running', 'PresentMon_old   Trace   Running', 'The command completed successfully.'].join('\r\n')
    const t = make(() => Promise.resolve(out), [{ name: 'PresentMon-1.10.exe', pid: 600 }])
    await t.h.handle({ type: 'fps.start', pid: 4242 })
    await settle(150)
    const all = t.logs().join('\n')
    expect(all).toMatch(/no output from PresentMon yet: process running \(PID 5176\)/)
    expect(all).toMatch(/ETW trace sessions \(logman query -ets\): 3 running; mentioning PresentMon\/GameControlCenter: GameControlCenter {3}Trace {3}Running \| PresentMon_old/)
    expect(all).toMatch(/other PresentMon programs running: PresentMon-1\.10\.exe \(PID 600\)/)
    t.h.stopFps()
    await settle()
  })

  it('does not look when rows have arrived', async () => {
    const t = make(() => Promise.reject(new Error('must not be called')))
    await t.h.handle({ type: 'fps.start', pid: 4242 })
    t.children[0]?.stdout.write('Application,ProcessID,SwapChainAddress,FrameTime\nGame.exe,4242,0x1,10\n')
    await settle(150)
    expect(t.logs().join('\n')).not.toMatch(/no output from PresentMon yet/)
    t.h.stopFps()
    await settle()
  })

  it('a failing logman is logged, not swallowed', async () => {
    const t = make(() => Promise.reject(new Error('logman.exe failed: Access is denied')))
    await t.h.handle({ type: 'fps.start', pid: 4242 })
    await settle(150)
    expect(t.logs().join('\n')).toMatch(/could not list the ETW trace sessions: logman\.exe failed: Access is denied/)
    t.h.stopFps()
    await settle()
  })
})
