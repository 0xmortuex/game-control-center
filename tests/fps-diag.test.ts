/**
 * The FPS diagnosis, in pure functions: which reason is given for "no number" from the helper's
 * counts, program-name matching, the test result's verdicts, and the capture log (including that
 * the diagnostics report masks it).
 */
import { describe, expect, it } from 'vitest'
import { buildDiagnostics } from '../src/main/doctor/diagnostics'
import { createRedactor } from '../src/main/doctor/redact'
import {
  CaptureLog,
  describeApps,
  MAX_LOG_LINES,
  noFramesVerdict,
  shapeTestResult,
  StatsAccumulator,
  todoForStage
} from '../src/main/overlay/fps-diag'
import { NO_FRAMES_AFTER_MS } from '../src/main/overlay/fps'
import { normalizeProgramName, presentMonArgs, presentMonCaptureArgs, sameProgram, TEST_SESSION_NAME } from '../src/main/overlay/presentmon'
import { EMPTY_CAPTURE_STATS, type FpsCaptureStats, type FpsTestRaw } from '../src/shared/fps-diag'

const stats = (over: Partial<FpsCaptureStats> = {}): FpsCaptureStats => ({ ...EMPTY_CAPTURE_STATS, ...over })

describe('program name matching', () => {
  it('ignores case, surrounding spaces and the .exe suffix', () => {
    expect(normalizeProgramName(' PioneerGame.EXE ')).toBe('pioneergame')
    expect(sameProgram('PioneerGame.exe', 'pioneergame.exe')).toBe(true)
    expect(sameProgram('RobloxPlayerBeta', 'RobloxPlayerBeta.exe')).toBe(true)
    expect(sameProgram('robloxplayerbeta.EXE', 'RobloxPlayerBeta.exe')).toBe(true)
  })

  it('does not match a different program, a prefix, or an empty or unknown name', () => {
    expect(sameProgram('PioneerGame-Win64-Shipping.exe', 'PioneerGame.exe')).toBe(false)
    expect(sameProgram('Game2.exe', 'Game.exe')).toBe(false)
    expect(sameProgram('', 'Game.exe')).toBe(false)
    expect(sameProgram('<unknown>', 'Game.exe')).toBe(false)
  })
})

describe('PresentMon arguments', () => {
  it('capture arguments carry no --process_name: every program is counted, the helper filters', () => {
    const live = presentMonCaptureArgs()
    expect(live).not.toContain('--process_name')
    expect(live).toEqual(['--output_stdout', '--no_console_stats', '--v2_metrics', '--session_name', 'GameControlCenter'])
    expect(live).not.toContain('--stop_existing_session')
  })

  it('a test capture uses its own session name so it cannot stop the live one', () => {
    const test = presentMonCaptureArgs(TEST_SESSION_NAME)
    expect(test.at(-1)).toBe('GameControlCenterTest')
    expect(presentMonCaptureArgs()).not.toEqual(test)
  })

  it('refuses a session name that is not a plain word', () => {
    expect(() => presentMonCaptureArgs('--output_file')).toThrow(/refusing/)
    expect(() => presentMonCaptureArgs('a b')).toThrow(/refusing/)
  })

  it('the filtered variant still exists and adds only the program name', () => {
    expect(presentMonArgs('Game.exe').slice(0, 2)).toEqual(['--process_name', 'Game.exe'])
  })
})

