import { describe, expect, it } from 'vitest'
import { i18nFor } from '../src/shared/i18n'
import {
  BACKGROUND_ALLOW_LIST,
  PRESETS,
  TWEAKS,
  defaultGameConfig,
  describeAdvancedState,
  isSafeExePath,
  matchingPreset,
  type GameAdvancedConfig,
  type TweakId
} from '../src/shared/boost2'
import {
  analyzeTopology,
  backgroundRefusal,
  buildAdvancedPlan,
  gameTree,
  hasFsoFlag,
  parseCpuSetBuffer,
  parsePowerQuery,
  parseRegQuery,
  withFsoFlag,
  type PlanEnv,
  type ProcRow
} from '../src/main/boost2/logic'

const GAME = { id: 'shooter', name: 'Shooter', exe: 'Shooter.exe' }
const PC: ProcRow[] = [
  { pid: 100, ppid: 50, name: 'steam.exe', path: 'C:\\Steam\\steam.exe' },
  { pid: 200, ppid: 100, name: 'Shooter.exe', path: 'D:\\Games\\Shooter\\Shooter.exe' },
  { pid: 201, ppid: 200, name: 'chrome.exe', path: 'D:\\Games\\Shooter\\crashreporter-browser.exe' }, // child of the game
  { pid: 300, ppid: 1, name: 'chrome.exe', path: 'C:\\Chrome\\chrome.exe' },
  { pid: 301, ppid: 300, name: 'chrome.exe', path: 'C:\\Chrome\\chrome.exe' },
  { pid: 400, ppid: 1, name: 'MsMpEng.exe', path: null },
  { pid: 410, ppid: 1, name: 'EasyAntiCheat.exe', path: null },
  { pid: 420, ppid: 1, name: 'explorer.exe', path: 'C:\\Windows\\explorer.exe' },
  { pid: 500, ppid: 1, name: 'Game Control Center.exe', path: 'C:\\GCC\\Game Control Center.exe' },
  { pid: 600, ppid: 1, name: 'spotify.exe', path: 'C:\\Spotify\\spotify.exe' }
]

function env(over: Partial<PlanEnv> = {}): PlanEnv {
  return {
    procs: PC,
    ownPids: new Set([999]),
    activeScheme: '381b4222-f694-41f0-9685-ff5bb260df2e',
    power: {
      minProcessorState: { ac: 5 },
      usbSelectiveSuspend: { ac: 1 },
      pcieLinkState: { ac: 2 }
    },
    registry: {
      gameDvrEnabled: { present: true, type: 'REG_DWORD', data: 1 },
      appCaptureEnabled: { present: false },
      autoGameMode: { present: true, type: 'REG_DWORD', data: 0 }
    },
    layer: { value: '~ HIGHDPIAWARE' },
    hybrid: { hybrid: false, reliable: true, pCoreIds: [], pCores: 8, eCores: 0, note: 'All cores are the same type.' },
    ...over
  }
}

function cfg(tweaks: TweakId[], bg: string[] = []): GameAdvancedConfig {
  return { ...defaultGameConfig(), tweaks, backgroundApps: bg }
}

describe('catalog and presets', () => {
  it('every tweak has an evidence label and the placebo ones are in no preset', () => {
    for (const t of TWEAKS) expect(['proven', 'situational', 'placebo']).toContain(t.evidence)
    const placebo = TWEAKS.filter((t) => t.evidence === 'placebo').map((t) => t.id)
    expect(placebo).toEqual(expect.arrayContaining(['bg.trimWorkingSet', 'timer.resolution']))
    for (const p of PRESETS) for (const id of placebo) expect(p.tweaks).not.toContain(id)
  })

  it('presets grow Safe < Competitive < Everything and match back by content', () => {
    const [safe, comp, every] = PRESETS
    expect(safe?.tweaks.length).toBeLessThan(comp?.tweaks.length ?? 0)
    expect(comp?.tweaks.length).toBeLessThan(every?.tweaks.length ?? 0)
    for (const t of safe?.tweaks ?? []) expect(comp?.tweaks).toContain(t)
    expect(matchingPreset(safe?.tweaks ?? [])).toBe('safe')
    expect(matchingPreset([...(safe?.tweaks ?? []), 'bg.trimWorkingSet'])).toBeNull()
  })

  it('Safe never touches another program', () => {
    const plan = buildAdvancedPlan(GAME, { ...cfg([...(PRESETS[0]?.tweaks ?? [])]), backgroundApps: ['chrome.exe'] }, env())
    for (const s of plan.steps) {
      if ('pid' in s.spec) expect(s.spec.pid).toBe(200)
    }
  })
})

