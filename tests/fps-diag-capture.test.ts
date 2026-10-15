/**
 * PresentMon's output as the admin helper reads it: a fake child with two streams for each
 * state (no rows, other programs only, the game, an exit, a failed start), the CSV details
 * (BOM, CRLF, quoting, 1.x column names, NA), a real child process for the pipe and line
 * handling, and the helper's start / test commands with a fake PresentMon.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { PresentMonCapture, type CaptureChild, type CaptureSink } from '../src/helper/fps-capture'
import { HelperHandlers } from '../src/helper/handlers'
import type { FpsFrameStream, HelperEvent } from '../src/main/helper/protocol'
import { PresentMonParser } from '../src/main/overlay/presentmon'
import type { FpsCaptureStats } from '../src/shared/fps-diag'

// Real header of PresentMon 2.6.0 --v2_metrics (columns checked against the binary's strings).
const HEADER =
  'Application,ProcessID,SwapChainAddress,PresentRuntime,SyncInterval,PresentFlags,AllowsTearing,PresentMode,FrameType,CPUStartTime,FrameTime,CPUBusy,CPUWait,GPULatency,GPUTime,GPUBusy,GPUWait,VideoBusy,DisplayLatency,DisplayedTime'
const row = (app: string, pid: number, ms: number | 'NA', chain = '0x0000A1'): string =>
  `${app},${pid},${chain},DXGI,0,0,1,Hardware: Independent Flip,Application,1.5,${ms},3.2,0.1,5.0,10.2,10.0,0.2,0,20.1,16.7`

class FakeChild extends EventEmitter implements CaptureChild {
  stdout = new PassThrough()
  stderr = new PassThrough()
  pid = 777
  killed = false
  kill(): boolean {
    this.killed = true
    setImmediate(() => this.finish(null))
    return true
  }
  /** Output ends, then the process exits (like a real one). */
  finish(code: number | null): void {
    this.stdout.end()
    this.stderr.end()
    this.emit('exit', code)
    this.emit('close', code)
  }
  out(...lines: string[]): void {
    this.stdout.write(lines.join('\n') + '\n')
  }
  err(...lines: string[]): void {
    this.stderr.write(lines.join('\n') + '\n')
  }
}

const settle = (ms = 20): Promise<void> => new Promise((r) => setTimeout(r, ms))

function sink(): { s: CaptureSink; frames: FpsFrameStream[][]; stats: FpsCaptureStats[]; logs: string[]; exits: { code: number | null; reason: string | null }[] } {
  const frames: FpsFrameStream[][] = []
  const stats: FpsCaptureStats[] = []
  const logs: string[] = []
  const exits: { code: number | null; reason: string | null }[] = []
  return {
    frames,
    stats,
    logs,
    exits,
    s: { frames: (f) => frames.push(f), stats: (x) => stats.push(x), log: (l) => logs.push(l), exit: (code, reason) => exits.push({ code, reason }) }
  }
}

function capture(target = 'Game.exe', targetPid = 4242): { child: FakeChild; cap: PresentMonCapture; k: ReturnType<typeof sink> } {
  const child = new FakeChild()
  const k = sink()
  const cap = new PresentMonCapture(child, { target, targetPid, sink: k.s, flushMs: 10, statsMs: 10 })
  return { child, cap, k }
}