describe('state classification from the helper counts', () => {
  const exe = 'Game.exe'

  it('is "starting" while PresentMon is young and nothing arrived', () => {
    const v = noFramesVerdict({ exe, sinceStartMs: 2000, stats: null })
    expect(v.reason.stage).toBe('starting')
    expect(v.reason.short).toBe('starting capture')
    expect(v.details).toContain('Frames received from any program: 0')
  })

  it('is "no frames at all" after the warm-up with zero rows, naming the seconds and the bytes', () => {
    const v = noFramesVerdict({ exe, sinceStartMs: NO_FRAMES_AFTER_MS + 4000, stats: stats() })
    expect(v.reason.stage).toBe('no-rows')
    expect(v.reason.short).toBe('no frames (12 s)')
    expect(v.reason.long).toMatch(/running.*no present events yet.*in 12 s/)
    expect(v.details).toContain("Bytes on PresentMon's output: 0")
    expect(v.details).toContain('CSV header: not received')
    expect(v.todo).toMatch(/Test FPS capture/)
  })

  it('says so when bytes arrived but no CSV header did', () => {
    const v = noFramesVerdict({ exe, sinceStartMs: 20_000, stats: stats({ bytes: 340 }) })
    expect(v.reason.stage).toBe('no-rows')
    expect(v.reason.long).toMatch(/wrote 340 bytes that are not a CSV table/)
  })

  it('is "no match" when rows arrive but none is the game, and lists the programs it saw', () => {
    const v = noFramesVerdict({
      exe,
      sinceStartMs: 10_000,
      stats: stats({ rows: 900, matchedRows: 0, headerSeen: true, apps: [{ name: 'GameLauncher.exe', rows: 800 }, { name: 'chrome.exe', rows: 100 }] })
    })
    expect(v.reason.stage).toBe('no-match')
    expect(v.reason.short).toBe('other programs only')
    expect(v.reason.long).toContain('GameLauncher.exe (800 rows), chrome.exe (100 rows)')
    expect(v.reason.long).toContain('none from Game.exe')
    expect(v.todo).toMatch(/library entry names a launcher or a stub/)
  })

  it('is "no usable frame time" when the game has rows but all are NA', () => {
    const v = noFramesVerdict({ exe, sinceStartMs: 10_000, stats: stats({ rows: 40, matchedRows: 40, usableFrames: 0, headerSeen: true }) })
    expect(v.reason.stage).toBe('no-usable')
    expect(v.reason.long).toMatch(/40 frames for Game\.exe, but none has a frame time/)
  })

  it('leaves frames that did arrive to the frame tracker (stalled), never says "no frames"', () => {
    const v = noFramesVerdict({ exe, sinceStartMs: 90_000, stats: stats({ rows: 500, matchedRows: 400, usableFrames: 400, headerSeen: true }) })
    expect(v.reason.stage).toBe('stalled')
  })

  it('has a "what to try" for every stage that has none of its own counts', () => {
    expect(todoForStage('helper-missing')).toMatch(/Set up the admin helper/)
    expect(todoForStage('exited')).toMatch(/capture log/)
    expect(todoForStage('ok')).toBeNull()
  })
})

describe('StatsAccumulator', () => {
  it('counts rows per program case-insensitively, matched and usable separately', () => {
    const acc = new StatsAccumulator()
    acc.markHeader()
    acc.addBytes(100)
    acc.addRow('Game.exe', true, true)
    acc.addRow('game.EXE', true, false)
    acc.addRow('chrome.exe', false, true)
    const s = acc.snapshot()
    expect(s).toMatchObject({ rows: 3, bytes: 100, headerSeen: true, matchedRows: 2, usableFrames: 1 })
    expect(s.apps).toEqual([
      { name: 'Game.exe', rows: 2 },
      { name: 'chrome.exe', rows: 1 }
    ])
  })

  it('keeps the list bounded and counts the overflow', () => {
    const acc = new StatsAccumulator()
    for (let i = 0; i < 50; i++) acc.addRow(`app${i}.exe`, false, true)
    const s = acc.snapshot()
    expect(s.rows).toBe(50)
    expect(s.apps.length).toBeLessThanOrEqual(10)
    expect(s.apps.reduce((n, a) => n + a.rows, 0) + s.appsOther).toBe(50)
  })

  it('describeApps shortens a long list', () => {
    const apps = Array.from({ length: 8 }, (_, i) => ({ name: `a${i}.exe`, rows: 8 - i }))
    expect(describeApps(apps, 3)).toBe('a0.exe (8 rows), a1.exe (7 rows), a2.exe (6 rows) and 5 more')
    expect(describeApps([])).toBe('none')
  })
})

