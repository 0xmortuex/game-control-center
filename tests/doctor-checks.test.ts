import { describe, expect, it } from 'vitest'
import {
  analyseCable,
  buildReport,
  parseActiveScheme,
  parseGameMode,
  probe,
  runChecks,
  type DataFileProbe,
  type DoctorSnapshot
} from '../src/main/doctor/checks'
import type { CheckStatus, DoctorCheck } from '../src/shared/doctor'
import { PRESENTMON_SHA256 } from '../src/main/overlay/presentmon-gate'

const GIB = 1024 ** 3

function okData(name: string, version = 1): DataFileProbe {
  return { name, label: name, required: name === 'data.json', result: { ok: true, value: { state: 'ok', version, summary: ['1 thing'] } } }
}

function healthy(): DoctorSnapshot {
  return {
    appVersion: '0.1.0',
    safeMode: false,
    helper: { state: 'connected', message: null, elevated: true, presentMon: 'C:\\Program Files\\PresentMon\\PresentMon.exe' },
    hotkeys: { overlay: null, gamma: null, crosshair: null },
    cable: { ok: true, value: ['CABLE Input (VB-Audio Virtual Cable)', 'CABLE Output (VB-Audio Virtual Cable)', 'Speakers (Realtek)'] },
    micEngine: { ok: true, value: { path: 'C:\\app\\engine\\micboost-engine.exe', source: 'resources', tried: [], sha256: 'A3439D59D02396539C2A96B4DAC8D2AEDCF4A210718F52C76D8DDF8B953FE2C4' } },
    zapret: { ok: true, value: { settingsDir: 'C:\\z', pointsAtAppCopy: false, imported: true, missingFiles: [], verify: { at: 'now', ok: true, items: [] }, goodbyeDpiPids: [] } },
    legacy: { ok: true, value: { at: 'now', items: [], problems: [], duplicateWarning: null, deleteCommands: '' } },
    fpsCapture: { ok: true, value: { sourceFile: 'C:\\app\\resources\\presentmon\\PresentMon.exe', exists: true, sha256: PRESENTMON_SHA256, signatureProblem: null } },
    dataFiles: [okData('data.json', 3), okData('mic.json'), okData('sounds.json'), okData('tools.json'), okData('bypass-extra.json')],
    powerPlan: { ok: true, value: { guid: '381b4222-f694-41f0-9685-ff5bb260df2e', name: 'Balanced' } },
    gameMode: { ok: true, value: 1 },
    freeSpace: { ok: true, value: { drive: 'C:', freeBytes: 100 * GIB, totalBytes: 500 * GIB } }
  }
}

function byId(checks: DoctorCheck[], id: string): DoctorCheck {
  const c = checks.find((x) => x.id === id)
  if (!c) throw new Error(`no check ${id}; have ${checks.map((x) => x.id).join(', ')}`)
  return c
}

function statusOf(snapshot: DoctorSnapshot, id: string): CheckStatus {
  return byId(runChecks(snapshot), id).status
}

describe('a healthy PC', () => {
  it('passes every check and says nothing to do', () => {
    const checks = runChecks(healthy())
    expect(checks.length).toBeGreaterThanOrEqual(15)
    for (const c of checks) {
      expect(c.status, `${c.id}: ${c.detail}`).toBe('pass')
      expect(c.todo, c.id).toBeNull()
    }
  })

  it('has unique ids and a detail sentence on every row', () => {
    const checks = runChecks(healthy())
    expect(new Set(checks.map((c) => c.id)).size).toBe(checks.length)
    for (const c of checks) expect(c.detail.length).toBeGreaterThan(3)
  })

  it('every non-pass row tells what to do', () => {
    const s = healthy()
    s.helper = { state: 'not-installed', message: null, elevated: null, presentMon: null }
    s.cable = { ok: true, value: [] }
    s.gameMode = { ok: true, value: 0 }
    s.freeSpace = { ok: true, value: { drive: 'C:', freeBytes: 1 * GIB, totalBytes: 500 * GIB } }
    for (const c of runChecks(s)) {
      if (c.status !== 'pass') expect(c.todo, c.id).toMatch(/\S/)
    }
  })
})

