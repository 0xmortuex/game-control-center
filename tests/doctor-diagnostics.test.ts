import { describe, expect, it } from 'vitest'
import { buildDiagnostics, tailLines } from '../src/main/doctor/diagnostics'
import { createRedactor } from '../src/main/doctor/redact'
import type { DoctorReport } from '../src/shared/doctor'

const redact = createRedactor({ userName: 'Fadi', homeDir: 'C:\\Users\\Fadi', computerName: 'FADI-PC' })

describe('redaction', () => {
  it('replaces the home folder in every slash style and case', () => {
    expect(redact('C:\\Users\\Fadi\\AppData\\Roaming\\game-control-center\\data.json')).toBe('%USERPROFILE%\\AppData\\Roaming\\game-control-center\\data.json')
    expect(redact('c:/users/fadi/Documents')).toBe('%USERPROFILE%/Documents')
    expect(redact('{"p":"C:\\\\Users\\\\Fadi\\\\x"}')).toBe('{"p":"%USERPROFILE%\\\\x"}')
  })

  it('hides other profile names under C:\\Users', () => {
    expect(redact('C:\\Users\\Sister\\Desktop\\a.txt')).toBe('C:\\Users\\<user>\\Desktop\\a.txt')
  })

  it('keeps public and system folders', () => {
    expect(redact('C:\\Users\\Public\\Documents')).toBe('C:\\Users\\Public\\Documents')
    expect(redact('C:\\Program Files\\PresentMon\\PresentMon.exe')).toBe('C:\\Program Files\\PresentMon\\PresentMon.exe')
  })

  it('replaces the user name as a word, not inside other words', () => {
    expect(redact('Hello Fadi, owner=fadi')).toBe('Hello <user>, owner=<user>')
    expect(redact('Fadiloop stays')).toBe('Fadiloop stays')
  })

  it('replaces the computer name', () => {
    expect(redact('host FADI-PC answered')).toBe('host <pc> answered')
  })

  it('masks tokens: long hex, base64, bearer and key=value secrets', () => {
    const hex = 'a1b2c3d4'.repeat(8)
    expect(redact(`session token ${hex} sent`)).not.toContain(hex)
    const b64 = 'Zm9vYmFyQmF6UXV4MTIzNDU2Nzg5MEFCQ0RFRkdISUo='
    expect(redact(`blob ${b64}`)).not.toContain(b64)
    expect(redact('Authorization: Bearer abcDEF123456')).toBe('Authorization: Bearer <secret>')
    expect(redact('{"password":"hunter2","token": "xyz"}')).toBe('{"password":"<secret>","token": "<secret>"}')
    expect(redact('api_key=abc123')).toBe('api_key=<secret>')
  })

  it('masks e-mail addresses', () => {
    expect(redact('contact me@example.com now')).toBe('contact <email> now')
  })

  it('leaves normal log text alone', () => {
    const line = '12:00:01 [app] helper connected, winws pid 4321, bypass profile roblox started'
    expect(redact(line)).toBe(line)
    expect(redact('binaries/windows-x86_64/winws.exe')).toBe('binaries/windows-x86_64/winws.exe')
  })

  it('a short user name is not replaced everywhere', () => {
    const r = createRedactor({ userName: 'Al', homeDir: 'C:\\Users\\Al', computerName: null })
    expect(r('Alpha Al C:\\Users\\Al\\x')).toBe('Alpha Al %USERPROFILE%\\x')
  })
})

describe('tailLines', () => {
  it('keeps the last N lines and drops a trailing empty line', () => {
    expect(tailLines('a\r\nb\r\nc\r\nd\r\n', 2)).toEqual(['c', 'd'])
    expect(tailLines('', 5)).toEqual([])
  })
})

const report: DoctorReport = {
  at: '2026-10-13T10:00:00.000Z',
  appVersion: '0.1.0',
  safeMode: false,
  counts: { pass: 1, warn: 1, fail: 0 },
  restoreStaged: false,
  checks: [
    { id: 'a', group: 'system', title: 'Free space', status: 'pass', detail: 'C: has 80.0 GB free.', todo: null },
    { id: 'b', group: 'data', title: 'data.json', status: 'warn', detail: 'file is at C:\\Users\\Fadi\\AppData\\Roaming\\x\\data.json', todo: 'Do the thing.' }
  ]
}

describe('the report text', () => {
  const text = buildDiagnostics({
    report,
    env: { appName: 'Game Control Center', electron: '44.0.0', node: '24.0.0', os: 'Windows_NT 10.0.26300', arch: 'x64' },
    log: { lines: ['12:00 token=abc123secret ok', 'C:\\Users\\Fadi\\x started'], lineLimit: 200, source: 'helper.log' },
    now: new Date('2026-10-13T10:05:00Z'),
    redact
  })

  it('has versions, check results and the log tail', () => {
    expect(text).toContain('Game Control Center diagnostics')
    expect(text).toContain('App version: 0.1.0')
    expect(text).toContain('Electron: 44.0.0')
    expect(text).toContain('[PASS] Free space')
    expect(text).toContain('[WARN] data.json')
    expect(text).toContain('Do the thing.')
    expect(text).toContain('Log (helper.log')
  })

  it('contains no user name, profile path or secret', () => {
    expect(text).not.toMatch(/Fadi/i)
    expect(text).not.toContain('abc123secret')
    expect(text).toContain('%USERPROFILE%')
  })

  it('says it was not uploaded anywhere', () => {
    expect(text).toMatch(/not (been )?(sent|uploaded)|nothing was uploaded|never uploaded/i)
  })
})
