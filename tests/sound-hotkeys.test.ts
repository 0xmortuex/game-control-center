import { describe, expect, it } from 'vitest'
import { createDefaultSoundsFile, type SoundsFile } from '../src/shared/sounds'
import { checkAssignment, collectBindings, findProblems, normalizeAccelerator, ownerKey, reservedReason } from '../src/shared/sound-hotkeys'
import { i18nFor } from '../src/shared/i18n'

const en = i18nFor('en')

const app = [
  { name: 'the overlay hotkey', accelerator: 'CommandOrControl+Shift+O' },
  { name: 'the gamma hotkey', accelerator: 'CommandOrControl+Shift+G' }
]

function withSounds(): SoundsFile {
  const f = createDefaultSoundsFile()
  f.categories = [{ id: 'memes', name: 'Memes', nextHotkey: 'Alt+N', randomHotkey: null, color: 'slate' }]
  f.sounds = [
    { id: 's-a', name: 'A', categoryId: 'memes', file: { path: 'C:\\a.mp3', copied: false }, volume: 1, hotkey: 'Control+Shift+1', loop: false, trimStartMs: null, trimEndMs: null, durationMs: null, color: 'violet', route: 'both', favourite: false },
    { id: 's-b', name: 'B', categoryId: null, file: { path: 'C:\\b.mp3', copied: false }, volume: 1, hotkey: null, loop: false, trimStartMs: null, trimEndMs: null, durationMs: null, color: 'cyan', route: 'both', favourite: false }
  ]
  f.settings.stopAllHotkey = 'CommandOrControl+Shift+X'
  return f
}

describe('accelerator normalising', () => {
  it('treats Ctrl, Control and CommandOrControl as one key and ignores modifier order and case', () => {
    expect(normalizeAccelerator('Ctrl+Shift+A')).toBe(normalizeAccelerator('shift+control+a'))
    expect(normalizeAccelerator('CommandOrControl+Alt+F5')).toBe(normalizeAccelerator('Alt+Ctrl+F5'))
    expect(normalizeAccelerator('Ctrl+A')).not.toBe(normalizeAccelerator('Ctrl+Shift+A'))
  })
})

describe('OS-reserved combinations', () => {
  it('refuses the ones Windows or every editor owns', () => {
    expect(reservedReason('Alt+F4', en.t)).toMatch(/closes the active window/i)
    expect(reservedReason('Super+L', en.t)).toMatch(/Windows/)
    expect(reservedReason('Super+D', en.t)).toMatch(/Windows/)
    expect(reservedReason('CommandOrControl+C', en.t)).toMatch(/copy/i)
    expect(reservedReason('Ctrl+V', en.t)).toMatch(/paste/i)
    expect(reservedReason('Control+Alt+Delete', en.t)).toMatch(/Ctrl \+ Alt \+ Delete/)
  })
  it('lets ordinary combinations through', () => {
    expect(reservedReason('CommandOrControl+Shift+1', en.t)).toBeNull()
    expect(reservedReason('Alt+F5', en.t)).toBeNull()
    expect(reservedReason('Ctrl+Alt+7', en.t)).toBeNull()
  })
})

describe('collecting and checking bindings', () => {
  it('lists every hotkey with its owner', () => {
    const b = collectBindings(withSounds())
    expect(b.map((x) => ownerKey(x.owner)).sort()).toEqual(['category-next:memes', 'sound:s-a', 'stop-all'])
  })

  it('refuses a key another sound already has, naming it', () => {
    const f = withSounds()
    const msg = checkAssignment('Ctrl+Shift+1', { kind: 'sound', id: 's-b' }, f, app, en.t)
    expect(msg).toMatch(/already used by the sound "A"/)
  })

  it('allows keeping the same key on the same owner', () => {
    expect(checkAssignment('Control+Shift+1', { kind: 'sound', id: 's-a' }, withSounds(), app, en.t)).toBeNull()
  })

  it('refuses the overlay and gamma hotkeys and the stop-all key', () => {
    const f = withSounds()
    expect(checkAssignment('Ctrl+Shift+O', { kind: 'sound', id: 's-b' }, f, app, en.t)).toMatch(/overlay hotkey/)
    expect(checkAssignment('Ctrl+Shift+G', { kind: 'sound', id: 's-b' }, f, app, en.t)).toMatch(/gamma hotkey/)
    expect(checkAssignment('Ctrl+Shift+X', { kind: 'sound', id: 's-b' }, f, app, en.t)).toMatch(/Stop all/)
  })

  it('refuses reserved combinations before anything else', () => {
    expect(checkAssignment('Alt+F4', { kind: 'sound', id: 's-b' }, withSounds(), app, en.t)).toMatch(/closes the active window/i)
  })

  it('finds problems already in a loaded file (second user of a key is flagged)', () => {
    const f = withSounds()
    f.settings.stopAllHotkey = 'Ctrl+Shift+O'
    const p = findProblems(f, app, en.t)
    expect(p.get('stop-all')).toMatch(/overlay hotkey/)
    expect(p.has('sound:s-a')).toBe(false)
  })
})
