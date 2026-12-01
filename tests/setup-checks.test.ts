/** Boost page setup checks: pure parser and rows from fake PowerShell output; the service turns a failing reader into "unknown". */
import { describe, expect, it } from 'vitest'
import {
  gameDiskChecks,
  maxHzAtCurrent,
  mediaKind,
  memoryIntegrityCheck,
  parseSetupFacts,
  ramSpeedCheck,
  refreshRateChecks,
  setupChecks,
  SetupParseError,
  type DisplayFact,
  type Fact,
  type SetupSnapshot
} from '../src/main/setup/checks'
import { parseStorage, type DiskFact } from '../src/main/health/parse'
import { SetupChecksService, type SetupReaders } from '../src/main/setup/service'

const ok = <T>(value: T): Fact<T> => ({ ok: true, value })
const fail = <T>(error: string): Fact<T> => ({ ok: false, error })

const mode = (width: number, height: number, refreshHz: number) => ({ width, height, bitsPerPixel: 32, refreshHz })

/** A 144 Hz panel: 1920x1080 at 60/120/144, and a lower resolution that goes higher (must not count). */
const panel144 = (currentHz: number): DisplayFact => ({
  device: '\\\\.\\DISPLAY1',
  primary: true,
  current: mode(1920, 1080, currentHz),
  modes: [mode(1920, 1080, 60), mode(1920, 1080, 120), mode(1920, 1080, 144), mode(1280, 720, 165), mode(1920, 1080, 1)]
})

const script = (json: object): string => `WARNING: something noisy\r\nGCCSETUP1 ${JSON.stringify(json)}\r\n`
const goodScript = (over: Record<string, unknown> = {}): string =>
  script({
    ram: { rows: [{ slot: 'DIMM0', speed: 3200, configured: 3200 }], err: null },
    guard: { running: [0], err: null },
    parts: { rows: [{ letter: 'C', disk: 0 }, { letter: 'd', disk: 1 }], err: null },
    ...over
  })

const storage = (rows: object[]): string => `GCCHEALTH1 ${JSON.stringify(rows)}`
const disks = (media0: string, media1: string): DiskFact[] =>
  parseStorage(storage([{ id: '0', name: 'Samsung SSD 970', media: media0, health: 'Healthy' }, { id: '1', name: 'WDC WD10EZEX', media: media1, health: 'Healthy' }]))

describe('refresh rate', () => {
  it('flags a 144 Hz panel running at 60 Hz and points at the advanced display page', () => {
    const [r] = refreshRateChecks(ok([panel144(60)]))
    expect(r?.verdict).toBe('problem')
    expect(r?.status).toBe('warn')
    expect(r?.detail).toContain('60 Hz')
    expect(r?.detail).toContain('144 Hz')
    expect(r?.todo).toContain('144 Hz')
    expect(r?.settingsUri).toBe('ms-settings:display-advanced')
  })

  it('is ok at the highest rate, and only counts rates at the current resolution', () => {
    expect(maxHzAtCurrent(panel144(144))).toBe(144)
    const [r] = refreshRateChecks(ok([panel144(144)]))
    expect(r?.verdict).toBe('ok')
    expect(r?.todo).toBeNull()
    expect(r?.settingsUri).toBeNull()
  })

  it('does not call 59 vs 60 Hz a mistake', () => {
    const d: DisplayFact = { ...panel144(59), modes: [mode(1920, 1080, 59), mode(1920, 1080, 60)] }
    expect(refreshRateChecks(ok([d]))[0]?.verdict).toBe('ok')
  })

  it('gives one row per display', () => {
    const second: DisplayFact = { ...panel144(144), device: '\\\\.\\DISPLAY2', primary: false }
    const rows = refreshRateChecks(ok([panel144(60), second]))
    expect(rows.map((r) => r.verdict)).toEqual(['problem', 'ok'])
    expect(rows[0]?.title).toContain('main display')
  })

  it('is unknown with the real error when the displays cannot be read, and when no rate is listed', () => {
    const [r] = refreshRateChecks(fail('EnumDisplaySettings failed'))
    expect(r?.verdict).toBe('unknown')
    expect(r?.detail).toContain('EnumDisplaySettings failed')
    const none: DisplayFact = { ...panel144(60), modes: [] }
    expect(refreshRateChecks(ok([none]))[0]?.verdict).toBe('unknown')
    expect(refreshRateChecks(ok([]))[0]?.verdict).toBe('unknown')
  })
})

