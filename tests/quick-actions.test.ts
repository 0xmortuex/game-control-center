/**
 * Quick actions: the state each action shows, which are available and why not, the hotkey rules
 * (reserved keys, duplicates, "taken by another app"), and that a button, a hotkey and the tray
 * all call the same existing code.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  buildQuickActions,
  checkQuickHotkey,
  createDefaultQuickFile,
  findQuickProblems,
  quickBypassProfile,
  quickFileSchema,
  type QuickFile,
  type QuickState
} from '../src/shared/quick-actions'
import { QuickService, type QuickDeps } from '../src/main/quick/service'
import { buildTrayMenu, type TrayActions } from '../src/main/tray'
import type { AppStatus } from '../src/shared/types'
import { legacyDefaultData } from './legacy-data'
import { i18nFor } from '../src/shared/i18n'

const { t } = i18nFor('en')

const data = legacyDefaultData()
const noop = (): void => undefined

function status(over: Partial<AppStatus> = {}, bypass: Partial<AppStatus['bypass']> = {}): AppStatus {
  return {
    safeMode: false,
    helper: { state: 'connected', message: null, elevated: true, presentMon: null },
    bypass: { state: 'stopped', profileId: null, pid: null, startedAt: null, externalPids: [], autoStartedFor: null, message: null, ...bypass },
    boost: { active: null, last: null, pendingGameId: null },
    gamma: { active: 'off', restoredOnStartup: false, error: null },
    overlay: { visible: false, fps: 'unavailable', fpsNote: '' },
    hotkeys: { overlay: null, gamma: null, crosshair: null },
    crosshair: { visible: false, source: null, presetName: null, gameName: null, displayLabel: null, displayHow: null, error: null },
    runningGames: [],
    dnsSnapshotAt: null,
    lastError: null,
    ...over
  }
}

function state(over: Partial<QuickState> = {}): QuickState {
  return {
    file: createDefaultQuickFile(),
    problems: { bypass: null, 'boost-restore': null, mic: null },
    sounds: { stopAllHotkey: null, stopAllProblem: null, playing: 0 },
    mic: { phase: 'idle', running: false, engineFound: true, blocked: false },
    loadError: null,
    ...over
  }
}

const view = (id: string, s: AppStatus, st: QuickState) => buildQuickActions({ status: s, data, state: st }, t).find((v) => v.id === id)

describe('what each action shows', () => {
  it('lists the seven actions in a fixed order', () => {
    expect(buildQuickActions({ status: status(), data, state: state() }, t).map((v) => v.id)).toEqual(['bypass', 'boost-restore', 'gamma', 'crosshair', 'overlay', 'sounds-stop', 'mic'])
  })

  it('bypass: off -> Start <profile>, running -> Stop with the profile name', () => {
    expect(view('bypass', status(), state())).toMatchObject({ on: false, stateText: 'Off', verb: 'Start Roblox (owner preset)', available: true })
    expect(view('bypass', status({}, { state: 'running', profileId: 'discord', pid: 5 }), state())).toMatchObject({ on: true, stateText: 'Running: Discord', verb: 'Stop', available: true })
  })

  it('bypass: a winws started outside the app is left alone, and the reason is given', () => {
    const v = view('bypass', status({}, { state: 'external', externalPids: [19616] }), state())
    expect(v).toMatchObject({ available: false, stateText: 'Running outside the app' })
    expect(v?.unavailableReason).toMatch(/19616/)
  })

  it('bypass: busy and safe-mode states cannot be clicked', () => {
    expect(view('bypass', status({}, { state: 'starting' }), state())?.available).toBe(false)
    const safe = view('bypass', status({ safeMode: true }), state())
    expect(safe).toMatchObject({ available: false })
    expect(safe?.unavailableReason).toMatch(/Safe mode/)
  })

  it('bypass uses the chosen profile, else the first', () => {
    const file: QuickFile = { ...createDefaultQuickFile(), bypassProfileId: 'discord' }
    expect(quickBypassProfile(data, file)).toEqual({ id: 'discord', name: 'Discord' })
    expect(quickBypassProfile(data, { ...file, bypassProfileId: 'gone' })?.id).toBe('roblox')
    expect(quickBypassProfile({ ...data, bypassProfiles: [] }, file)).toBeNull()
    expect(view('bypass', status(), state({ file }))?.verb).toBe('Start Discord')
  })

  it('restore boost is only available while a boost is active', () => {
    expect(view('boost-restore', status(), state())).toMatchObject({ available: false, on: false, unavailableReason: 'No boost is active.' })
    const active = status({ boost: { active: { gameId: 'roblox', gameName: 'Roblox', startedAt: '', errors: [] }, last: null, pendingGameId: null } })
    expect(view('boost-restore', active, state())).toMatchObject({ available: true, on: true, stateText: 'Boosting Roblox' })
  })

  it('gamma, crosshair and overlay show their state and keep the hotkeys they always had', () => {
    const s = status({ gamma: { active: 'light', restoredOnStartup: false, error: null }, overlay: { visible: true, fps: 'unavailable', fpsNote: '' }, hotkeys: { overlay: null, gamma: 'taken', crosshair: null } })
    expect(view('gamma', s, state())).toMatchObject({ on: true, stateText: 'Light', verb: 'Turn off', hotkey: { accelerator: 'CommandOrControl+Shift+G', where: 'settings', problem: 'taken' } })
    expect(view('overlay', s, state())).toMatchObject({ on: true, verb: 'Hide', hotkey: { where: 'settings' } })
    expect(view('crosshair', s, state())).toMatchObject({ on: false, stateText: 'Hidden', verb: 'Show' })
  })

  it('stop all sounds shows what plays, and the hotkey that lives on the Sounds page', () => {
    const v = view('sounds-stop', status(), state({ sounds: { stopAllHotkey: 'Alt+S', stopAllProblem: 'x', playing: 2 } }))
    expect(v).toMatchObject({ stateText: '2 playing', hotkey: { accelerator: 'Alt+S', where: 'sounds', problem: 'x' } })
    expect(view('sounds-stop', status(), state({ sounds: null }))).toMatchObject({ available: false })
  })

  it('the microphone action exists only when the engine does', () => {
    expect(view('mic', status(), state())).toMatchObject({ on: false, verb: 'Start', available: true })
    expect(view('mic', status(), state({ mic: { phase: 'ready', running: true, engineFound: true, blocked: false } }))).toMatchObject({ on: true, verb: 'Stop', stateText: 'Processing' })
    expect(view('mic', status(), state({ mic: { phase: 'idle', running: false, engineFound: false, blocked: false } }))).toBeUndefined()
    expect(view('mic', status(), state({ mic: null }))).toBeUndefined()
    expect(view('mic', status(), state({ mic: { phase: 'starting', running: false, engineFound: true, blocked: false } }))).toMatchObject({ available: false })
    const blocked = view('mic', status(), state({ mic: { phase: 'idle', running: false, engineFound: true, blocked: true } }))
    expect(blocked?.unavailableReason).toMatch(/micboost\.exe/)
  })
})

describe('hotkey rules', () => {
  const others = [
    { name: 'the overlay hotkey', accelerator: 'CommandOrControl+Shift+O' },
    { name: 'the sound "Airhorn"', accelerator: 'Alt+1' }
  ]
  const file = (h: Partial<QuickFile['hotkeys']>): QuickFile => ({ ...createDefaultQuickFile(), hotkeys: { ...createDefaultQuickFile().hotkeys, ...h } })

  it('refuses keys Windows or every program owns', () => {
    expect(checkQuickHotkey('Alt+F4', 'bypass', file({}), others, t)).toMatch(/closes the active window/)
    expect(checkQuickHotkey('CommandOrControl+C', 'bypass', file({}), others, t)).toMatch(/copy/)
    expect(checkQuickHotkey('Super+B', 'bypass', file({}), others, t)).toMatch(/Windows key/)
  })

  it('refuses a key another action uses, naming it, in any spelling', () => {
    expect(checkQuickHotkey('Ctrl+Shift+O', 'mic', file({}), others, t)).toBe('Ctrl + Shift + O is already used by the overlay hotkey.')
    expect(checkQuickHotkey('Alt+1', 'mic', file({}), others, t)).toMatch(/the sound "Airhorn"/)
    expect(checkQuickHotkey('Alt+B', 'mic', file({ bypass: 'Alt+B' }), others, t)).toMatch(/"Bypass" quick action/)
  })

  it('lets an action keep its own key', () => {
    expect(checkQuickHotkey('Alt+B', 'bypass', file({ bypass: 'Alt+B' }), others, t)).toBeNull()
  })

  it('accepts a free key', () => {
    expect(checkQuickHotkey('Alt+Shift+B', 'bypass', file({}), others, t)).toBeNull()
  })

  it('finds problems in a stored file: the later user of a clash is the one flagged', () => {
    const problems = findQuickProblems(file({ bypass: 'Alt+B', mic: 'Control+Alt+B', 'boost-restore': 'Alt+1' }), others, t)
    expect(problems.get('bypass')).toBeUndefined()
    expect(problems.has('mic')).toBe(false) // a different key (Ctrl+Alt+B)
    expect(problems.get('boost-restore')).toMatch(/Airhorn/)
  })

  it('the file schema refuses the same key twice', () => {
    const r = quickFileSchema.safeParse(file({ bypass: 'Alt+B', mic: 'Alt+B' }))
    expect(r.success).toBe(false)
  })
})

describe('the service', () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-quick-'))
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  function make(over: Partial<QuickDeps> = {}) {
    const calls: string[] = []
    const registered = new Map<string, () => void>()
    const refuse = new Set<string>()
    const errors: string[] = []
    let st = status()
    let mic: QuickState['mic'] = { phase: 'idle', running: false, engineFound: true, blocked: false }
    const deps: QuickDeps = {
      filePath: path.join(dir, 'quick.json'),
      hotkeysOff: null,
      registrar: {
        register: (a, cb) => {
          if (refuse.has(a)) return false
          registered.set(a, cb)
          return true
        },
        unregister: (a) => void registered.delete(a)
      },
      data: () => data,
      status: () => st,
      sounds: () => ({ stopAllHotkey: null, stopAllProblem: null, playing: 0 }),
      soundHotkeys: () => [],
      mic: () => mic,
      startBypass: async (id) => void calls.push(`startBypass ${id}`),
      stopBypass: async () => void calls.push('stopBypass'),
      restoreBoost: async () => {
        calls.push('restoreBoost')
        return []
      },
      toggleGamma: () => void calls.push('gamma'),
      toggleCrosshair: () => void calls.push('crosshair'),
      toggleOverlay: () => void calls.push('overlay'),
      stopSounds: async () => void calls.push('stopSounds'),
      startMic: async () => void calls.push('startMic'),
      stopMic: async () => void calls.push('stopMic'),
      reportError: (m) => void errors.push(m),
      changed: noop,
      ...over
    }
    const service = new QuickService(deps)
    return { service, calls, registered, refuse, errors, setStatus: (s: AppStatus) => void (st = s), setMic: (m: QuickState['mic']) => void (mic = m) }
  }

  it('runs each action through the existing calls', async () => {
    const t = make()
    await t.service.run('bypass')
    await t.service.run('gamma')
    await t.service.run('crosshair')
    await t.service.run('overlay')
    await t.service.run('sounds-stop')
    await t.service.run('mic')
    expect(t.calls).toEqual(['startBypass roblox', 'gamma', 'crosshair', 'overlay', 'stopSounds', 'startMic'])
  })

  it('stops a running bypass and a running microphone instead of starting', async () => {
    const t = make()
    t.setStatus(status({}, { state: 'running', profileId: 'roblox', pid: 1 }))
    t.setMic({ phase: 'ready', running: true, engineFound: true, blocked: false })
    await t.service.run('bypass')
    await t.service.run('mic')
    expect(t.calls).toEqual(['stopBypass', 'stopMic'])
  })

  it('refuses an unavailable action with the reason instead of doing something', async () => {
    const t = make()
    await expect(t.service.run('boost-restore')).rejects.toThrow('No boost is active.')
    t.setMic({ phase: 'idle', running: false, engineFound: false, blocked: false })
    await expect(t.service.run('mic')).rejects.toThrow(/engine was not found/)
    expect(t.calls).toEqual([])
  })

  it('a restore with problems raises them', async () => {
    const t = make({ restoreBoost: async () => ['resume 12: access denied'] })
    t.setStatus(status({ boost: { active: { gameId: 'roblox', gameName: 'Roblox', startedAt: '', errors: [] }, last: null, pendingGameId: null } }))
    await expect(t.service.run('boost-restore')).rejects.toThrow(/access denied/)
  })

  it('registers the saved hotkeys, and pressing one runs the action', async () => {
    const t = make()
    t.service.setHotkey('bypass', 'Alt+Shift+B')
    t.service.setHotkey('mic', 'Alt+Shift+M')
    expect([...t.registered.keys()].sort()).toEqual(['Alt+Shift+B', 'Alt+Shift+M'])
    t.registered.get('Alt+Shift+B')?.()
    await new Promise((r) => setTimeout(r, 0))
    expect(t.calls).toEqual(['startBypass roblox'])
  })

  it('a hotkey press that fails is reported, not lost', async () => {
    const t = make({ startBypass: async () => Promise.reject(new Error('helper not installed')) })
    t.service.setHotkey('bypass', 'Alt+Shift+B')
    t.registered.get('Alt+Shift+B')?.()
    await new Promise((r) => setTimeout(r, 0))
    expect(t.errors).toEqual(['Quick action "Bypass": helper not installed'])
  })

  it('says a key is taken by another app, per key, and keeps the others working', () => {
    const t = make()
    t.refuse.add('Alt+Shift+M')
    t.service.setHotkey('bypass', 'Alt+Shift+B')
    const s = t.service.setHotkey('mic', 'Alt+Shift+M')
    expect(s.problems.mic).toBe('Alt + Shift + M is already taken by another app; choose another key.')
    expect(s.problems.bypass).toBeNull()
    expect([...t.registered.keys()]).toEqual(['Alt+Shift+B'])
  })

  it('refuses at set time: a reserved key, the overlay key, a sound key, another quick key', () => {
    const t = make({ soundHotkeys: () => [{ name: 'the sound "Airhorn"', accelerator: 'Alt+1' }] })
    expect(() => t.service.setHotkey('bypass', 'Alt+F4')).toThrow(/closes the active window/)
    expect(() => t.service.setHotkey('bypass', 'CommandOrControl+Shift+O')).toThrow(/overlay hotkey/)
    expect(() => t.service.setHotkey('bypass', 'Alt+1')).toThrow(/Airhorn/)
    t.service.setHotkey('bypass', 'Alt+Shift+B')
    expect(() => t.service.setHotkey('mic', 'Alt+Shift+B')).toThrow(/"Bypass" quick action/)
    // Nothing was saved by a refusal.
    expect(t.service.state().file.hotkeys.mic).toBeNull()
  })

  it('clearing a hotkey unregisters it', () => {
    const t = make()
    t.service.setHotkey('bypass', 'Alt+Shift+B')
    t.service.setHotkey('bypass', null)
    expect(t.registered.size).toBe(0)
  })

  it('registers nothing when hotkeys are off (safe mode) and says why per key', () => {
    const t = make({ hotkeysOff: 'Hotkeys are off in safe mode.' })
    const s = t.service.setHotkey('bypass', 'Alt+Shift+B')
    expect(t.registered.size).toBe(0)
    expect(s.problems.bypass).toBe('Hotkeys are off in safe mode.')
  })

  it('applyHotkeys after another module cleared every shortcut registers them again', () => {
    const t = make()
    t.service.setHotkey('bypass', 'Alt+Shift+B')
    t.registered.clear() // what registerHotkeys' unregisterAll does
    t.service.applyHotkeys()
    expect(t.registered.has('Alt+Shift+B')).toBe(true)
  })

  it('persists in quick.json (own file, own version) and survives a reopen', () => {
    make().service.setHotkey('bypass', 'Alt+Shift+B')
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'quick.json'), 'utf8'))
    expect(raw).toMatchObject({ version: 1, hotkeys: { bypass: 'Alt+Shift+B', mic: null } })
    expect(make().service.state().file.hotkeys.bypass).toBe('Alt+Shift+B')
  })

  it('a damaged quick.json is kept, refuses changes, and can be reset', () => {
    fs.writeFileSync(path.join(dir, 'quick.json'), '{ nope')
    const t = make()
    expect(t.service.state().loadError).toMatch(/not valid JSON/)
    expect(() => t.service.setHotkey('bypass', 'Alt+Shift+B')).toThrow(/Keep a copy and start fresh/)
    t.service.resetBroken()
    expect(t.service.state().loadError).toBeNull()
  })

  it('choosing a bypass profile that does not exist is refused', () => {
    const t = make()
    expect(() => t.service.setBypassProfile('nope')).toThrow(/does not exist/)
    expect(t.service.setBypassProfile('discord').file.bypassProfileId).toBe('discord')
  })
})

describe('the tray shows the hotkeys beside its items', () => {
  const actions: TrayActions = { show: noop, startBypass: noop, stopBypass: noop, toggleOverlay: noop, toggleCrosshair: noop, toggleGamma: noop, restoreBoost: noop, quit: noop }
  it('adds an accelerator hint that the menu does not register', () => {
    const menu = buildTrayMenu(status(), data, { ...actions, hotkeys: { overlay: 'CommandOrControl+Shift+O', restoreBoost: 'Alt+Shift+R', bypass: null } })
    const overlay = menu.find((i) => i.label === 'Overlay')
    expect(overlay).toMatchObject({ accelerator: 'CommandOrControl+Shift+O', registerAccelerator: false })
    expect(menu.find((i) => i.label === 'Restore boost now')).toMatchObject({ accelerator: 'Alt+Shift+R', registerAccelerator: false })
    expect(menu.find((i) => i.label === 'Stop bypass')?.accelerator).toBeUndefined()
    expect(menu.find((i) => i.label === 'Gamma light')?.accelerator).toBeUndefined()
  })
})