describe('the CSV as PresentMon prints it', () => {
  it('reads FrameTime, Application and ProcessID from the 2.x header, with a BOM and CRLF', () => {
    const p = new PresentMonParser()
    expect(p.feedRow('\uFEFF' + HEADER + '\r')).toBeNull()
    expect(p.hasHeader()).toBe(true)
    expect(p.frameTimeColumn()).toBe('FrameTime')
    expect(p.feedRow(row('Game.exe', 4242, 16.667) + '\r')).toEqual({ app: 'Game.exe', pid: 4242, swapChain: '0x0000A1', ms: 16.667 })
  })

  it('reads the 1.x lower-case msBetweenPresents column', () => {
    const p = new PresentMonParser()
    p.feedRow('Application,ProcessID,SwapChainAddress,Runtime,msBetweenPresents')
    expect(p.feedRow('game.exe,9,0xAA,DXGI,8.33')?.ms).toBeCloseTo(8.33)
  })

  it('keeps NA rows as rows (counted) without a frame time', () => {
    const p = new PresentMonParser()
    p.feedRow(HEADER)
    expect(p.feedRow(row('Game.exe', 4242, 'NA'))).toEqual({ app: 'Game.exe', pid: 4242, swapChain: '0x0000A1', ms: null })
    expect(p.feed(row('Game.exe', 4242, 'NA'))).toBeNull()
  })

  it('reads a quoted application name containing a comma', () => {
    const p = new PresentMonParser()
    p.feedRow(HEADER)
    expect(p.feedRow('"My, Game.exe",5,0x1,DXGI,0,0,1,x,Application,1,10,1,1,1,1,1,1,1,1,1')?.app).toBe('My, Game.exe')
  })
})

describe('a capture with fake PresentMon output', () => {
  it('no rows: header only, then the stats say 0 rows and header seen', async () => {
    const { child, cap, k } = capture()
    child.out(HEADER)
    await settle()
    const s = cap.stats()
    expect(s).toMatchObject({ rows: 0, matchedRows: 0, headerSeen: true })
    expect(s.bytes).toBe(HEADER.length + 1)
    expect(k.logs.some((l) => l.startsWith('CSV header received: 20 columns, frame time column "FrameTime"'))).toBe(true)
    cap.stop()
  })

  it('other programs only: rows are counted per program and no frame is passed on', async () => {
    const { child, cap, k } = capture()
    child.out(HEADER, row('chrome.exe', 100, 16), row('chrome.exe', 100, 17), row('Discord.exe', 200, 16.6, '0x2'))
    await settle()
    const s = cap.stats()
    expect(s.rows).toBe(3)
    expect(s.matchedRows).toBe(0)
    expect(s.apps).toEqual([
      { name: 'chrome.exe', rows: 2 },
      { name: 'Discord.exe', rows: 1 }
    ])
    expect(k.frames).toEqual([])
    cap.stop()
  })

  it('the game: frames come out, matched by name regardless of case and .exe', async () => {
    const { child, cap, k } = capture('Game.exe', 4242)
    child.out(HEADER, row('GAME.EXE', 5000, 10), row('game', 5000, 10), row('chrome.exe', 100, 16))
    await settle()
    const all = k.frames.flat()
    expect(all).toHaveLength(1)
    expect(all[0]).toEqual({ pid: 5000, swapChain: '0x0000A1', frametimesMs: [10, 10] })
    expect(cap.stats()).toMatchObject({ rows: 3, matchedRows: 2, usableFrames: 2 })
    expect(cap.averageFps()).toBeCloseTo(100)
    cap.stop()
  })

  it('a row PresentMon cannot name is the game when its PID is the one the capture was started for', async () => {
    const { child, cap, k } = capture('Game.exe', 4242)
    child.out(HEADER, row('<unknown>', 4242, 20), row('<unknown>', 999, 20))
    await settle()
    expect(k.frames.flat()).toEqual([{ pid: 4242, swapChain: '0x0000A1', frametimesMs: [20] }])
    expect(cap.stats().apps.map((a) => a.name)).toEqual(['<unknown>'])
    cap.stop()
  })

  it('the game restarting under a new PID is still followed (name match)', async () => {
    const { child, cap, k } = capture('Game.exe', 4242)
    child.out(HEADER, row('Game.exe', 4242, 10, '0xA'))
    await settle()
    child.out(row('Game.exe', 7777, 10, '0xB'))
    await settle()
    const pids = k.frames.flat().map((f) => f.pid)
    expect(pids).toEqual([4242, 7777])
    cap.stop()
  })

  it('PresentMon ending on its own is reported with exit code and its last words', async () => {
    const { child, cap, k } = capture()
    child.err('warning: PresentMon requires elevated privilege', 'error: failed to start trace session: 5')
    await settle()
    child.finish(1)
    const end = await cap.done
    expect(end).toEqual({ code: 1, error: null, onPurpose: false })
    expect(k.exits).toHaveLength(1)
    expect(k.exits[0]?.code).toBe(1)
    expect(k.exits[0]?.reason).toBe('warning: PresentMon requires elevated privilege | error: failed to start trace session: 5')
    expect(k.logs).toContain('PresentMon stderr: error: failed to start trace session: 5')
    expect(k.logs.some((l) => l.startsWith('PresentMon exited on its own, exit code 1'))).toBe(true)
  })

  it('a stop the app asked for is not reported as an exit', async () => {
    const { child, cap, k } = capture()
    child.out(HEADER, row('Game.exe', 4242, 10))
    await settle()
    expect(cap.stop()).toBe(true)
    const end = await cap.done
    expect(end.onPurpose).toBe(true)
    expect(k.exits).toEqual([])
    expect(child.killed).toBe(true)
  })

  it('a program that cannot be started is reported with the operating system message', async () => {
    const { child, cap, k } = capture()
    child.emit('error', new Error('spawn EACCES'))
    const end = await cap.done
    expect(end).toEqual({ code: null, error: 'spawn EACCES', onPurpose: false })
    expect(k.exits[0]).toEqual({ code: null, reason: 'spawn EACCES' })
  })

  it('a header without the frame time column stops the capture with that reason', async () => {
    const { child, cap, k } = capture()
    child.out('Application,ProcessID,SwapChainAddress,Something', row('Game.exe', 1, 5))
    await settle()
    expect(child.killed).toBe(true)
    const end = await cap.done
    expect(end.error).toMatch(/lacks the column\(s\) FrameTime/)
    expect(k.exits[0]?.reason).toMatch(/lacks the column\(s\) FrameTime/)
  })

  it('warnings printed to stdout before the header are kept in the log', async () => {
    const { child, cap, k } = capture()
    child.out('warning: PresentMon requires elevated privilege in order to query processes', HEADER)
    await settle()
    expect(k.logs.some((l) => l.startsWith('PresentMon stdout (before the CSV header): warning: PresentMon requires elevated'))).toBe(true)
    expect(cap.recentPreamble()).toHaveLength(1)
    cap.stop()
  })
})