describe('RAM speed', () => {
  it('flags 2133 configured against 3200 rated as a hint, not a certainty, with a BIOS fix and no settings page', () => {
    const facts = parseSetupFacts(goodScript({ ram: { rows: [{ slot: 'A', speed: 3200, configured: 2133 }, { slot: 'B', speed: 3200, configured: 2133 }], err: null } }))
    const r = ramSpeedCheck(facts.ram)
    expect(r.verdict).toBe('problem')
    expect(r.detail).toContain('2,133')
    expect(r.detail).toContain('3,200')
    expect(r.detail).toMatch(/hint, not proof/)
    expect(r.todo).toMatch(/XMP|EXPO/)
    expect(r.todo).toMatch(/cannot change this/)
    expect(r.settingsUri).toBeNull()
  })

  it('is ok when configured matches, but says that does not prove XMP is on', () => {
    const r = ramSpeedCheck(parseSetupFacts(goodScript()).ram)
    expect(r.verdict).toBe('ok')
    expect(r.detail).toMatch(/does not prove/)
  })

  it('treats 2666 vs 2667 as rounding and a configured speed above the rating as ok', () => {
    expect(ramSpeedCheck(ok([{ slot: 'A', speed: 2667, configured: 2666 }])).verdict).toBe('ok')
    expect(ramSpeedCheck(ok([{ slot: 'A', speed: 2133, configured: 3200 }])).verdict).toBe('ok')
  })

  it('is unknown when speeds are missing (0 or absent), when there are no modules, and when WMI fails', () => {
    const missing = parseSetupFacts(goodScript({ ram: { rows: { slot: 'A', speed: 0, configured: null }, err: null } }))
    expect(ramSpeedCheck(missing.ram).verdict).toBe('unknown')
    expect(ramSpeedCheck(ok([])).verdict).toBe('unknown')
    const failed = parseSetupFacts(goodScript({ ram: { rows: null, err: 'Access denied' } }))
    const r = ramSpeedCheck(failed.ram)
    expect(r.verdict).toBe('unknown')
    expect(r.detail).toContain('Access denied')
  })
})

describe('memory integrity', () => {
  const regOff = ok({ present: true as const, type: 'REG_DWORD', data: 0 })
  const regOn = ok({ present: true as const, type: 'REG_DWORD', data: 1 })

  it('is a problem when HVCI runs, with the security trade-off and the Windows Security page', () => {
    const r = memoryIntegrityCheck(parseSetupFacts(goodScript({ guard: { running: [1, 2], err: null } })).guardRunning, regOn)
    expect(r.verdict).toBe('problem')
    expect(r.todo).toMatch(/trade-off/)
    expect(r.todo).toMatch(/less protected/)
    expect(r.settingsUri).toBe('ms-settings:windowsdefender')
  })

  it('is ok when HVCI is off', () => {
    const r = memoryIntegrityCheck(parseSetupFacts(goodScript()).guardRunning, regOff)
    expect(r.verdict).toBe('ok')
  })

  it('says "after the next restart" when the registry has it on but it is not running yet', () => {
    const r = memoryIntegrityCheck(ok([0]), regOn)
    expect(r.verdict).toBe('problem')
    expect(r.detail).toMatch(/next restart/)
  })

  it('a single running service (an object, not a list) is read as a list', () => {
    const facts = parseSetupFacts(goodScript({ guard: { running: 2, err: null } }))
    expect(facts.guardRunning).toEqual({ ok: true, value: [2] })
  })

  it('falls to the registry when Win32_DeviceGuard fails and names that error; unknown only when both fail', () => {
    const g = fail<number[]>('Invalid namespace')
    const on = memoryIntegrityCheck(g, regOn)
    expect(on.verdict).toBe('problem')
    expect(on.detail).toContain('Invalid namespace')
    const off = memoryIntegrityCheck(g, ok({ present: false as const }))
    expect(off.verdict).toBe('ok')
    expect(off.detail).toContain('Invalid namespace')
    const both = memoryIntegrityCheck(g, fail('reg.exe failed'))
    expect(both.verdict).toBe('unknown')
    expect(both.detail).toContain('Invalid namespace')
    expect(both.detail).toContain('reg.exe failed')
  })
})