describe('admin helper', () => {
  it('not installed is a warning pointing at Settings', () => {
    const s = healthy()
    s.helper = { state: 'not-installed', message: null, elevated: null, presentMon: null }
    const c = byId(runChecks(s), 'helper')
    expect(c.status).toBe('warn')
    expect(c.todo).toContain('Settings')
  })
  it('installed but not started yet passes and says it starts on demand', () => {
    const s = healthy()
    s.helper = { state: 'installed', message: null, elevated: null, presentMon: null }
    const c = byId(runChecks(s), 'helper')
    expect(c.status).toBe('pass')
    expect(c.detail).toMatch(/on demand|when needed/i)
  })
  it('connected without elevation fails', () => {
    const s = healthy()
    s.helper = { state: 'connected', message: null, elevated: false, presentMon: null }
    expect(statusOf(s, 'helper')).toBe('fail')
  })
  it('an error state fails and repeats the message', () => {
    const s = healthy()
    s.helper = { state: 'error', message: 'pipe closed', elevated: null, presentMon: null }
    const c = byId(runChecks(s), 'helper')
    expect(c.status).toBe('fail')
    expect(c.detail).toContain('pipe closed')
  })
  it('safe mode is a warning, not a failure', () => {
    const s = healthy()
    s.helper = { state: 'safe-mode', message: 'Safe mode: the admin helper is disabled', elevated: null, presentMon: null }
    expect(statusOf(s, 'helper')).toBe('warn')
  })
})

describe('virtual cable', () => {
  it('analyseCable finds the input and output sides by name', () => {
    expect(analyseCable(['CABLE Input (VB-Audio Virtual Cable)', 'CABLE Output (VB-Audio Virtual Cable)'])).toEqual({
      input: 'CABLE Input (VB-Audio Virtual Cable)',
      output: 'CABLE Output (VB-Audio Virtual Cable)'
    })
    expect(analyseCable(['Speakers'])).toEqual({ input: null, output: null })
  })
  it('missing is a warning', () => {
    const s = healthy()
    s.cable = { ok: true, value: ['Speakers'] }
    expect(statusOf(s, 'cable')).toBe('warn')
  })
  it('only one side is a warning naming the side that is missing', () => {
    const s = healthy()
    s.cable = { ok: true, value: ['CABLE Input (VB-Audio Virtual Cable)'] }
    const c = byId(runChecks(s), 'cable')
    expect(c.status).toBe('warn')
    expect(c.detail).toMatch(/output/i)
  })
  it('a failed read is reported with its message, not hidden', () => {
    const s = healthy()
    s.cable = { ok: false, error: 'powershell timed out' }
    const c = byId(runChecks(s), 'cable')
    expect(c.status).toBe('warn')
    expect(c.detail).toContain('powershell timed out')
  })
})

describe('microphone engine', () => {
  it('not found is a warning that lists where it looked', () => {
    const s = healthy()
    s.micEngine = { ok: true, value: { path: null, source: null, tried: ['C:\\a\\engine\\micboost-engine.exe', 'C:\\b\\micboost-engine.exe'], sha256: null } }
    const c = byId(runChecks(s), 'mic-engine')
    expect(c.status).toBe('warn')
    expect(c.detail).toContain('C:\\a\\engine')
  })
  it('a different build is a warning, with short hashes only', () => {
    const s = healthy()
    s.micEngine = { ok: true, value: { path: 'C:\\x\\micboost-engine.exe', source: 'setting', tried: [], sha256: 'B'.repeat(64) } }
    const c = byId(runChecks(s), 'mic-engine')
    expect(c.status).toBe('warn')
    expect(c.detail).not.toContain('B'.repeat(64))
  })
  it('the hash comparison ignores case', () => {
    const s = healthy()
    const v = (s.micEngine as { ok: true; value: { sha256: string | null } }).value
    v.sha256 = (v.sha256 as string).toLowerCase()
    expect(statusOf(s, 'mic-engine')).toBe('pass')
  })
  it('a hashing error fails', () => {
    const s = healthy()
    s.micEngine = { ok: false, error: 'EBUSY' }
    expect(statusOf(s, 'mic-engine')).toBe('fail')
  })
})