describe('a real child process', () => {
  it('rows written in pieces over a real pipe are counted whole', async () => {
    // The script plays PresentMon: the header, then rows written in odd-sized pieces with CRLF line ends.
    const script = `
      const rows = [${JSON.stringify(HEADER)}, ${JSON.stringify(row('Game.exe', 4242, 10))}, ${JSON.stringify(row('Other.exe', 5, 16))}, ${JSON.stringify(row('Game.exe', 4242, 12))}];
      const text = rows.join('\\r\\n') + '\\r\\n';
      let i = 0;
      const t = setInterval(() => { process.stdout.write(text.slice(i, i + 37)); i += 37; if (i >= text.length) { clearInterval(t); } }, 5);
    `
    const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] })
    const k = sink()
    const cap = new PresentMonCapture(child, { target: 'game.exe', targetPid: 1, sink: k.s, flushMs: 10, statsMs: 50 })
    const deadline = Date.now() + 5000
    while (cap.stats().rows < 3 && Date.now() < deadline) await settle(20)
    expect(cap.stats()).toMatchObject({ rows: 3, matchedRows: 2, usableFrames: 2, headerSeen: true })
    cap.stop()
    await cap.done
  })

  it('the exit code of a real child that ends by itself is passed on', async () => {
    const child = spawn(process.execPath, ['-e', 'process.stderr.write("error: nope\\n"); process.exit(3)'], { stdio: ['ignore', 'pipe', 'pipe'] })
    const k = sink()
    const cap = new PresentMonCapture(child, { target: 'game.exe', targetPid: 1, sink: k.s })
    const end = await cap.done
    expect(end.code).toBe(3)
    expect(k.exits).toEqual([{ code: 3, reason: 'error: nope' }])
  })
})

