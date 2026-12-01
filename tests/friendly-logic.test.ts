import { describe, expect, it } from 'vitest'
import {
  deriveReadyCheck,
  deriveSetupSteps,
  effectiveFavourites,
  effectiveUiMode,
  explainError,
  favouriteNav,
  GLOSSARY,
  hasOwnGame,
  MORE_TOOLS_PAGES,
  NAV_FAVOURITES,
  plainErrorOrNull,
  plainMicEngineError,
  rankPalette,
  setupCardVisible,
  splitNav,
  toggleFavourite,
  type PaletteEntry,
  type ReadyInput,
  type SetupInput
} from '../src/shared/friendly'
import { i18nFor } from '../src/shared/i18n'

const en = i18nFor('en').t
const { t } = i18nFor('en')

const ALL = ['dashboard', 'games', 'library', 'bypass', 'boost', 'network', 'overlay', 'crosshair', 'gamma', 'microphone', 'tools', 'sounds', 'doctor', 'sessions', 'settings']

describe('Simple / Advanced visibility', () => {
  it('a settings file without a mode is Advanced (existing users are unchanged)', () => {
    expect(effectiveUiMode({})).toBe('advanced')
    expect(effectiveUiMode({ uiMode: undefined })).toBe('advanced')
  })
  it('honours an explicit mode', () => {
    expect(effectiveUiMode({ uiMode: 'simple' })).toBe('simple')
    expect(effectiveUiMode({ uiMode: 'advanced' })).toBe('advanced')
  })
  it('Advanced shows every page in the main list', () => {
    const s = splitNav('advanced', ALL, 'dashboard')
    expect(s.primary).toEqual(ALL)
    expect(s.more).toEqual([])
  })
  it('Simple moves the seven tools under More tools and nothing is lost', () => {
    const s = splitNav('simple', ALL, 'dashboard')
    expect(s.more.sort()).toEqual([...MORE_TOOLS_PAGES].sort())
    expect([...s.primary, ...s.more].sort()).toEqual([...ALL].sort())
    for (const p of ['dashboard', 'games', 'boost', 'overlay', 'microphone', 'doctor', 'settings']) expect(s.primary).toContain(p)
    expect(s.moreForcedOpen).toBe(false)
  })
  it('opens More tools when the page being shown lives in it', () => {
    expect(splitNav('simple', ALL, 'network').moreForcedOpen).toBe(true)
    expect(splitNav('simple', ALL, 'settings').moreForcedOpen).toBe(false)
  })
  it('a page that is not in either list (added later) stays in the main list', () => {
    const s = splitNav('simple', [...ALL, 'audio', 'startup'], 'audio')
    expect(s.primary).toContain('audio')
    expect(s.primary).toContain('startup')
  })
})

const okInput: ReadyInput = {
  helper: 'connected',
  gameCount: 2,
  overlayFps: 'presentmon',
  hotkeyProblem: null,
  doctor: { fail: 0, warn: 0, audioFail: 0, audioWarn: 0 },
  lastError: null,
  safeMode: false
}

