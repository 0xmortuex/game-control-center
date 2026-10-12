import { describe, expect, it } from 'vitest'
import { buildTrayMenu, type TrayActions } from '../src/main/tray'
import { createDefaultData } from '../src/main/store'
import type { AppStatus } from '../src/shared/types'

const status: AppStatus = {
  safeMode: false,
  helper: { state: 'connected', message: null, elevated: true, presentMon: null },
  bypass: { state: 'stopped', profileId: null, pid: null, startedAt: null, externalPids: [], autoStartedFor: null, message: null },
  boost: { active: null, last: null, pendingGameId: null },
  gamma: { active: 'off', restoredOnStartup: false, error: null },
  overlay: { visible: false, fps: 'unavailable', fpsNote: '' },
  crosshair: { visible: false, source: null, presetName: null, gameName: null, displayLabel: null, displayHow: null, error: null },
  hotkeys: { overlay: null, gamma: null, crosshair: null },
  runningGames: [],
  dnsSnapshotAt: null,
  lastError: null
}
const noop = (): void => undefined
const base: TrayActions = { show: noop, startBypass: noop, stopBypass: noop, toggleOverlay: noop, toggleGamma: noop, toggleCrosshair: noop, restoreBoost: noop, quit: noop }

describe('tray: sound items', () => {
  const data = createDefaultData()

  it('has no sound items when the actions do not offer them (the older menu is unchanged)', () => {
    const labels = buildTrayMenu(status, data, base).map((i) => i.label)
    expect(labels).not.toContain('Sound hotkeys')
    expect(labels).not.toContain('Stop all sounds')
  })

  it('shows the hotkey switch as it is and wires both items', () => {
    const calls: string[] = []
    const menu = buildTrayMenu(status, data, { ...base, sounds: { hotkeysEnabled: true, toggleHotkeys: () => calls.push('toggle'), stopAll: () => calls.push('stop') } })
    const hotkeys = menu.find((i) => i.label === 'Sound hotkeys')
    expect(hotkeys?.type).toBe('checkbox')
    expect(hotkeys?.checked).toBe(true)
    const click = hotkeys?.click as unknown as () => void
    click()
    const stop = menu.find((i) => i.label === 'Stop all sounds')?.click as unknown as () => void
    stop()
    expect(calls).toEqual(['toggle', 'stop'])
    const off = buildTrayMenu(status, data, { ...base, sounds: { hotkeysEnabled: false, toggleHotkeys: noop, stopAll: noop } })
    expect(off.find((i) => i.label === 'Sound hotkeys')?.checked).toBe(false)
  })
})
