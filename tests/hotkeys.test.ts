import { describe, expect, it } from 'vitest'
import { registerHotkeys, type ShortcutRegistrar } from '../src/main/hotkeys'

function fakeRegistrar(taken: string[] = []) {
  const registered = new Map<string, () => void>()
  let clears = 0
  const registrar: ShortcutRegistrar = {
    register: (accel, fn) => {
      if (taken.includes(accel)) return false
      registered.set(accel, fn)
      return true
    },
    unregisterAll: () => {
      clears += 1
      registered.clear()
    }
  }
  return { registrar, registered, clears: () => clears }
}

const handlers = { overlay: () => undefined, gamma: () => undefined, crosshair: () => undefined }

describe('registering the hotkeys', () => {
  it('registers all three and reports no problem', () => {
    const f = fakeRegistrar()
    const r = registerHotkeys(
      { overlay: 'CommandOrControl+Shift+O', gamma: 'CommandOrControl+Shift+G', crosshair: 'CommandOrControl+Shift+X' },
      handlers,
      null,
      f.registrar
    )
    expect(r).toEqual({ overlay: null, gamma: null, crosshair: null })
    expect([...f.registered.keys()].sort()).toEqual(['CommandOrControl+Shift+G', 'CommandOrControl+Shift+O', 'CommandOrControl+Shift+X'])
    expect(f.clears()).toBe(1)
  })

  it('calls the right handler', () => {
    const f = fakeRegistrar()
    const calls: string[] = []
    registerHotkeys(
      { overlay: 'CommandOrControl+Shift+O', gamma: 'CommandOrControl+Shift+G', crosshair: 'CommandOrControl+Shift+X' },
      { overlay: () => calls.push('overlay'), gamma: () => calls.push('gamma'), crosshair: () => calls.push('crosshair') },
      null,
      f.registrar
    )
    f.registered.get('CommandOrControl+Shift+X')?.()
    expect(calls).toEqual(['crosshair'])
  })

  it('says a key is taken by another app, and still registers the others', () => {
    const f = fakeRegistrar(['CommandOrControl+Shift+X'])
    const r = registerHotkeys(
      { overlay: 'CommandOrControl+Shift+O', gamma: 'CommandOrControl+Shift+G', crosshair: 'CommandOrControl+Shift+X' },
      handlers,
      null,
      f.registrar
    )
    expect(r.crosshair).toBe('Ctrl + Shift + X is already taken by another app; choose another in Settings.')
    expect(r.overlay).toBeNull()
    expect(r.gamma).toBeNull()
    expect(f.registered.size).toBe(2)
  })

  it('two features on the same key: both are told, neither is registered, the third still is', () => {
    const f = fakeRegistrar()
    const r = registerHotkeys(
      { overlay: 'CommandOrControl+Shift+O', gamma: 'CommandOrControl+Shift+G', crosshair: 'CommandOrControl+Shift+O' },
      handlers,
      null,
      f.registrar
    )
    expect(r.overlay).toBe('Overlay and crosshair use the same hotkey; pick two different ones.')
    expect(r.crosshair).toBe('Overlay and crosshair use the same hotkey; pick two different ones.')
    expect(r.gamma).toBeNull()
    expect([...f.registered.keys()]).toEqual(['CommandOrControl+Shift+G'])
  })

  it('treats Ctrl and CommandOrControl and letter case as the same key', () => {
    const f = fakeRegistrar()
    const r = registerHotkeys({ overlay: 'Ctrl+Shift+O', gamma: 'CommandOrControl+Shift+G', crosshair: 'Control+Shift+O' }, handlers, null, f.registrar)
    expect(r.overlay).toMatch(/same hotkey/)
    expect(r.crosshair).toMatch(/same hotkey/)
  })

  it('names all three when all share a key, and keeps the old overlay/gamma wording', () => {
    const f = fakeRegistrar()
    const same = { overlay: 'Alt+Shift+K', gamma: 'Alt+Shift+K', crosshair: 'Alt+Shift+K' }
    expect(registerHotkeys(same, handlers, null, f.registrar).crosshair).toBe('Overlay, gamma and crosshair use the same hotkey; pick two different ones.')
    const two = registerHotkeys({ overlay: 'Alt+Shift+K', gamma: 'Alt+Shift+K', crosshair: 'Alt+Shift+X' }, handlers, null, f.registrar)
    expect(two.overlay).toBe('Overlay and gamma use the same hotkey; pick two different ones.')
    expect(two.crosshair).toBeNull()
  })

  it('a disabled reason (safe mode) is reported for every key and nothing is registered', () => {
    const f = fakeRegistrar()
    const r = registerHotkeys(
      { overlay: 'CommandOrControl+Shift+O', gamma: 'CommandOrControl+Shift+G', crosshair: 'CommandOrControl+Shift+X' },
      handlers,
      'Hotkeys are off in safe mode.',
      f.registrar
    )
    expect(r).toEqual({ overlay: 'Hotkeys are off in safe mode.', gamma: 'Hotkeys are off in safe mode.', crosshair: 'Hotkeys are off in safe mode.' })
    expect(f.registered.size).toBe(0)
  })
})
