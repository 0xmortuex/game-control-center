import { describe, expect, it } from 'vitest'
import { IpcValidationError, validateIpcArgs } from '../src/main/ipc-validation'
import { applySettingsPatch, MAX_USER_CROSSHAIRS, removeCrosshair, upsertCrosshair, upsertGame } from '../src/main/store'
import { buildTrayMenu, type TrayActions } from '../src/main/tray'
import { DEFAULT_CROSSHAIR_SPEC } from '../src/shared/crosshair-presets'
import type { AppStatus } from '../src/shared/types'
import { legacyDefaultData } from './legacy-data'

describe('crosshair IPC arguments', () => {
  it('accepts a valid design and refuses a broken one', () => {
    expect(validateIpcArgs('crosshair:preview', [DEFAULT_CROSSHAIR_SPEC])).toEqual([DEFAULT_CROSSHAIR_SPEC])
    expect(() => validateIpcArgs('crosshair:preview', [{ ...DEFAULT_CROSSHAIR_SPEC, armLength: 400 }])).toThrow(IpcValidationError)
    expect(() => validateIpcArgs('crosshair:encode', [{ style: 'cross' } as never])).toThrow(IpcValidationError)
  })

  it('saved crosshairs need a name and may not take a stock id', () => {
    const ok = { id: 'user-a', name: 'Mine', spec: DEFAULT_CROSSHAIR_SPEC }
    expect(validateIpcArgs('crosshair:save', [ok])).toEqual([ok])
    expect(() => validateIpcArgs('crosshair:save', [{ ...ok, id: 'stock-x' }])).toThrow(IpcValidationError)
    expect(() => validateIpcArgs('crosshair:save', [{ ...ok, name: '' }])).toThrow(IpcValidationError)
    expect(() => validateIpcArgs('crosshair:save', [{ ...ok, extra: 1 } as never])).toThrow(IpcValidationError)
  })

  it('ids, text and file names are bounded', () => {
    expect(() => validateIpcArgs('crosshair:show', ['../x'])).toThrow(IpcValidationError)
    expect(() => validateIpcArgs('crosshair:delete', ['Not An Id'])).toThrow(IpcValidationError)
    expect(() => validateIpcArgs('crosshair:decode', ['x'.repeat(20001)])).toThrow(IpcValidationError)
    expect(() => validateIpcArgs('crosshair:copy', [''])).toThrow(IpcValidationError)
    expect(() => validateIpcArgs('crosshair:exportFile', ['', DEFAULT_CROSSHAIR_SPEC])).toThrow(IpcValidationError)
    expect(validateIpcArgs('crosshair:importFile', [])).toEqual([])
  })

  it('the crosshair settings go through settings:update strictly', () => {
    const c = legacyDefaultData().settings.crosshair
    expect(validateIpcArgs('settings:update', [{ crosshair: { ...c, offsetX: 12 } }])).toEqual([{ crosshair: { ...c, offsetX: 12 } }])
    expect(() => validateIpcArgs('settings:update', [{ crosshair: { ...c, offsetX: 5000 } }])).toThrow(IpcValidationError)
    expect(() => validateIpcArgs('settings:update', [{ crosshair: { ...c, sneaky: true } as never }])).toThrow(IpcValidationError)
  })
})

describe('saved crosshairs in the store', () => {
  const c = (id: string, name = id) => ({ id, name, spec: DEFAULT_CROSSHAIR_SPEC })

  it('adds, renames in place, and deletes', () => {
    let d = upsertCrosshair(legacyDefaultData(), c('user-a', 'A'))
    d = upsertCrosshair(d, c('user-b', 'B'))
    d = upsertCrosshair(d, c('user-a', 'A renamed'))
    expect(d.crosshairs.map((x) => x.name)).toEqual(['A renamed', 'B'])
    d = removeCrosshair(d, 'user-a')
    expect(d.crosshairs.map((x) => x.id)).toEqual(['user-b'])
    // undo of a delete = saving the same crosshair again
    d = upsertCrosshair(d, c('user-a', 'A renamed'))
    expect(d.crosshairs).toHaveLength(2)
  })

  it('says so when deleting something that is not there or a stock crosshair', () => {
    expect(() => removeCrosshair(legacyDefaultData(), 'stock-ring-white')).toThrow(/stock crosshairs cannot be deleted/)
  })

  it('has a limit and says it', () => {
    let d = legacyDefaultData()
    for (let i = 0; i < MAX_USER_CROSSHAIRS; i++) d = upsertCrosshair(d, c(`user-${i}`))
    expect(() => upsertCrosshair(d, c('user-extra'))).toThrow(/already have 100/)
    expect(() => upsertCrosshair(d, c('user-3', 'renamed'))).not.toThrow()
  })

  it('a game cannot be set to show a crosshair that does not exist; a hidden choice is allowed', () => {
    const d = legacyDefaultData()
    const g = d.games[0]
    if (!g) throw new Error('no game')
    expect(() => upsertGame(d, { ...g, crosshair: { presetId: 'user-nope', show: true } })).toThrow(/does not exist/)
    expect(() => upsertGame(d, { ...g, crosshair: { presetId: 'stock-ring-white', show: true } })).not.toThrow()
  })

  it('the default crosshair must exist', () => {
    const d = legacyDefaultData()
    const set = (id: string | null): unknown => applySettingsPatch(d, { crosshair: { ...d.settings.crosshair, defaultPresetId: id } })
    expect(() => set('user-nope')).toThrow(/does not exist/)
    expect(() => set('stock-ring-white')).not.toThrow()
    expect(() => set(null)).not.toThrow()
  })
})

describe('tray', () => {
  const noop = (): void => undefined
  const actions: TrayActions = { show: noop, startBypass: noop, stopBypass: noop, toggleOverlay: noop, toggleCrosshair: noop, toggleGamma: noop, restoreBoost: noop, quit: noop }
  const status = (visible: boolean): AppStatus => ({
    safeMode: false,
    helper: { state: 'connected', message: null, elevated: true, presentMon: null },
    bypass: { state: 'stopped', profileId: null, pid: null, startedAt: null, externalPids: [], autoStartedFor: null, message: null },
    boost: { active: null, last: null, pendingGameId: null },
    gamma: { active: 'off', restoredOnStartup: false, error: null },
    overlay: { visible: false, fps: 'unavailable', fpsNote: '' },
    crosshair: { visible, source: visible ? 'manual' : null, presetName: null, gameName: null, displayLabel: null, displayHow: null, error: null },
    hotkeys: { overlay: null, gamma: null, crosshair: null },
    runningGames: [],
    dnsSnapshotAt: null,
    lastError: null
  })

  it('has a Crosshair checkbox that follows the state', () => {
    const off = buildTrayMenu(status(false), legacyDefaultData(), actions).find((i) => i.label === 'Crosshair')
    const on = buildTrayMenu(status(true), legacyDefaultData(), actions).find((i) => i.label === 'Crosshair')
    expect(off?.type).toBe('checkbox')
    expect(off?.checked).toBe(false)
    expect(on?.checked).toBe(true)
  })
})