describe('Ready check', () => {
  it('is Ready with no next step when everything is fine', () => {
    const r = deriveReadyCheck(okInput, t)
    expect(r.state).toBe('ready')
    expect(r.next).toBeNull()
    expect(r.reasons).toEqual([])
  })
  it('is Almost when the helper is not set up, and the one button goes to Settings', () => {
    const r = deriveReadyCheck({ ...okInput, helper: 'not-installed' }, t)
    expect(r.state).toBe('almost')
    expect(r.next).toEqual({ label: 'Set up the admin helper', target: { kind: 'page', page: 'settings' } })
  })
  it('is Needs attention for a helper error and for a Doctor failure', () => {
    expect(deriveReadyCheck({ ...okInput, helper: 'error' }, t).state).toBe('attention')
    const r = deriveReadyCheck({ ...okInput, doctor: { fail: 1, warn: 0, audioFail: 0, audioWarn: 0 } }, t)
    expect(r.state).toBe('attention')
    expect(r.next?.target).toEqual({ kind: 'page', page: 'doctor' })
  })
  it('a microphone engine failure points at the microphone page', () => {
    const r = deriveReadyCheck({ ...okInput, doctor: { fail: 1, warn: 0, audioFail: 1, audioWarn: 0 } }, t)
    expect(r.state).toBe('attention')
    expect(r.next?.target).toEqual({ kind: 'page', page: 'microphone' })
    expect(r.reasons.map((x) => x.id)).toEqual(['mic-engine'])
  })
  it('attention outranks almost, and the first reason decides the button', () => {
    const r = deriveReadyCheck({ ...okInput, helper: 'not-installed', doctor: { fail: 2, warn: 1, audioFail: 0, audioWarn: 0 } }, t)
    expect(r.state).toBe('attention')
    expect(r.next?.label).toBe('Open the Doctor')
    expect(r.reasons.map((x) => x.id)).toEqual(['doctor-fail', 'helper-missing', 'doctor-warn'])
  })
  it('FPS being unavailable only matters once the helper is there to blame', () => {
    expect(deriveReadyCheck({ ...okInput, helper: 'not-installed', overlayFps: 'unavailable' }, t).reasons.map((x) => x.id)).toEqual(['helper-missing'])
    expect(deriveReadyCheck({ ...okInput, overlayFps: 'unavailable' }, t).reasons.map((x) => x.id)).toEqual(['fps'])
  })
  it('a hotkey clash and warnings make it Almost', () => {
    expect(deriveReadyCheck({ ...okInput, hotkeyProblem: 'taken' }, t).state).toBe('almost')
    expect(deriveReadyCheck({ ...okInput, doctor: { fail: 0, warn: 2, audioFail: 0, audioWarn: 0 } }, t).state).toBe('almost')
  })
  it('hotkeys being off in safe mode is not a problem', () => {
    expect(deriveReadyCheck({ ...okInput, helper: 'safe-mode', hotkeyProblem: 'Hotkeys are off in safe mode.', safeMode: true }, t).state).toBe('ready')
  })
  it('works while the Doctor has not been read yet', () => {
    expect(deriveReadyCheck({ ...okInput, doctor: null }, t).state).toBe('ready')
  })
})

const game = (over: Partial<SetupInput['games'][number]> = {}): SetupInput['games'][number] => ({ id: 'roblox', presetId: null, overlay: false, gammaPreset: 'off', boost: { enabled: false }, ...over })
const setupBase: SetupInput = { helper: 'not-installed', games: [game()], overlayVisibleNow: false, overlayEverOn: false, skipped: [] }

describe('Set up card', () => {
  it('a fresh install has three open steps', () => {
    const steps = deriveSetupSteps(setupBase, t)
    expect(steps.map((s) => s.state)).toEqual(['open', 'open', 'open'])
    expect(setupCardVisible(steps, false)).toBe(true)
  })
  it('the seeded Roblox profile does not count as the first game until it is touched', () => {
    expect(hasOwnGame([game()])).toBe(false)
    expect(hasOwnGame([game({ presetId: 'roblox' })])).toBe(true)
    expect(hasOwnGame([game({ boost: { enabled: true } })])).toBe(true)
    expect(hasOwnGame([game(), game({ id: 'cs2' })])).toBe(true)
  })
  it('steps complete from the live state', () => {
    const steps = deriveSetupSteps({ ...setupBase, helper: 'connected', games: [game(), game({ id: 'cs2' })], overlayEverOn: true }, t)
    expect(steps.map((s) => s.state)).toEqual(['done', 'done', 'done'])
    expect(setupCardVisible(steps, false)).toBe(false)
  })
  it('a skipped step does not keep the card open, but a done step wins over a skip', () => {
    const steps = deriveSetupSteps({ ...setupBase, helper: 'connected', skipped: ['helper', 'game', 'overlay'] }, t)
    expect(steps.map((s) => s.state)).toEqual(['done', 'skipped', 'skipped'])
    expect(setupCardVisible(steps, false)).toBe(false)
  })
  it('closing the card hides it', () => {
    expect(setupCardVisible(deriveSetupSteps(setupBase, t), true)).toBe(false)
  })
})

