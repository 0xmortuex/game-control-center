import { describe, expect, it } from 'vitest'
import { buildTrayMenu, bypassLabel, menuText, type TrayActions } from '../src/main/tray'
import { createDefaultData } from '../src/main/store'
import type { AppStatus } from '../src/shared/types'

const status = (over: Partial<AppStatus['bypass']> = {}, extra: Partial<AppStatus> = {}): AppStatus => ({
  safeMode: false,
  helper: { state: 'connected', message: null, elevated: true, presentMon: null },
  bypass: { state: 'stopped', profileId: null, pid: null, startedAt: null, externalPids: [], autoStartedFor: null, message: null, ...over },
  boost: { active: null, last: null, pendingGameId: null },
  gamma: { active: 'off', restoredOnStartup: false, error: null },
  overlay: { visible: false, fps: 'unavailable', fpsNote: '' },
  hotkeys: { overlay: null, gamma: null, crosshair: null },
  crosshair: { visible: false, source: null, presetName: null, gameName: null, displayLabel: null, displayHow: null, error: null },
  runningGames: [],
  dnsSnapshotAt: null,
  lastError: null,
  ...extra
})

const noop = (): void => undefined
const actions: TrayActions = { show: noop, startBypass: noop, stopBypass: noop, toggleOverlay: noop, toggleCrosshair: noop, toggleGamma: noop, restoreBoost: noop, quit: noop }

describe('tray menu', () => {
  const data = createDefaultData()

  it('describes the bypass state', () => {
    expect(bypassLabel(status(), data)).toBe('Bypass: off')
    expect(bypassLabel(status({ state: 'running', profileId: 'roblox', pid: 42 }), data)).toBe('Bypass: Roblox (owner preset) (PID 42)')
    expect(bypassLabel(status({ state: 'external', externalPids: [19616] }), data)).toBe('Bypass: running outside the app (PID 19616)')
  })

  it('only offers start when nothing runs, and stop when the app runs it', () => {
    const stopped = buildTrayMenu(status(), data, actions)
    expect(stopped.find((i) => i.label === 'Start Roblox (owner preset)')?.enabled).toBe(true)
    expect(stopped.find((i) => i.label === 'Stop bypass')?.enabled).toBe(false)
    const external = buildTrayMenu(status({ state: 'external', externalPids: [1] }), data, actions)
    expect(external.find((i) => i.label === 'Start Roblox (owner preset)')?.enabled).toBe(false)
    const running = buildTrayMenu(status({ state: 'running', pid: 5, profileId: 'roblox' }), data, actions)
    expect(running.find((i) => i.label === 'Stop bypass')?.enabled).toBe(true)
  })

  it('reflects overlay, gamma and boost toggles', () => {
    const m = buildTrayMenu(
      status({}, { overlay: { visible: true, fps: 'unavailable', fpsNote: '' }, gamma: { active: 'light', restoredOnStartup: false, error: null } }),
      data,
      actions
    )
    expect(m.find((i) => i.label === 'Overlay')?.checked).toBe(true)
    expect(m.find((i) => i.label === 'Gamma light')?.checked).toBe(true)
    expect(m.find((i) => i.label === 'Restore boost now')?.enabled).toBe(false)
  })

  it('doubles "&" in names it puts in the menu, so Windows does not turn it into a mnemonic', () => {
    expect(menuText('Rock & Roll')).toBe('Rock && Roll')
    const withAmp = {
      ...data,
      bypassProfiles: [...data.bypassProfiles, { id: 'rr', name: 'Rock & Roll', args: ['--wf-tcp=443'], builtIn: false }]
    }
    const labels = buildTrayMenu(status({ state: 'running', pid: 7, profileId: 'rr' }), withAmp, actions).map((i) => i.label)
    expect(labels).toContain('Start Rock && Roll')
    expect(labels).toContain('Bypass: Rock && Roll (PID 7)')
  })
})
