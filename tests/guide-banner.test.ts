/**
 * The status banner on the Advanced boost: it must name the game being edited AND the game (if any)
 * the tweaks are applied to, because they are often not the same one.
 */
import { describe, expect, it } from 'vitest'
import { i18nFor } from '../src/shared/i18n'
import { advancedBanner as bannerWith, alreadyOnHint, showAlreadyOnHint, type BannerInput } from '../src/renderer/src/pages/guide-logic'

const { t } = i18nFor('en')
const advancedBanner = (i: BannerInput) => bannerWith(i, t)
const ALREADY_ON_HINT = alreadyOnHint(t)

const base: BannerInput = {
  selectedName: 'Arc Raiders',
  selectedRunning: false,
  tweakCount: 4,
  autoOn: false,
  session: null,
  runningNames: [],
  last: null
}

describe('advanced boost banner', () => {
  it('says which game is applied and which is being edited (the case from the screenshots)', () => {
    const b = advancedBanner({ ...base, session: { gameName: 'Roblox', persistentOnly: false, itemCount: 4, errors: [] }, runningNames: ['Roblox'] })
    expect(b.tone).toBe('ok')
    expect(b.title).toBe('Applied now to Roblox (running). You are editing Arc Raiders (not running).')
    expect(b.body).toContain('4 changes recorded')
    expect(b.body).toContain('Only one game is boosted at a time')
  })

  it('is plain when the applied game is the selected one', () => {
    const b = advancedBanner({ ...base, selectedRunning: true, runningNames: ['Arc Raiders'], session: { gameName: 'Arc Raiders', persistentOnly: false, itemCount: 1, errors: [] } })
    expect(b.title).toBe('Applied now to Arc Raiders (running).')
    expect(b.body).toContain('1 change recorded')
    expect(b.title).not.toContain('editing')
  })

  it('says so when the applied game has already exited and is being put back', () => {
    const b = advancedBanner({ ...base, session: { gameName: 'Roblox', persistentOnly: false, itemCount: 2, errors: [] }, runningNames: [] })
    expect(b.title).toContain('Roblox (exited, being put back)')
  })

  it('warns when something failed', () => {
    const b = advancedBanner({ ...base, session: { gameName: 'Roblox', persistentOnly: false, itemCount: 2, errors: ['helper missing'] }, runningNames: ['Roblox'] })
    expect(b.tone).toBe('warn')
    expect(b.body).toContain('Problems: helper missing')
  })

  it('names the game a leftover flag belongs to', () => {
    const b = advancedBanner({ ...base, session: { gameName: 'Roblox', persistentOnly: true, itemCount: 1, errors: [] } })
    expect(b.title).toBe('Left on for Roblox until you undo it. You are editing Arc Raiders (not running).')
    expect(b.body).toContain('Restore everything now')
  })

  it('nothing applied and the game is not running: says so and what to do', () => {
    const b = advancedBanner(base)
    expect(b.tone).toBe('info')
    expect(b.title).toBe('Nothing is applied. Arc Raiders is not running.')
    expect(b.body).toContain('Start Arc Raiders, then press Apply now')
    expect(b.body).toContain('Apply when the game starts')
  })

  it('nothing applied, not running, auto on: says it applies by itself', () => {
    expect(advancedBanner({ ...base, autoOn: true }).body).toContain('applies by itself when it starts')
  })

  it('nothing applied, not running, no preset: asks for a preset first', () => {
    expect(advancedBanner({ ...base, tweakCount: 0 }).body).toBe('Choose a preset, then start the game.')
  })

  it('nothing applied and the game is running: points at Apply now', () => {
    const b = advancedBanner({ ...base, selectedRunning: true })
    expect(b.title).toBe('Nothing is applied yet. Arc Raiders is running.')
    expect(b.body).toBe('Press Apply now to use the tweaks you chose.')
  })

  it('keeps the last restore line when nothing is applied', () => {
    const b = advancedBanner({ ...base, last: { gameName: 'Roblox', errors: [], notes: [] } })
    expect(b.body).toContain('Last restore (Roblox): everything was put back.')
    const c = advancedBanner({ ...base, last: { gameName: 'Roblox', errors: ['x failed'], notes: ['n'] } })
    expect(c.body).toContain('x failed n')
  })
})

describe('"already on" explanation', () => {
  const already = { reason: 'Already 100% on the active plan.' }
  it('shows when most of a long Left alone list is already set', () => {
    expect(showAlreadyOnHint([already, already, already, { reason: 'x is not running.' }])).toBe(true)
  })
  it('stays away for a short list or when the reasons are something else', () => {
    expect(showAlreadyOnHint([already, already])).toBe(false)
    expect(showAlreadyOnHint([{ reason: 'a is not running.' }, { reason: 'b is not running.' }, { reason: 'c is not running.' }, already])).toBe(false)
  })
  it('says why in one plain sentence', () => {
    expect(ALREADY_ON_HINT).toContain('already has these set the good way')
    expect(ALREADY_ON_HINT).toContain('nothing to change')
  })
})