const entries: PaletteEntry[] = [
  { id: 'page:network', label: 'Network', keywords: ['ping', 'dns', 'jitter'], group: 'Pages' },
  { id: 'page:netq', label: 'Network quality monitor', keywords: [], group: 'Pages' },
  { id: 'page:gamma', label: 'Gamma light', keywords: ['brightness'], group: 'Pages' },
  { id: 'page:settings', label: 'Settings', keywords: ['theme', 'hotkeys'], group: 'Pages' },
  { id: 'page:boost', label: 'Game boost', keywords: ['fps', 'speed'], group: 'Pages' },
  { id: 'act:overlay', label: 'Show or hide the overlay', keywords: ['fps'], group: 'Actions' }
]

describe('Quick find ranking', () => {
  it('an empty query lists everything in the given order', () => {
    expect(rankPalette(entries, '').map((e) => e.id)).toEqual(entries.map((e) => e.id))
  })
  it('exact label beats prefix', () => {
    expect(rankPalette(entries, 'network')[0]?.id).toBe('page:network')
  })
  it('a word start beats a keyword hit', () => {
    const ids = rankPalette(entries, 'boost').map((e) => e.id)
    expect(ids[0]).toBe('page:boost')
  })
  it('finds by keyword, case-insensitively', () => {
    expect(rankPalette(entries, 'DNS').map((e) => e.id)).toEqual(['page:network'])
    expect(rankPalette(entries, 'bright').map((e) => e.id)).toEqual(['page:gamma'])
  })
  it('label matches outrank keyword matches', () => {
    // "game": label word start of "Game boost" must come before nothing else; "fps" is a keyword on two entries
    expect(rankPalette(entries, 'game')[0]?.id).toBe('page:boost')
    expect(rankPalette(entries, 'fps').map((e) => e.id)).toEqual(['page:boost', 'act:overlay'])
  })
  it('returns nothing for a query that matches nothing', () => {
    expect(rankPalette(entries, 'zzzz')).toEqual([])
  })
})

describe('Plain-language errors', () => {
  it('turns an access error into a what / what to do pair and keeps the raw text', () => {
    const e = explainError('Start bypass', "EPERM: operation not permitted, open 'C:\\x'", en)
    expect(e.what).toContain('Start bypass did not work')
    expect(e.todo).toContain('admin helper')
    expect(e.detail).toContain('EPERM')
  })
  it('falls back to a generic pair for text it does not know', () => {
    const e = explainError('Restore', 'weird thing 0x80070005', en)
    expect(e.what).toBe('Restore did not work.')
    expect(e.todo).toContain('Doctor')
    expect(e.detail).toBe('weird thing 0x80070005')
  })
  it('handles an empty label', () => {
    expect(explainError('', 'timeout', en).what.startsWith('That did not work')).toBe(true)
  })
  it('explains the microphone and output on different audio systems', () => {
    const raw = 'could not start audio: Error opening Stream: Illegal combination of I/O devices [PaErrorCode -9993]'
    const e = plainErrorOrNull('Start microphone', raw, en)
    expect(e?.what).toContain('Start microphone did not work')
    expect(e?.what).toContain('different Windows audio systems')
    expect(e?.todo).toContain('Send your voice to')
    expect(e?.detail).toBe(raw)
    expect(plainMicEngineError(raw, en)).toContain('different Windows audio systems')
    expect(plainMicEngineError(raw, en)).not.toContain('PaErrorCode')
  })
  it('leaves any other engine error text as it is', () => {
    expect(plainMicEngineError("input_name '[Windows WASAPI] No Such Mic' not found", en)).toBe("input_name '[Windows WASAPI] No Such Mic' not found")
  })
})