describe('the helper commands with a fake PresentMon', () => {
  function make(): { h: HelperHandlers; events: HelperEvent[]; children: FakeChild[]; argv: string[][] } {
    const events: HelperEvent[] = []
    const children: FakeChild[] = []
    const argv: string[][] = []
    const h = new HelperHandlers({
      zapretDir: 'C:\\z',
      winwsSha256: '',
      elevated: true,
      emit: (e) => events.push(e),
      presentMon: { sourceFile: 'C:\\app\\PresentMon.exe', prepare: () => Promise.resolve('C:\\Program Files\\GameControlCenter-helper\\presentmon\\PresentMon-2.6.0-b2a706bc6ad4.exe') },
      fpsHooks: {
        listProcesses: () => Promise.resolve([{ name: 'Game.exe', pid: 4242 }]),
        spawn: (_file, args) => {
          argv.push(args)
          const c = new FakeChild()
          children.push(c)
          queueMicrotask(() => c.emit('spawn'))
          return c as unknown as ChildProcess
        },
        // Never the real logman.exe: it would stop the live trace session of whatever runs on this PC.
        logman: () => Promise.resolve('The command completed successfully.'),
        testMs: 150
      }
    })
    return { h, events, children, argv }
  }

  it('fps.start captures every program (no --process_name), reads the name from the PID and reports frames, stats and a log', async () => {
    const { h, events, children, argv } = make()
    const r = await h.handle({ type: 'fps.start', pid: 4242 })
    expect(r).toEqual({ pid: 777, exe: 'Game.exe' })
    expect(argv[0]).not.toContain('--process_name')
    expect(argv[0]?.at(-1)).toMatch(/^GameControlCenter_\d+_1$/)
    children[0]?.out(HEADER, row('Game.exe', 4242, 10), row('Other.exe', 5, 16))
    await settle(1150) // the periodic stats event is once a second
    const frames = events.filter((e) => e.type === 'fps.frames')
    expect(frames).toHaveLength(1)
    const stats = events.filter((e): e is Extract<HelperEvent, { type: 'fps.stats' }> => e.type === 'fps.stats').at(-1)
    expect(stats?.stats).toMatchObject({ rows: 2, matchedRows: 1, headerSeen: true })
    const logs = events.filter((e): e is Extract<HelperEvent, { type: 'fps.log' }> => e.type === 'fps.log').map((e) => e.line)
    expect(logs[0]).toBe('helper: capture requested for Game.exe (PID 4242); elevated: yes')
    expect(logs.find((l) => l.startsWith('helper: starting '))).toMatch(/^helper: starting PresentMon-2\.6\.0-b2a706bc6ad4\.exe --output_stdout .*\(attempt 1; trace session GameControlCenter_\d+_1\)$/)
    expect(h.stopFps()).toBe(true)
    await settle()
  })

  it('fps.start fails clearly for a process that is gone', async () => {
    const { h } = make()
    await expect(h.handle({ type: 'fps.start', pid: 1234 })).rejects.toThrow(/process 1234 is not running/)
  })

  it('an exit of PresentMon on its own sends fps.exit with the code and stderr', async () => {
    const { h, events, children } = make()
    await h.handle({ type: 'fps.start', pid: 4242 })
    children[0]?.err('error: a trace session named "GameControlCenter" is already running.')
    await settle()
    children[0]?.finish(1)
    await settle()
    const exit = events.find((e) => e.type === 'fps.exit')
    expect(exit).toEqual({ type: 'fps.exit', code: 1, reason: 'error: a trace session named "GameControlCenter" is already running.' })
  })

  it('fps.test runs its own session, leaves the live capture alone and returns what it counted', async () => {
    const { h, children, argv } = make()
    await h.handle({ type: 'fps.start', pid: 4242 })
    const pending = h.handle({ type: 'fps.test', pid: 4242 })
    await settle(30)
    children[1]?.out(HEADER, row('Game.exe', 4242, 8), row('Game.exe', 4242, 8), row('Other.exe', 5, 16))
    const raw = await pending
    expect(argv[1]?.at(-1)).toMatch(/^GameControlCenterTest_\d+_2$/)
    expect(children[0]?.killed).toBe(false)
    expect(raw).toMatchObject({ exe: 'Game.exe', targetPid: 4242, seconds: 0.15, spawned: true, startError: null, endedEarly: false })
    expect(raw).toMatchObject({ stats: { rows: 3, matchedRows: 2, usableFrames: 2, headerSeen: true } })
    expect((raw as { avgFps: number }).avgFps).toBeCloseTo(125)
    expect(children[1]?.killed).toBe(true)
    await h.stopAllFps()
  })

  it('fps.test reports a PresentMon that ends at once, with its exit code', async () => {
    const { h, children } = make()
    const pending = h.handle({ type: 'fps.test', pid: 4242 })
    await settle(30)
    children[0]?.err('error: failed to start trace session: 5')
    await settle(10)
    children[0]?.finish(2)
    const raw = await pending
    expect(raw).toMatchObject({ spawned: true, endedEarly: true, exitCode: 2, stderr: ['error: failed to start trace session: 5'] })
  })

  it('fps.test refuses a second test while one runs', async () => {
    const { h } = make()
    const first = h.handle({ type: 'fps.test', pid: 4242 })
    await settle(30)
    await expect(h.handle({ type: 'fps.test', pid: 4242 })).rejects.toThrow(/already running/)
    await first
  })
})