describe('test capture result', () => {
  const raw = (over: Partial<FpsTestRaw> = {}): FpsTestRaw => ({
    exe: 'Game.exe',
    targetPid: 4242,
    seconds: 5,
    spawned: true,
    startError: null,
    endedEarly: false,
    exitCode: null,
    stderr: [],
    preamble: [],
    stats: stats(),
    avgFps: null,
    ...over
  })

  it('ok: frames counted for the game and an average', () => {
    const r = shapeTestResult(raw({ stats: stats({ rows: 320, matchedRows: 300, usableFrames: 300, headerSeen: true, bytes: 80_000, apps: [{ name: 'Game.exe', rows: 300 }] }), avgFps: 59.7 }), true)
    expect(r.verdict).toBe('ok')
    expect(r.summary).toBe('FPS capture works: 300 frames from Game.exe in 5 s, about 60 FPS on average.')
    expect(r).toMatchObject({ started: true, rows: 320, frames: 300, avgFps: 59.7, exitCode: null })
  })

  it('not started: the reason is the start error', () => {
    const r = shapeTestResult(raw({ spawned: false, startError: 'spawn EACCES' }), true)
    expect(r.verdict).toBe('not-started')
    expect(r.summary).toBe('PresentMon did not start: spawn EACCES')
  })

  it('exited: names the exit code and the last stderr line, and hints at admin rights', () => {
    const r = shapeTestResult(
      raw({ endedEarly: true, exitCode: 1, stderr: ['warning: x', 'error: PresentMon requires elevated privilege to start a trace session'] }),
      true
    )
    expect(r.verdict).toBe('exited')
    expect(r.exitCode).toBe(1)
    expect(r.summary).toMatch(/exit code 1\): error: PresentMon requires elevated privilege/)
    expect(r.todo).toMatch(/administrator rights/)
  })

  it('exited with a session conflict points at other capture tools', () => {
    const r = shapeTestResult(raw({ endedEarly: true, exitCode: 1, stderr: ['error: a trace session named "GameControlCenterTest" is already running.'] }), true)
    expect(r.todo).toMatch(/another trace session/i)
  })

  it('no rows: zero frames from any program', () => {
    const r = shapeTestResult(raw({ stats: stats({ headerSeen: true }) }), true)
    expect(r.verdict).toBe('no-rows')
    expect(r.summary).toMatch(/0 frames from any program \(0 bytes of output, CSV header received\)/)
  })

  it('no match: lists the programs it saw', () => {
    const r = shapeTestResult(raw({ stats: stats({ rows: 90, headerSeen: true, apps: [{ name: 'Game-Win64-Shipping.exe', rows: 90 }] }) }), true)
    expect(r.verdict).toBe('no-match')
    expect(r.summary).toBe('PresentMon saw 90 frames from: Game-Win64-Shipping.exe (90 rows). None came from Game.exe or from a program it started.')
    expect(r.apps).toEqual([{ name: 'Game-Win64-Shipping.exe', rows: 90 }])
  })

  it('no usable frame time: rows for the game, none usable', () => {
    const r = shapeTestResult(raw({ stats: stats({ rows: 10, matchedRows: 10, usableFrames: 0, headerSeen: true }) }), true)
    expect(r.verdict).toBe('no-usable')
  })

  it('a game that closed during the test is reported as that, never as "no frames"', () => {
    const r = shapeTestResult(raw({ stats: stats() }), false)
    expect(r.verdict).toBe('game-exited')
  })

  it('never invents an average FPS', () => {
    const r = shapeTestResult(raw({ stats: stats({ rows: 10, matchedRows: 10, usableFrames: 10, headerSeen: true }), avgFps: null }), true)
    expect(r.avgFps).toBeNull()
    expect(r.verdict).toBe('no-usable')
  })
})

describe('capture log', () => {
  it('keeps the last 200 lines with a time on each', () => {
    const log = new CaptureLog()
    for (let i = 0; i < 250; i++) log.add(Date.UTC(2026, 9, 13, 12, 0, 0), `line ${i}`)
    const all = log.all()
    expect(all).toHaveLength(MAX_LOG_LINES)
    expect(all[0]).toBe('12:00:00 line 50')
    expect(all.at(-1)).toBe('12:00:00 line 249')
  })

  it('keeps one line per entry and shortens a very long one', () => {
    const log = new CaptureLog()
    log.add(0, 'a\r\nb\u0000c')
    log.add(0, 'x'.repeat(2000))
    log.add(0, '   ')
    const all = log.all()
    expect(all).toHaveLength(2)
    expect(all[0]).toBe('00:00:00 a b c')
    expect(all[1]?.length).toBeLessThan(420)
  })

  it('the diagnostics report masks user names, profile paths and tokens in it', () => {
    const log = new CaptureLog()
    log.add(0, 'helper: starting C:\\Users\\Fadi\\AppData\\Local\\PresentMon.exe --output_stdout')
    log.add(0, 'PresentMon stderr: opened as FADI-PC for Fadi, contact fadi@example.com')
    log.add(0, 'PresentMon stderr: token=abcdef1234567890abcdef1234567890ABCDEF')
    const redact = createRedactor({ userName: 'Fadi', homeDir: 'C:\\Users\\Fadi', computerName: 'FADI-PC' })
    const text = buildDiagnostics({
      report: { at: '2026-10-13T10:00:00Z', appVersion: '9.9.9', safeMode: false, checks: [], counts: { pass: 0, warn: 0, fail: 0 }, restoreStaged: false },
      env: { appName: 'Game Control Center', electron: '44', node: '24', os: 'Windows_NT 10', arch: 'x64' },
      log: { lines: [], lineLimit: 200, source: 'helper.log' },
      captureLog: ['Now: FPS: waiting for a game from your list to start.', ...log.all()],
      now: new Date('2026-10-13T10:00:00Z'),
      redact
    })
    expect(text).toContain('FPS capture (state now and the capture log')
    expect(text).toContain('Now: FPS: waiting for a game')
    expect(text).toContain('%USERPROFILE%\\AppData\\Local\\PresentMon.exe')
    expect(text).toContain('opened as <pc> for <user>, contact <email>')
    expect(text).toContain('token=<secret>')
    expect(text).not.toMatch(/Fadi|FADI-PC|example\.com|abcdef1234567890/)
  })
})