describe('Zapret', () => {
  it('missing winws or WinDivert files fail and name the files', () => {
    const s = healthy()
    s.zapret = {
      ok: true,
      value: { settingsDir: 'C:\\z', pointsAtAppCopy: false, imported: false, missingFiles: ['winws.exe', 'WinDivert64.sys'], verify: null, goodbyeDpiPids: [] }
    }
    const c = byId(runChecks(s), 'zapret-files')
    expect(c.status).toBe('fail')
    expect(c.detail).toContain('winws.exe')
    expect(c.detail).toContain('WinDivert64.sys')
  })
  it('an app copy that changed since the import fails', () => {
    const s = healthy()
    s.zapret = {
      ok: true,
      value: {
        settingsDir: 'C:\\d\\zapret',
        pointsAtAppCopy: true,
        imported: true,
        missingFiles: [],
        verify: { at: 'now', ok: false, items: [{ name: 'winws.exe', role: 'program', state: 'changed', expectedSha256: 'a', actualSha256: 'b' }] },
        goodbyeDpiPids: []
      }
    }
    const c = byId(runChecks(s), 'zapret-integrity')
    expect(c.status).toBe('fail')
    expect(c.detail).toContain('winws.exe')
  })
  it('not imported into the app is only a warning', () => {
    const s = healthy()
    s.zapret = { ok: true, value: { settingsDir: 'C:\\z', pointsAtAppCopy: false, imported: false, missingFiles: [], verify: null, goodbyeDpiPids: [] } }
    expect(statusOf(s, 'zapret-integrity')).toBe('warn')
  })
  it('GoodbyeDPI running is a warning (another WinDivert user)', () => {
    const s = healthy()
    s.zapret = { ok: true, value: { settingsDir: 'C:\\z', pointsAtAppCopy: false, imported: true, missingFiles: [], verify: { at: 'x', ok: true, items: [] }, goodbyeDpiPids: [4321] } }
    const c = byId(runChecks(s), 'windivert-users')
    expect(c.status).toBe('warn')
    expect(c.detail).toContain('4321')
  })
  it('other starters are listed by name; the app\'s own entry is not counted', () => {
    const s = healthy()
    s.legacy = {
      ok: true,
      value: {
        at: 'x',
        problems: [],
        duplicateWarning: 'Two starters would start the bypass twice.',
        deleteCommands: '',
        items: [
          { kind: 'scheduled-task', name: 'Zapret Roblox Bypass', detail: 'x', reason: 'r', deleteCommand: null, advice: 'a', ownedByApp: false },
          { kind: 'scheduled-task', name: 'Game Control Center Bypass', detail: 'x', reason: 'r', deleteCommand: null, advice: 'a', ownedByApp: true }
        ]
      }
    }
    const c = byId(runChecks(s), 'legacy-starters')
    expect(c.status).toBe('warn')
    expect(c.detail).toContain('Zapret Roblox Bypass')
    expect(c.detail).not.toContain('Game Control Center Bypass')
    expect(c.detail).toContain('twice')
  })
  it('a scan that could not run completely is a warning with the reason', () => {
    const s = healthy()
    s.legacy = { ok: true, value: { at: 'x', items: [], problems: ['Run keys: access denied'], duplicateWarning: null, deleteCommands: '' } }
    const c = byId(runChecks(s), 'legacy-starters')
    expect(c.status).toBe('warn')
    expect(c.detail).toContain('access denied')
  })
})

