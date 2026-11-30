/* eslint-disable @typescript-eslint/no-non-null-assertion */
import { describe, expect, it } from 'vitest'
import {
  assertMappableFolder,
  buildGuestConfig,
  buildWsb,
  escapeXml,
  interpretFeature,
  sampleNameProblem,
  sampleWarnings,
  saferunFileSchema,
  SafeRunError
} from '../src/shared/saferun'
import { RECORDER_SCRIPT } from '../src/shared/saferun-guest'
import { buildReport, cleanText, parseResults, reportToText } from '../src/shared/saferun-report'
import { parseEditionId, readFeatureStatus } from '../src/main/saferun/platform'
import { i18nFor } from '../src/shared/i18n'

const en = i18nFor('en')

describe('file names', () => {
  it('accepts a normal program and refuses archives, odd characters and device names', () => {
    expect(sampleNameProblem('fps-booster.exe', en.t)).toBeNull()
    expect(sampleNameProblem('mods.zip', en.t)).toMatch(/archive/)
    expect(sampleNameProblem('a<b>.exe', en.t)).toMatch(/character/)
    expect(sampleNameProblem('con.exe', en.t)).toMatch(/reserved/)
    expect(sampleNameProblem('noext', en.t)).toMatch(/no extension/)
    expect(sampleNameProblem('trailing .exe ', en.t)).not.toBeNull()
    expect(sampleNameProblem('x'.repeat(120) + '.exe', en.t)).toMatch(/longer/)
  })
  it('flags anti-cheat and game folders', () => {
    expect(sampleWarnings('C:\\x\\EasyAntiCheat_EOS_Setup.exe').antiCheat).toBe(true)
    expect(sampleWarnings('C:\\Program Files (x86)\\Steam\\steamapps\\common\\g\\g.exe').gamePath).toBe(true)
    expect(sampleWarnings('C:\\Users\\a\\Downloads\\tool.exe')).toEqual({ antiCheat: false, gamePath: false })
  })
})

describe('wsb generator', () => {
  const o = { inputDir: 'C:\\data\\saferun\\sr-a-0\\guest', resultsDir: 'C:\\data\\saferun\\sr-a-0\\results', allowInternet: false }
  it('is locked down by default', () => {
    const x = buildWsb(o, en.t)
    expect(x).toContain('<Networking>Disable</Networking>')
    expect(x).toContain('<VGpu>Disable</VGpu>')
    expect(x).toContain('<ClipboardRedirection>Disable</ClipboardRedirection>')
    expect(x).toContain('<PrinterRedirection>Disable</PrinterRedirection>')
    expect(x).toContain('<AudioInput>Disable</AudioInput>')
    expect(x).toContain('<VideoInput>Disable</VideoInput>')
    expect(x).toContain('<ProtectedClient>Enable</ProtectedClient>')
    expect(x).toMatch(/guest<\/HostFolder>\s*<SandboxFolder>C:\\SafeRun\\guest<\/SandboxFolder>\s*<ReadOnly>true</)
    expect(x).toMatch(/results<\/HostFolder>\s*<SandboxFolder>C:\\SafeRun\\results<\/SandboxFolder>\s*<ReadOnly>false</)
  })
  it('allows internet only when asked', () => {
    expect(buildWsb({ ...o, allowInternet: true }, en.t)).toContain('<Networking>Default</Networking>')
  })
  it('escapes XML and refuses bad paths', () => {
    expect(escapeXml(`a&b<"'>`)).toBe('a&amp;b&lt;&quot;&apos;&gt;')
    expect(buildWsb({ ...o, inputDir: 'C:\\a&b\\guest' }, en.t)).toContain('C:\\a&amp;b\\guest')
    expect(() => assertMappableFolder('\\\\server\\share', en.t)).toThrow(SafeRunError)
    expect(() => assertMappableFolder('C:\\a\\..\\b', en.t)).toThrow(/level/)
    expect(() => assertMappableFolder('relative\\x', en.t)).toThrow(SafeRunError)
    expect(() => assertMappableFolder('C:\\a"b', en.t)).toThrow(SafeRunError)
    expect(() => buildWsb({ ...o, resultsDir: o.inputDir }, en.t)).toThrow(/different/)
  })
  it('builds the guest config only for valid names and limits', () => {
    expect(buildGuestConfig({ runId: 'sr-a-0', fileName: 'a.exe', limitSec: 60, allowInternet: false }, en.t).shots).toEqual([5, 30])
    expect(() => buildGuestConfig({ runId: 'sr-a-0', fileName: 'a.zip', limitSec: 60, allowInternet: false }, en.t)).toThrow(SafeRunError)
    expect(() => buildGuestConfig({ runId: 'sr-a-0', fileName: 'a.exe', limitSec: 7, allowInternet: false }, en.t)).toThrow(/limit/)
  })
  it('keeps the recorder plain ASCII so PowerShell 5.1 reads it correctly', () => {
    // eslint-disable-next-line no-control-regex
    expect(/^[\u0009\u000a\u000d\u0020-\u007e]*$/.test(RECORDER_SCRIPT)).toBe(true)
  })
})