describe('a stop that arrives while a start is being verified', () => {
  function make(): { h: HelperHandlers; events: HelperEvent[]; children: FakeChild[]; release: Array<() => void>; active: { n: number; max: number } } {
    const events: HelperEvent[] = []
    const children: FakeChild[] = []
    const release: Array<() => void> = []
    const active = { n: 0, max: 0 }
    const h = new HelperHandlers({
      zapretDir: 'C:\\z',
      winwsSha256: '',
      elevated: true,
      emit: (e) => events.push(e),
      presentMon: {
        sourceFile: 'C:\\app\\PresentMon.exe',
        prepare: (note) => {
          active.n++
          active.max = Math.max(active.max, active.n)
          return new Promise<string>((resolve) => {
            release.push(() => {
              active.n--
              note?.('signature not re-verified: PowerShell timed out')
              resolve('C:\\Program Files\\GameControlCenter-helper\\presentmon\\PresentMon-2.6.0-b2a706bc6ad4.exe')
            })
          })
        }
      },
      fpsHooks: {
        listProcesses: () => Promise.resolve([{ name: 'Game.exe', pid: 4242 }]),
        logman: () => Promise.resolve('The command completed successfully.'),
        spawn: () => {
          const c = new FakeChild()
          children.push(c)
          queueMicrotask(() => c.emit('spawn'))
          return c as unknown as ChildProcess
        }
      }
    })
    return { h, events, children, release, active }
  }

  it('is not a failure: the start answers "cancelled" and nothing is spawned', async () => {
    const { h, children, release } = make()
    const start = h.handle({ type: 'fps.start', pid: 4242 })
    await settle(10)
    h.stopFps()
    release[0]?.()
    await expect(start).resolves.toMatchObject({ cancelled: true })
    expect(children).toHaveLength(0)
  })

  it('a start that follows the stop is not lost, and the two verifications never overlap', async () => {
    const { h, children, release, active } = make()
    const first = h.handle({ type: 'fps.start', pid: 4242 })
    await settle(10)
    h.stopFps()
    const second = h.handle({ type: 'fps.start', pid: 4242 })
    await settle(10)
    release[0]?.()
    await expect(first).resolves.toMatchObject({ cancelled: true })
    await settle(10)
    release[1]?.()
    await expect(second).resolves.toMatchObject({ pid: 777, exe: 'Game.exe' })
    expect(children).toHaveLength(1)
    expect(active.max).toBe(1)
    h.stopFps()
    await settle()
  })

  it('the signature note reaches the capture log', async () => {
    const { h, events, release } = make()
    const start = h.handle({ type: 'fps.start', pid: 4242 })
    await settle(10)
    release[0]?.()
    await start
    const lines = events.filter((e): e is Extract<HelperEvent, { type: 'fps.log' }> => e.type === 'fps.log').map((e) => e.line)
    expect(lines).toContain('signature not re-verified: PowerShell timed out')
    h.stopFps()
    await settle()
  })
})