describe('FPS capture (PresentMon)', () => {
  const facts = (over: Partial<{ exists: boolean; sha256: string | null; signatureProblem: string | null }> = {}) =>
    ({ ok: true, value: { sourceFile: 'C:\\app\\resources\\presentmon\\PresentMon.exe', exists: true, sha256: PRESENTMON_SHA256, signatureProblem: null, ...over } }) as const

  it('passes when the file, hash, signature and helper are all fine', () => {
    const c = byId(runChecks(healthy()), 'presentmon')
    expect(c.status).toBe('pass')
    expect(c.detail).toMatch(/SHA-256 matches/)
    expect(c.detail).toMatch(/Intel Corporation/)
    expect(c.detail).toMatch(/helper is connected/)
  })

  it('a missing file fails and says to reinstall', () => {
    const s = healthy()
    s.fpsCapture = facts({ exists: false, sha256: null })
    const c = byId(runChecks(s), 'presentmon')
    expect(c.status).toBe('fail')
    expect(c.todo).toMatch(/Reinstall/)
  })

  it('a different file fails on the hash', () => {
    const s = healthy()
    s.fpsCapture = facts({ sha256: 'c'.repeat(64) })
    const c = byId(runChecks(s), 'presentmon')
    expect(c.status).toBe('fail')
    expect(c.detail).toMatch(/not the build this app expects/)
  })

  it('a signature tool that could not run is shown as a note, not a failure', () => {
    const s = healthy()
    s.fpsCapture = { ok: true, value: { sourceFile: 'C:\\app\\PresentMon.exe', exists: true, sha256: PRESENTMON_SHA256, signatureProblem: null, signatureNote: 'signature not re-verified: PowerShell timed out' } }
    const c = byId(runChecks(s), 'presentmon')
    expect(c.status).toBe('pass')
    expect(c.detail).toMatch(/signature not re-verified: PowerShell timed out/)
  })

  it('a bad signature fails with the reason', () => {
    const s = healthy()
    s.fpsCapture = facts({ signatureProblem: 'the signature is not valid (Windows says HashMismatch).' })
    const c = byId(runChecks(s), 'presentmon')
    expect(c.status).toBe('fail')
    expect(c.detail).toMatch(/HashMismatch/)
  })

  it('without the admin helper it warns and says to set it up', () => {
    const s = healthy()
    s.helper = { state: 'not-installed', message: null, elevated: null, presentMon: null }
    const c = byId(runChecks(s), 'presentmon')
    expect(c.status).toBe('warn')
    expect(c.todo).toMatch(/Set up the admin helper/)
  })

  it('an installed helper that is not running right now is fine', () => {
    const s = healthy()
    s.helper = { state: 'installed', message: null, elevated: null, presentMon: null }
    expect(byId(runChecks(s), 'presentmon').status).toBe('pass')
  })

  it('an unreadable check is a warning that says what failed', () => {
    const s = healthy()
    s.fpsCapture = { ok: false, error: 'powershell not found' }
    const c = byId(runChecks(s), 'presentmon')
    expect(c.status).toBe('warn')
    expect(c.detail).toContain('powershell not found')
  })
})

describe('hotkeys', () => {
  it('a taken hotkey is a warning naming the feature', () => {
    const s = healthy()
    s.hotkeys = { overlay: 'Ctrl + F10 is already taken by another app; choose another in Settings.', gamma: null, crosshair: null }
    const c = byId(runChecks(s), 'hotkeys')
    expect(c.status).toBe('warn')
    expect(c.detail).toMatch(/overlay/i)
    expect(c.detail).toContain('already taken')
  })
})

describe('saved data files', () => {
  it('a damaged file fails and says to restore from a backup', () => {
    const s = healthy()
    s.dataFiles[1] = { name: 'mic.json', label: 'Microphone', required: false, result: { ok: true, value: { state: 'invalid', reason: 'settings.preset: required' } } }
    const c = byId(runChecks(s), 'file-mic.json')
    expect(c.status).toBe('fail')
    expect(c.detail).toContain('settings.preset')
    expect(c.todo).toMatch(/backup|copy/i)
  })
  it('a file written by a newer app fails', () => {
    const s = healthy()
    s.dataFiles[2] = { name: 'sounds.json', label: 'Sounds', required: false, result: { ok: true, value: { state: 'newer', version: 4, known: 1 } } }
    const c = byId(runChecks(s), 'file-sounds.json')
    expect(c.status).toBe('fail')
    expect(c.detail).toContain('4')
  })
  it('a missing optional file passes; a missing data.json fails', () => {
    const s = healthy()
    s.dataFiles[3] = { name: 'tools.json', label: 'Tools', required: false, result: { ok: true, value: null } }
    expect(statusOf(s, 'file-tools.json')).toBe('pass')
    s.dataFiles[0] = { name: 'data.json', label: 'Settings', required: true, result: { ok: true, value: null } }
    expect(statusOf(s, 'file-data.json')).toBe('fail')
  })
  it('an unreadable file (permissions) fails with the error', () => {
    const s = healthy()
    s.dataFiles[4] = { name: 'bypass-extra.json', label: 'Bypass', required: false, result: { ok: false, error: 'EPERM: operation not permitted' } }
    const c = byId(runChecks(s), 'file-bypass-extra.json')
    expect(c.status).toBe('fail')
    expect(c.detail).toContain('EPERM')
  })
  it('shows the version and the summary of a good file', () => {
    const c = byId(runChecks(healthy()), 'file-data.json')
    expect(c.detail).toContain('version 3')
  })
})