describe('Sidebar favourites (Advanced mode)', () => {
  const NAV_IDS = ['dashboard', 'games', 'library', 'bypass', 'boost', 'network', 'overlay', 'crosshair', 'gamma', 'audio', 'tools', 'doctor', 'sessions', 'settings']
  it('keeps the favourites as plain buttons in their own order and puts every other page under More', () => {
    const f = favouriteNav(NAV_IDS, 'dashboard', false, [])
    expect(f.main).toEqual([...NAV_FAVOURITES])
    expect(f.main.length).toBeLessThanOrEqual(6)
    expect(f.more).toEqual(['library', 'boost', 'network', 'crosshair', 'gamma', 'tools', 'doctor', 'sessions'])
    expect([...f.main, ...f.more].sort()).toEqual([...NAV_IDS].sort())
  })
  it('More starts folded and opens when asked', () => {
    expect(favouriteNav(NAV_IDS, 'dashboard', false, []).moreOpen).toBe(false)
    expect(favouriteNav(NAV_IDS, 'dashboard', true, []).moreOpen).toBe(true)
  })
  it('More stays open, and cannot be folded, while the page being shown lives in it', () => {
    const f = favouriteNav(NAV_IDS, 'doctor', false, [])
    expect(f.moreOpen).toBe(true)
    expect(f.moreForcedOpen).toBe(true)
    expect(favouriteNav(NAV_IDS, 'audio', false, []).moreForcedOpen).toBe(false)
  })
  it('marks More when something under it is on, and not for a favourite', () => {
    expect(favouriteNav(NAV_IDS, 'dashboard', false, ['gamma']).moreActive).toBe(true)
    expect(favouriteNav(NAV_IDS, 'dashboard', false, ['bypass']).moreActive).toBe(false)
  })
  it('uses the built-in list until the owner has their own', () => {
    expect(effectiveFavourites({})).toEqual(NAV_FAVOURITES)
    expect(effectiveFavourites({ navFavourites: ['doctor'] })).toEqual(['doctor'])
    expect(effectiveFavourites({ navFavourites: [] })).toEqual([])
  })
  it('starring adds a page at the end, unstarring takes it out, and the list given is not changed', () => {
    const before = ['dashboard', 'games']
    expect(toggleFavourite(before, 'doctor')).toEqual(['dashboard', 'games', 'doctor'])
    expect(toggleFavourite(before, 'dashboard')).toEqual(['games'])
    expect(before).toEqual(['dashboard', 'games'])
  })
  it("shows the owner's own favourites in their order, once each, and skips a page that no longer exists", () => {
    const f = favouriteNav(NAV_IDS, 'dashboard', false, [], ['doctor', 'audio', 'doctor', 'gone'])
    expect(f.main).toEqual(['doctor', 'audio'])
    expect(f.more).not.toContain('doctor')
    expect(f.more).toContain('dashboard')
    expect([...f.main, ...f.more].sort()).toEqual([...NAV_IDS].sort())
  })
  it('with every page starred there is nothing left under More', () => {
    expect(favouriteNav(NAV_IDS, 'dashboard', false, [], NAV_IDS).more).toEqual([])
  })
  it('a page added later lands under More, and a favourite the list does not have is left out', () => {
    expect(favouriteNav([...NAV_IDS, 'battery'], 'dashboard', false, []).more).toContain('battery')
    expect(favouriteNav(['dashboard', 'games'], 'dashboard', false, [])).toMatchObject({ main: ['dashboard', 'games'], more: [] })
  })
})

describe('Glossary', () => {
  it('has a label and a sentence for every term', () => {
    for (const [id, t] of Object.entries(GLOSSARY)) {
      expect(t.label.length, id).toBeGreaterThan(1)
      expect(t.text.length, id).toBeGreaterThan(20)
      expect(/\p{Extended_Pictographic}/u.test(t.text), `${id} has an emoji`).toBe(false)
    }
  })
})