describe('plan building', () => {
  it('Safe preset: ecoqos off for the game, min processor, game dvr, game mode', () => {
    const plan = buildAdvancedPlan(GAME, cfg([...(PRESETS[0]?.tweaks ?? [])]), env())
    const kinds = plan.steps.map((s) => `${s.tweak}:${s.spec.kind}`)
    expect(kinds).toEqual(
      expect.arrayContaining(['game.ecoQosOff:throttle', 'power.minProcessor:power', 'capture.gameDvrOff:registry', 'capture.gameModeOn:registry'])
    )
    // appCaptureEnabled is absent -> still set to 0; gameDvrEnabled 1 -> 0
    expect(plan.steps.filter((s) => s.tweak === 'capture.gameDvrOff')).toHaveLength(2)
    expect(plan.steps.find((s) => s.tweak === 'power.minProcessor')?.spec).toMatchObject({ kind: 'power', setting: 'minProcessorState', value: 100 })
  })

  it('leaves a value alone that is already right, and says why', () => {
    const plan = buildAdvancedPlan(
      GAME,
      cfg(['power.minProcessor', 'capture.gameModeOn', 'capture.gameDvrOff']),
      env({
        power: { minProcessorState: { ac: 100 } },
        registry: { gameDvrEnabled: { present: true, type: 'REG_DWORD', data: 0 }, appCaptureEnabled: { present: true, type: 'REG_DWORD', data: 0 }, autoGameMode: { present: false } }
      })
    )
    expect(plan.steps).toHaveLength(0)
    expect(plan.skipped.map((s) => s.reason).join('\n')).toMatch(/Already 100%/)
    expect(plan.skipped.map((s) => s.reason).join('\n')).toMatch(/Game Mode is already on/)
  })

  it('skips a power setting the plan does not have, with the reason', () => {
    const plan = buildAdvancedPlan(GAME, cfg(['power.pcieLinkOff']), env({ power: { pcieLinkState: { unavailable: 'setting does not exist' } } }))
    expect(plan.steps).toHaveLength(0)
    expect(plan.skipped[0]?.reason).toMatch(/Not available on this PC/)
  })

  it('does nothing for the game tweaks when it is not running', () => {
    const plan = buildAdvancedPlan(GAME, cfg(['game.ecoQosOff']), env({ procs: PC.filter((p) => p.name !== 'Shooter.exe') }))
    expect(plan.steps).toHaveLength(0)
    expect(plan.skipped[0]?.reason).toMatch(/not running/)
  })

  it('cpu set tweak: only on a reliable hybrid reading', () => {
    const none = buildAdvancedPlan(GAME, cfg(['game.cpuSetPCores']), env())
    expect(none.steps).toHaveLength(0)
    expect(none.skipped[0]?.reason).toMatch(/only one core type/)
    const unreliable = buildAdvancedPlan(GAME, cfg(['game.cpuSetPCores']), env({ hybrid: analyzeTopology(null, 'could not read') }))
    expect(unreliable.steps).toHaveLength(0)
    expect(unreliable.skipped[0]?.reason).toMatch(/could not read/)
    const hybrid = buildAdvancedPlan(GAME, cfg(['game.cpuSetPCores']), env({ hybrid: { hybrid: true, reliable: true, pCoreIds: [256, 258], pCores: 2, eCores: 4, note: '' } }))
    expect(hybrid.steps[0]?.spec).toMatchObject({ kind: 'cpuSet', pid: 200, ids: [256, 258] })
  })

  it('fullscreen flag: keeps existing flags, needs a plain exe path, is persistent', () => {
    const plan = buildAdvancedPlan(GAME, cfg(['game.fullscreenOptOff']), env())
    const s = plan.steps[0]
    expect(s?.persistent).toBe(true)
    expect(s?.spec).toMatchObject({ kind: 'registry', target: 'compatLayer', valueName: 'D:\\Games\\Shooter\\Shooter.exe', data: '~ HIGHDPIAWARE DISABLEDXMAXIMIZEDWINDOWEDMODE' })
    const already = buildAdvancedPlan(GAME, cfg(['game.fullscreenOptOff']), env({ layer: { value: '~ DISABLEDXMAXIMIZEDWINDOWEDMODE' } }))
    expect(already.steps).toHaveLength(0)
    const weird = buildAdvancedPlan(GAME, { ...cfg(['game.fullscreenOptOff']), exePath: '..\\x.exe' }, env({ procs: PC.filter((p) => p.name !== 'Shooter.exe') }))
    expect(weird.steps).toHaveLength(0)
  })

  it('timer tweak is one step', () => {
    const plan = buildAdvancedPlan(GAME, cfg(['timer.resolution']), env())
    expect(plan.steps).toEqual([expect.objectContaining({ tweak: 'timer.resolution', spec: { kind: 'timer', hundredNs: 5000 } })])
  })
})