describe('Windows', () => {
  it('parses the active scheme in any language', () => {
    expect(parseActiveScheme('Power Scheme GUID: 381b4222-f694-41f0-9685-ff5bb260df2e  (Balanced)\r\n')).toEqual({
      guid: '381b4222-f694-41f0-9685-ff5bb260df2e',
      name: 'Balanced'
    })
    expect(parseActiveScheme('GUID des Energieschemas: 8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c  (Höchstleistung)')?.name).toBe('Höchstleistung')
    expect(parseActiveScheme('nothing useful')).toBeNull()
  })
  it('power saver is a warning, high performance passes', () => {
    const s = healthy()
    s.powerPlan = { ok: true, value: { guid: 'a1841308-3541-4fab-bc81-f71556f20b4a', name: 'Power saver' } }
    expect(statusOf(s, 'power-plan')).toBe('warn')
    s.powerPlan = { ok: true, value: { guid: '8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c', name: 'High performance' } }
    expect(statusOf(s, 'power-plan')).toBe('pass')
  })
  it('parses reg query output for Game Mode', () => {
    const out = '\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\GameBar\r\n    AutoGameModeEnabled    REG_DWORD    0x1\r\n'
    expect(parseGameMode(out)).toBe(1)
    expect(parseGameMode(out.replace('0x1', '0x0'))).toBe(0)
    expect(() => parseGameMode('garbage')).toThrow(/Game Mode/)
  })
  it('Game Mode off is a warning; not set means the Windows default and passes', () => {
    const s = healthy()
    s.gameMode = { ok: true, value: 0 }
    expect(statusOf(s, 'game-mode')).toBe('warn')
    s.gameMode = { ok: true, value: null }
    expect(statusOf(s, 'game-mode')).toBe('pass')
  })
  it('free space thresholds', () => {
    const s = healthy()
    s.freeSpace = { ok: true, value: { drive: 'C:', freeBytes: 15 * GIB, totalBytes: 500 * GIB } }
    expect(statusOf(s, 'disk-space')).toBe('warn')
    s.freeSpace = { ok: true, value: { drive: 'C:', freeBytes: 2 * GIB, totalBytes: 500 * GIB } }
    expect(statusOf(s, 'disk-space')).toBe('fail')
    s.freeSpace = { ok: true, value: { drive: 'C:', freeBytes: 50 * GIB, totalBytes: 500 * GIB } }
    expect(statusOf(s, 'disk-space')).toBe('pass')
  })
})

describe('probe and report', () => {
  it('probe turns a throw into an error value and keeps the message', async () => {
    expect(await probe(() => Promise.resolve(5))).toEqual({ ok: true, value: 5 })
    expect(await probe(() => Promise.reject(new Error('boom')))).toEqual({ ok: false, error: 'boom' })
    expect(
      await probe(() => {
        throw new Error('sync boom')
      })
    ).toEqual({ ok: false, error: 'sync boom' })
  })
  it('buildReport counts the statuses', () => {
    const s = healthy()
    s.gameMode = { ok: true, value: 0 }
    const r = buildReport(s, new Date('2026-10-13T10:00:00Z'))
    expect(r.at).toBe('2026-10-13T10:00:00.000Z')
    expect(r.counts.warn).toBe(1)
    expect(r.counts.pass + r.counts.warn + r.counts.fail).toBe(r.checks.length)
    expect(r.appVersion).toBe('0.1.0')
  })
})
