import { describe, expect, it } from 'vitest'
import { ReportRefusedError, buildIspReport, sanitizeTyped, toEpisodes, type IspReportInput } from '../src/main/netq/isp-report'
import { buildPathpingResult } from '../src/main/netq/route'
import type { IspReportOptions, IspWindow } from '../src/shared/isp'

const MIN = 60_000
const T0 = Date.UTC(2026, 9, 14, 20, 0, 0)

const win = (at: number, over: Partial<IspWindow> = {}): IspWindow => ({
  at,
  target: 'Cloudflare',
  host: '1.1.1.1',
  port: 443,
  method: 'tcp',
  game: null,
  n: 60,
  received: 54,
  lossPercent: 10,
  p95: 22.5,
  jitter: 3.1,
  avg: 20,
  verdict: 'losing',
  ...over
})

const BLANK: IspReportOptions = { format: 'markdown', name: '', accountNumber: '', notes: '', includeGames: false }

function input(over: Partial<IspReportInput> = {}): IspReportInput {
  return {
    now: new Date(T0 + 3 * 60 * MIN),
    appName: 'Game Control Center',
    appVersion: '9.9.9',
    retentionDays: 14,
    windows: [win(T0), win(T0 + MIN), win(T0 + 10 * MIN, { target: '10.0.0.9:7777', host: '10.0.0.9', port: 7777, game: 'Secret Game', lossPercent: 25 })],
    coverage: { '2026-10-14': { windows: 100, problems: 3 } },
    routes: [],
    checks: [{ id: 'gateway', title: 'Router (default gateway)', status: 'pass', detail: '192.168.1.1: typical 1 ms, jitter 0 ms, 0% lost of 5.' }],
    options: BLANK,
    identity: { userName: 'Fadiraad', homeDir: 'C:\\Users\\Fadiraad', computerName: 'FADI-DESKTOP' },
    gameNames: ['Secret Game', 'Roblox'],
    ...over
  }
}

describe('toEpisodes', () => {
  it('merges adjacent minutes of one target and keeps separate targets apart', () => {
    const e = toEpisodes([win(T0), win(T0 + MIN, { lossPercent: 30 }), win(T0 + 5 * MIN), win(T0, { host: '8.8.8.8', target: 'Google' })])
    expect(e).toHaveLength(3)
    const first = e.find((x) => x.target === 'Cloudflare' && x.from === T0)
    expect(first).toMatchObject({ windows: 2, worstLoss: 30, samples: 120, to: T0 + 2 * MIN })
  })
})

describe('report content', () => {
  it('has the dates, per-target numbers with sample counts, checks, method and disclaimer', () => {
    const { text } = buildIspReport(input())
    expect(text).toContain('# Internet connection problem report')
    expect(text).toContain('2026-10-14 20:00 UTC')
    expect(text).toContain('100 one-minute measurements')
    expect(text).toContain('3 of them (3%)')
    expect(text).toContain('| Cloudflare | 2 | 120 | 12 |')
    expect(text).toContain('Router (default gateway)')
    expect(text).toContain('How this was measured')
    expect(text).toContain('not a certified measurement')
    expect(text).toContain('Nothing was uploaded')
    expect(text).toMatch(/middle of a route often answer test probes slowly/)
  })

  it('leaves name, account and notes out when blank', () => {
    const { text } = buildIspReport(input())
    expect(text).not.toMatch(/Customer\r?\n/)
    expect(text).not.toMatch(/Name:/)
    expect(text).not.toMatch(/Account/)
    expect(text).not.toMatch(/notes/i)
  })

  it('puts the typed fields in exactly as typed, even when they match the Windows user name', () => {
    const { text } = buildIspReport(input({ options: { ...BLANK, name: 'Fadiraad Smith', accountNumber: 'AC-12345', notes: 'Drops every evening.\nWi-Fi is off.' } }))
    expect(text).toContain('Name: Fadiraad Smith')
    expect(text).toContain('Account or customer number: AC-12345')
    expect(text).toContain('Drops every evening.')
    expect(text).not.toContain('\u0001')
  })

  it('shows a route check with its hops, the verdict and the caveat', () => {
    const lines = [
      'Tracing route to 1.1.1.1 over a maximum of 15 hops',
      '  0  192.168.1.50',
      '  1  192.168.1.1',
      'Computing statistics for 100 seconds...',
      '  0                                           192.168.1.50',
      '  1    1ms     0/ 100 =  0%     0/ 100 =  0%  192.168.1.1',
      '  2   14ms     9/ 100 =  9%     9/ 100 =  9%  1.1.1.1'
    ]
    const route = buildPathpingResult(lines.join('\r\n'), '1.1.1.1', T0, 300)
    const { text } = buildIspReport(input({ routes: [route] }))
    expect(text).toContain('Long test (pathping, 25 probes per hop)')
    expect(text).toContain('Problem starts at hop 2')
    expect(text).toContain('| 1 | 192.168.1.1 |')
    expect(text).toContain('Important: Routers in the middle')
    // The PC's own LAN address (hop 0) is not in the document.
    expect(text).not.toContain('192.168.1.50')
  })
})