describe('background apps: the allow-list refuses protected things', () => {
  it('touches an allow-listed app outside the game tree, in EcoQoS and below normal', () => {
    const plan = buildAdvancedPlan(GAME, cfg(['bg.ecoQos'], ['chrome.exe']), env())
    const pids = plan.steps.map((s) => ('pid' in s.spec ? s.spec.pid : 0))
    expect(new Set(pids)).toEqual(new Set([300, 301]))
    expect(plan.steps.filter((s) => s.spec.kind === 'throttle')).toHaveLength(2)
    expect(plan.steps.filter((s) => s.spec.kind === 'priority')).toHaveLength(2)
    // the chrome child of the game (201) and the launcher above it (100) are the game's tree
    expect(pids).not.toContain(201)
    expect(plan.warnings.join('\n')).toMatch(/game's own process tree/)
  })

  it('refuses security, anti-cheat, Windows, this app and the game itself', () => {
    const names = ['MsMpEng.exe', 'EasyAntiCheat.exe', 'explorer.exe', 'Game Control Center.exe', 'Shooter.exe', 'svchost.exe', 'winws.exe', 'notepad.exe']
    for (const n of names) expect(backgroundRefusal(n, 'Shooter.exe')).not.toBeNull()
    const plan = buildAdvancedPlan(GAME, cfg(['bg.ecoQos', 'bg.trimWorkingSet'], names), env())
    expect(plan.steps).toHaveLength(0)
    expect(plan.warnings.filter((w) => /is not touched/.test(w))).toHaveLength(names.length)
  })

  it('every name on the allow-list passes the protection check', () => {
    for (const n of BACKGROUND_ALLOW_LIST) expect(backgroundRefusal(n, 'Shooter.exe')).toBeNull()
  })

  it('never touches this app\'s own PIDs even when the name is allowed', () => {
    const plan = buildAdvancedPlan(GAME, cfg(['bg.ecoQos'], ['spotify.exe']), env({ ownPids: new Set([600]) }))
    expect(plan.steps).toHaveLength(0)
  })

  it('trim is a separate switch', () => {
    const plan = buildAdvancedPlan(GAME, cfg(['bg.trimWorkingSet'], ['spotify.exe']), env())
    expect(plan.steps.map((s) => s.spec.kind)).toEqual(['trim'])
  })

  it('gameTree includes the launcher chain and the children', () => {
    const t = gameTree(PC, [200])
    expect([...t].sort((a, b) => a - b)).toEqual([50, 100, 200, 201])
  })
})

describe('parsers', () => {
  it('parsePowerQuery reads the AC and DC index whatever the language', () => {
    const en = `Power Scheme GUID: 381b4222-f694-41f0-9685-ff5bb260df2e  (Balanced)
  GUID Alias: SCHEME_BALANCED
  Subgroup GUID: 54533251-82be-4824-96c1-47b60b740d00  (Processor power management)
    Power Setting GUID: 893dee8e-2bef-41e0-89c6-b55d0929964c  (Minimum processor state)
      Minimum Possible Setting: 0x00000000
      Maximum Possible Setting: 0x00000064
      Possible Settings increment: 0x00000001
      Possible Settings units: %
    Current AC Power Setting Index: 0x00000005
    Current DC Power Setting Index: 0x00000000
`
    expect(parsePowerQuery(en)).toEqual({ ac: 5, dc: 0 })
    expect(parsePowerQuery(en.replace('Current AC Power Setting Index', 'Indice actuel secteur').replace('Current DC Power Setting Index', 'Indice actuel batterie'))).toEqual({ ac: 5, dc: 0 })
    expect(() => parsePowerQuery('nothing')).toThrow(/did not return/)
  })

  it('parseRegQuery reads DWORD and string values and absence', () => {
    const dword = '\r\nHKEY_CURRENT_USER\\System\\GameConfigStore\r\n    GameDVR_Enabled    REG_DWORD    0x1\r\n\r\n'
    expect(parseRegQuery(dword, 'GameDVR_Enabled')).toEqual({ present: true, type: 'REG_DWORD', data: 1 })
    const sz = '\r\nHKEY_CURRENT_USER\\x\r\n    D:\\Games\\a b\\g.exe    REG_SZ    ~ HIGHDPIAWARE\r\n'
    expect(parseRegQuery(sz, 'D:\\Games\\a b\\g.exe')).toEqual({ present: true, type: 'REG_SZ', data: '~ HIGHDPIAWARE' })
    expect(parseRegQuery(dword, 'Other')).toEqual({ present: false })
  })

  it('compat flag helpers', () => {
    expect(withFsoFlag(null)).toBe('~ DISABLEDXMAXIMIZEDWINDOWEDMODE')
    expect(withFsoFlag('~ RUNASADMIN')).toBe('~ RUNASADMIN DISABLEDXMAXIMIZEDWINDOWEDMODE')
    expect(hasFsoFlag(withFsoFlag('WIN7RTM'))).toBe(true)
    expect(isSafeExePath('D:\\Games\\a.exe')).toBe(true)
    expect(isSafeExePath('\\\\server\\share\\a.exe')).toBe(false)
    expect(isSafeExePath('D:\\Games\\..\\a.exe')).toBe(false)
    expect(isSafeExePath('D:\\Games\\a.bat')).toBe(false)
    expect(isSafeExePath('D:\\Games\\"a".exe')).toBe(false)
  })

  it('analyzeTopology: one class is not hybrid; two classes give one thread per performance core', () => {
    const rec = (id: number, core: number, logical: number, cls: number) => ({ id, coreIndex: core, logicalIndex: logical, efficiencyClass: cls })
    const same = analyzeTopology([rec(256, 0, 0, 0), rec(257, 0, 1, 0)])
    expect(same.hybrid).toBe(false)
    expect(same.reliable).toBe(true)
    const h = analyzeTopology([rec(256, 0, 0, 1), rec(257, 0, 1, 1), rec(258, 1, 2, 1), rec(259, 1, 3, 1), rec(260, 2, 4, 0), rec(261, 3, 5, 0)])
    expect(h).toMatchObject({ hybrid: true, reliable: true, pCoreIds: [256, 258], pCores: 2, eCores: 2 })
    expect(analyzeTopology([]).reliable).toBe(false)
  })

  it('parseCpuSetBuffer parses records and rejects a truncated one', () => {
    const rec = (id: number, core: number, logical: number, cls: number): Uint8Array => {
      const b = new Uint8Array(32)
      const v = new DataView(b.buffer)
      v.setUint32(0, 32, true)
      v.setUint32(4, 0, true)
      v.setUint32(8, id, true)
      v.setUint8(14, logical)
      v.setUint8(15, core)
      v.setUint8(18, cls)
      return b
    }
    const buf = new Uint8Array(64)
    buf.set(rec(256, 0, 0, 1), 0)
    buf.set(rec(258, 1, 2, 0), 32)
    expect(parseCpuSetBuffer(buf, 64)).toEqual([
      { id: 256, coreIndex: 0, logicalIndex: 0, efficiencyClass: 1 },
      { id: 258, coreIndex: 1, logicalIndex: 2, efficiencyClass: 0 }
    ])
    expect(() => parseCpuSetBuffer(buf, 40)).toThrow(/impossible size|ends inside/)
  })
})

describe('describeAdvancedState (for the Doctor)', () => {
  it('says nothing is on, or what is on', () => {
    expect(describeAdvancedState(null, i18nFor('en').t).applied).toBe(false)
    const s = describeAdvancedState({
      gameId: 'g',
      gameName: 'Shooter',
      startedAt: 'x',
      errors: [],
      items: [{ seq: 0, tweak: 'timer.resolution', persistent: false, status: 'applied', spec: { kind: 'timer', hundredNs: 5000 }, before: { kind: 'timer', currentHundredNs: 156250 } }]
    }, i18nFor('en').t)
    expect(s.applied).toBe(true)
    expect(s.appliedTweaks).toEqual(['timer.resolution'])
    expect(s.headline).toMatch(/put back when the game exits/)
  })
})