describe('feature detection', () => {
  const base = { platform: 'win32', windir: 'C:\\Windows', exeExists: false, edition: 'Professional', editionProblem: null }
  it('is ready when WindowsSandbox.exe exists', () => {
    const r = interpretFeature({ ...base, exeExists: true }, en.t)
    expect(r.state).toBe('ready')
    expect(r.exePath).toBe('C:\\Windows\\System32\\WindowsSandbox.exe')
    expect(r.steps).toEqual([])
  })
  it('explains how to turn it on itself, and does nothing else', () => {
    const r = interpretFeature(base, en.t)
    expect(r.state).toBe('not-enabled')
    expect(r.steps.join(' ')).toMatch(/Turn Windows features on or off/)
    expect(r.steps.join(' ')).toMatch(/restart/)
  })
  it('knows Home has no sandbox, and other platforms', () => {
    expect(interpretFeature({ ...base, edition: 'Core' }, en.t).state).toBe('unsupported-edition')
    expect(interpretFeature({ ...base, platform: 'linux' }, en.t).state).toBe('not-windows')
  })
  it('reports an unreadable edition instead of hiding it', async () => {
    const r = await readFeatureStatus({
      platform: 'win32',
      windir: 'C:\\Windows',
      exists: () => false,
      run: () => Promise.reject(new Error('reg failed'))
    })
    expect(r.state).toBe('not-enabled')
    expect(r.problems.join(' ')).toMatch(/reg failed/)
    expect(parseEditionId('    EditionID    REG_SZ    Professional\r\n')).toBe('Professional')
  })
})