describe('report privacy', () => {
  it('masks game names unless asked, but keeps the game server address', () => {
    const off = buildIspReport(input()).text
    expect(off).not.toContain('Secret Game')
    expect(off).toContain('10.0.0.9:7777')
    const on = buildIspReport(input({ options: { ...BLANK, includeGames: true } })).text
    expect(on).toContain('Secret Game')
  })

  it('masks a game name that a custom target label happens to contain', () => {
    const r = buildIspReport(input({ windows: [win(T0, { target: 'Roblox EU server' })] }))
    expect(r.text).not.toContain('Roblox')
    expect(r.text).toContain('<game> EU server')
    expect(r.masked).toContain('game names')
  })

  it('masks the user name, the computer name, profile paths and e-mail addresses anywhere in the generated text', () => {
    const r = buildIspReport(
      input({
        checks: [
          { id: 'dns', title: 'DNS', status: 'warn', detail: 'C:\\Users\\Fadiraad\\AppData\\x said FADI-DESKTOP and fadiraad@example.com and user Fadiraad' }
        ]
      })
    )
    expect(r.text).not.toMatch(/Fadiraad|FADI-DESKTOP|example\.com/i)
    expect(r.masked.length).toBeGreaterThan(0)
  })

  it('refuses to write when something that looks like a path survives the masking', () => {
    const bad = input({ checks: [{ id: 'dns', title: 'DNS', status: 'warn', detail: 'see D:\\Games\\SomeGame\\log.txt' }] })
    expect(() => buildIspReport(bad)).toThrow(ReportRefusedError)
  })

  it('does not contain anything outside the fixed vocabulary: no process lists, no file names, no profile', () => {
    const { text } = buildIspReport(input())
    expect(text).not.toMatch(/\.exe\b/i)
    expect(text).not.toMatch(/[A-Za-z]:\\/)
    expect(text).not.toMatch(/process/i)
    expect(text).not.toMatch(/%USERPROFILE%/)
  })
})

describe('formats', () => {
  it('html escapes everything the user typed', () => {
    const { text } = buildIspReport(input({ options: { ...BLANK, format: 'html', name: '<script>alert(1)</script>', notes: 'a & b\nsecond' } }))
    expect(text).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(text).not.toContain('<script>')
    expect(text).toContain('a &amp; b<br>second')
    expect(text).toContain('<!doctype html>')
    expect(text).toContain('<table>')
  })

  it('plain text has no markdown table bars', () => {
    const { text } = buildIspReport(input({ options: { ...BLANK, format: 'text' } }))
    expect(text).not.toContain('| ---')
    expect(text).toContain('INTERNET CONNECTION PROBLEM REPORT')
  })

  it('an empty log still makes a report that says so', () => {
    const { text } = buildIspReport(input({ windows: [], coverage: {}, checks: null }))
    expect(text).toContain('No measurements are stored yet')
    expect(text).toContain('The local checks were not run')
  })
})

describe('sanitizeTyped', () => {
  it('strips control characters and, for single-line fields, newlines', () => {
    expect(sanitizeTyped('  a\u0001b\r\nc\td ', false)).toBe('ab c d')
    expect(sanitizeTyped('line1\r\n\r\n\r\n\r\nline2', true)).toBe('line1\n\nline2')
  })
})
