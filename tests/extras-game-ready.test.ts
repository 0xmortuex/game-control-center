/** The Doctor's game-readiness rows: pure functions of facts; rows only, nothing changed. */
import { describe, expect, it } from 'vitest'
import { gameReadyChecks, monthsBetween, nvidiaVersion, type GameReadyFacts } from '../src/main/extras/game-ready'

const NOW = new Date('2026-10-14T12:00:00Z')
const facts = (over: Partial<GameReadyFacts> = {}): GameReadyFacts => ({
  backgroundAppsDisabled: null,
  gpus: [{ name: 'NVIDIA GeForce RTX 4070', vendor: 'NVIDIA', version: '32.0.15.6094', date: '2026-08-01' }],
  display: { current: { width: 2560, height: 1440, bitsPerPixel: 32, refreshHz: 165 }, supportedHz: [60, 144, 165] },
  displayError: null,
  gpuPreferences: [],
  ...over
})
const run = (f: GameReadyFacts, gameExes: string[] = []) => gameReadyChecks({ facts: { ok: true, value: f }, gameExes, now: NOW })
const byId = (rows: ReturnType<typeof run>, id: string) => rows.find((r) => r.id === id)

describe('graphics driver', () => {
  it('shows NVIDIA\'s own version number and passes while the driver is under a year old', () => {
    const r = byId(run(facts()), 'gpu-driver-0')
    expect(r?.status).toBe('pass')
    expect(r?.detail).toContain('560.94')
  })

  it('warns over 12 months and never offers a download', () => {
    const r = byId(run(facts({ gpus: [{ name: 'NVIDIA GeForce GTX 1060', vendor: 'NVIDIA', version: '30.0.14.7212', date: '2025-06-01' }] })), 'gpu-driver-0')
    expect(r?.status).toBe('warn')
    expect(r?.todo).toMatch(/does not download/)
    expect(r?.detail).toMatch(/\d+ months old/)
  })

  it('says the age is unknown when Windows gives no date', () => {
    const r = byId(run(facts({ gpus: [{ name: 'Some GPU', vendor: 'X', version: '1.2.3.4', date: null }] })), 'gpu-driver-0')
    expect(r?.status).toBe('pass')
    expect(r?.detail).toMatch(/not known/)
  })

  it('counts whole months and converts the NVIDIA version', () => {
    expect(monthsBetween(new Date('2025-10-15'), new Date('2026-10-14'))).toBe(11)
    expect(monthsBetween(new Date('2025-10-14'), new Date('2026-10-14'))).toBe(12)
    expect(nvidiaVersion('31.0.15.3623')).toBe('536.23')
    expect(nvidiaVersion('weird')).toBeNull()
  })
})

describe('refresh rate and background apps', () => {
  it('warns when Windows runs a lower rate than the display offers', () => {
    const r = byId(run(facts({ display: { current: { width: 2560, height: 1440, bitsPerPixel: 32, refreshHz: 60 }, supportedHz: [60, 144, 165] } })), 'refresh-rate')
    expect(r?.status).toBe('warn')
    expect(r?.detail).toMatch(/60 Hz.*up to 165 Hz/)
  })

  it('passes at the highest offered rate', () => {
    expect(byId(run(facts()), 'refresh-rate')?.status).toBe('pass')
  })

  it('reports why the display could not be read', () => {
    const r = byId(run(facts({ display: null, displayError: 'EnumDisplaySettings failed' })), 'refresh-rate')
    expect(r?.status).toBe('warn')
    expect(r?.detail).toContain('EnumDisplaySettings failed')
  })

  it('describes the background apps state without turning the Windows default into a warning', () => {
    expect(byId(run(facts()), 'background-apps')?.status).toBe('pass')
    expect(byId(run(facts({ backgroundAppsDisabled: 1 })), 'background-apps')?.detail).toMatch(/not allowed/)
  })
})

describe('graphics preference per game', () => {
  it('reads Settings > Graphics for each game by file name', () => {
    const r = byId(run(facts({ gpuPreferences: [{ path: 'C:\\Games\\CS2\\bin\\win64\\cs2.exe', preference: 2 }] }), ['cs2.exe', 'roblox.exe']), 'gpu-preference')
    expect(r?.status).toBe('pass')
    expect(r?.detail).toContain('cs2.exe: high performance')
    expect(r?.detail).toContain('roblox.exe: not set')
  })

  it('warns only on a PC with two adapters where a game is set to power saving', () => {
    const hybrid = facts({
      gpus: [
        { name: 'Intel(R) UHD Graphics', vendor: 'Intel', version: '31.0.101.5186', date: '2026-07-01' },
        { name: 'NVIDIA GeForce RTX 4060 Laptop GPU', vendor: 'NVIDIA', version: '32.0.15.6094', date: '2026-07-01' }
      ],
      gpuPreferences: [{ path: 'C:\\g\\game.exe', preference: 1 }]
    })
    expect(byId(run(hybrid, ['game.exe']), 'gpu-preference')?.status).toBe('warn')
    expect(byId(run({ ...hybrid, gpus: hybrid.gpus.slice(1) }, ['game.exe']), 'gpu-preference')?.status).toBe('pass')
  })
})

describe('a failed read', () => {
  it('becomes one row that says why, never a pass', () => {
    const rows = gameReadyChecks({ facts: { ok: false, error: 'powershell timed out' }, gameExes: [], now: NOW })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ status: 'warn', group: 'game-ready' })
    expect(rows[0]?.detail).toContain('powershell timed out')
  })
})