const EVENTS = [
  { t: 0.5, kind: 'start', runId: 'sr-a-0', limitSec: 60, internet: false },
  { t: 1, kind: 'sample-start', pid: 100, command: 'C:\\Users\\WDAGUtilityAccount\\Desktop\\x.exe' },
  { t: 2, kind: 'process', pid: 101, ppid: 100, name: 'powershell.exe', path: 'C:\\Windows\\powershell.exe', cmd: 'powershell -enc AAAA', fromSample: true },
  { t: 3, kind: 'file', action: 'created', path: 'C:\\Users\\WDAGUtilityAccount\\AppData\\Roaming\\evil\\svc.exe', size: 2048 },
  { t: 3, kind: 'file', action: 'created', path: 'C:\\Users\\WDAGUtilityAccount\\AppData\\Local\\Microsoft\\Windows\\WebCache\\x.log', size: 5 },
  { t: 4, kind: 'runkey', key: 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', name: 'Evil', value: 'C:\\evil\\svc.exe' },
  { t: 5, kind: 'task', name: '\\EvilTask', action: 'svc.exe' },
  { t: 6, kind: 'connection', pid: 100, process: 'x.exe', remote: '203.0.113.5', port: 443, state: 'SynSent' },
  { t: 6, kind: 'dns', name: 'bad.example' },
  { t: 7, kind: 'screenshot', file: 'shot-5s.png' }
]
const fixtureText = EVENTS.map((e) => JSON.stringify(e)).join('\n')
const done = JSON.stringify({ finished: true, elapsedSec: 61.2, sampleExited: false, exitCode: null })

describe('report from a fixture log', () => {
  const parsed = parseResults({ eventsText: `${fixtureText}\nnot json\n{"kind":"file","t":1}\n`, doneText: done, errorsText: 'dns cache: boom\n' })
  const rep = buildReport({ parsed, fileName: 'x.exe', allowInternet: false, limitSec: 60, ended: 'self', screenshotFiles: ['shot-5s.png', '../evil.png'] }, en)
  it('counts rejected lines instead of hiding them', () => {
    expect(parsed.events).toHaveLength(EVENTS.length)
    expect(parsed.rejectedLines).toBe(2)
    expect(rep.notes.join(' ')).toMatch(/2 lines/)
    expect(rep.notes.join(' ')).toMatch(/Recorder problem: dns cache: boom/)
  })
  it('gives a verdict per question', () => {
    const by = Object.fromEntries(rep.verdicts.map((v) => [v.id, v]))
    expect(by['startup']!.level).toBe('notable')
    expect(by['persist']!.level).toBe('notable')
    expect(by['spawn']!.level).toBe('notable')
    expect(by['drop']!.level).toBe('notable')
    expect(by['contact']!.level).toBe('notable')
    expect(by['contact']!.summary).toMatch(/internet was off/i)
    expect(rep.notableCount).toBe(5)
    expect(rep.headline).toMatch(/worth a closer look/)
  })
  it('leaves out Windows background files and refuses odd screenshot names', () => {
    expect(rep.files.map((f) => f.path)).toEqual(['C:\\Users\\WDAGUtilityAccount\\AppData\\Roaming\\evil\\svc.exe'])
    expect(rep.screenshots).toEqual(['shot-5s.png'])
  })
  it('never says a quiet run is safe', () => {
    const quiet = buildReport({
      parsed: parseResults({ eventsText: JSON.stringify(EVENTS[0]), doneText: done, errorsText: null }),
      fileName: 'x.exe',
      allowInternet: false,
      limitSec: 60,
      ended: 'self',
      screenshotFiles: []
    }, en)
    expect(quiet.notableCount).toBe(0)
    expect(quiet.disclaimer).toMatch(/does not prove a file is safe/)
    expect(quiet.headline).not.toMatch(/\bsafe\b/i)
  })
  it('reports no data and a host close honestly', () => {
    const none = buildReport({ parsed: parseResults({ eventsText: null, doneText: null, errorsText: null }), fileName: 'x.exe', allowInternet: false, limitSec: 60, ended: 'host-limit', screenshotFiles: [] }, en)
    expect(none.outcome).toBe('no-data')
    const cut = buildReport({ parsed: parseResults({ eventsText: fixtureText, doneText: null, errorsText: null }), fileName: 'x.exe', allowInternet: false, limitSec: 60, ended: 'host-limit', screenshotFiles: [] }, en)
    expect(cut.outcome).toBe('time-limit-closed')
  })
  it('exports text that carries the disclaimer and the hash', () => {
    const text = reportToText(rep, { fileName: 'x.exe', sha256: 'AB', startedAt: 't', allowInternet: false, limitSec: 60, signature: null }, en)
    expect(text).toMatch(/does not prove a file is safe/)
    expect(text).toMatch(/SHA-256: AB/)
  })
  it('cleans control characters and caps length', () => {
    expect(cleanText('a\u0000b\nc')).toBe('a b c')
    expect(cleanText('x'.repeat(500), 10)).toBe('xxxxxxxxxx...')
  })
})

describe('saferun.json', () => {
  it('rejects extra fields and a bad version', () => {
    expect(saferunFileSchema.safeParse({ version: 1, runs: [] }).success).toBe(true)
    expect(saferunFileSchema.safeParse({ version: 2, runs: [] }).success).toBe(false)
    expect(saferunFileSchema.safeParse({ version: 1, runs: [], extra: 1 }).success).toBe(false)
  })
})