describe('games on a hard disk', () => {
  const parts = parseSetupFacts(goodScript()).partitions
  const game = (folders: string[]) => ok([{ id: 'cs2', name: 'Counter-Strike 2', folders }])

  it('maps the media type and never calls Unspecified an HDD', () => {
    expect(mediaKind('HDD')).toBe('hdd')
    expect(mediaKind('3')).toBe('hdd')
    expect(mediaKind('SSD')).toBe('ssd')
    expect(mediaKind('4')).toBe('ssd')
    expect(mediaKind('Unspecified')).toBe('unknown')
    expect(mediaKind('0')).toBe('unknown')
    expect(mediaKind('')).toBe('unknown')
  })

  it('flags a game on the HDD (lower-case drive letters are matched too)', () => {
    const [r] = gameDiskChecks(game(['D:\\SteamLibrary\\steamapps\\common\\Counter-Strike Global Offensive']), parts, ok(disks('SSD', 'HDD')))
    expect(r?.verdict).toBe('problem')
    expect(r?.detail).toContain('WDC WD10EZEX')
    expect(r?.todo).toMatch(/SSD/)
    expect(r?.settingsUri).toBeNull()
  })

  it('is ok on an SSD', () => {
    const [r] = gameDiskChecks(game(['C:\\Games\\cs2']), parts, ok(disks('SSD', 'HDD')))
    expect(r?.verdict).toBe('ok')
  })

  it('is unknown, not HDD, when Windows says Unspecified, and when the folder, letter or disk is not known', () => {
    expect(gameDiskChecks(game(['D:\\Games']), parts, ok(disks('SSD', 'Unspecified')))[0]?.verdict).toBe('unknown')
    expect(gameDiskChecks(game([]), parts, ok(disks('SSD', 'HDD')))[0]?.verdict).toBe('unknown')
    expect(gameDiskChecks(game(['\\\\server\\games']), parts, ok(disks('SSD', 'HDD')))[0]?.verdict).toBe('unknown')
    expect(gameDiskChecks(game(['E:\\Games']), parts, ok(disks('SSD', 'HDD')))[0]?.verdict).toBe('unknown')
    const r = gameDiskChecks(game(['C:\\Games']), parts, fail('Get-PhysicalDisk failed'))[0]
    expect(r?.verdict).toBe('unknown')
    expect(r?.detail).toContain('Get-PhysicalDisk failed')
  })

  it('says so when no game is added', () => {
    const rows = gameDiskChecks(ok([]), parts, ok(disks('SSD', 'HDD')))
    expect(rows).toHaveLength(1)
    expect(rows[0]?.verdict).toBe('ok')
  })
})

describe('the script output', () => {
  it('raises on no marker and on garbled JSON', () => {
    expect(() => parseSetupFacts('')).toThrow(SetupParseError)
    expect(() => parseSetupFacts('GCCSETUP1 {nope')).toThrow(SetupParseError)
  })

  it('a script that fails as a whole makes every script row unknown with its error, never ok', () => {
    const s: SetupSnapshot = {
      displays: ok([panel144(144)]),
      facts: fail('powershell.exe timed out'),
      hvciRegistry: ok({ present: false }),
      disks: ok(disks('SSD', 'HDD')),
      games: ok([{ id: 'g', name: 'G', folders: ['C:\\G'] }])
    }
    const rows = setupChecks(s)
    const byId = (id: string) => rows.find((r) => r.id === id)
    expect(byId('ram-speed')?.verdict).toBe('unknown')
    expect(byId('ram-speed')?.detail).toContain('timed out')
    // Registry alone says "not on", and the row names the failure.
    expect(byId('memory-integrity')?.detail).toContain('timed out')
    expect(byId('game-disk-g')?.verdict).toBe('unknown')
    expect(byId('refresh-rate-0')?.verdict).toBe('ok')
  })
})

describe('service', () => {
  const readers = (over: Partial<SetupReaders> = {}): SetupReaders => ({
    displays: () => [panel144(60)],
    script: () => Promise.resolve(goodScript()),
    storage: () => Promise.resolve(storage([{ id: '0', name: 'SSD', media: 'SSD', health: 'Healthy' }])),
    hvciRegistry: () => Promise.resolve({ present: false }),
    games: () => Promise.resolve([]),
    ...over
  })

  it('turns a reader that raises into an unknown row with the error, logs it, and caches the report', async () => {
    const logs: string[] = []
    let calls = 0
    const svc = new SetupChecksService({
      readers: readers({
        displays: () => {
          calls += 1
          throw new Error('user32 failed')
        }
      }),
      now: () => new Date('2026-12-01T10:00:00Z'),
      log: (l) => logs.push(l)
    })
    const r = await svc.get()
    const hz = r.checks.find((c) => c.id === 'refresh-rate')
    expect(hz?.verdict).toBe('unknown')
    expect(hz?.detail).toContain('user32 failed')
    expect(logs.some((l) => l.includes('user32 failed'))).toBe(true)
    await svc.get()
    expect(calls).toBe(1)
    await svc.refresh()
    expect(calls).toBe(2)
  })
})
