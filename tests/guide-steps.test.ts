/**
 * The Game boost "How to use this page" list: which step is done, not yet or blocked, and why,
 * derived from what the page knows. Plain wording is part of the contract (a blocked step must
 * say the reason in words).
 */
import { describe, expect, it } from 'vitest'
import { i18nFor } from '../src/shared/i18n'
import { deriveGuideSteps as stepsWith, GUIDE_TARGETS, nextStep, recommendedSummary as summaryWith, type GuideInput } from '../src/renderer/src/pages/guide-logic'

const { t } = i18nFor('en')
const deriveGuideSteps = (i: GuideInput) => stepsWith(i, t)
const recommendedSummary = (r: Parameters<typeof summaryWith>[0]) => summaryWith(r, t)

const base: GuideInput = {
  gameName: 'Arc Raiders',
  gameCount: 2,
  boostEnabled: true,
  tweaks: ['power.minProcessor', 'game.ecoQosOff', 'capture.gameDvrOff', 'capture.gameModeOn'],
  matchedPreset: 'safe',
  previewed: false,
  gameRunning: true,
  helperConnected: true,
  appliedHere: false,
  appliedElsewhere: null,
  autoOn: false,
  overlayOn: true,
  compareRuns: { off: 0, on: 0 }
}
const by = (i: Partial<GuideInput>) => Object.fromEntries(deriveGuideSteps({ ...base, ...i }).map((s) => [s.id, s]))

describe('guide steps', () => {
  it('always lists the five steps in order', () => {
    expect(deriveGuideSteps(base).map((s) => s.id)).toEqual(['pick', 'preset', 'preview', 'apply', 'compare'])
  })

  it('step 1 names the selected game and says whether its boost is on', () => {
    expect(by({}).pick).toMatchObject({ status: 'done' })
    expect(by({}).pick?.text).toContain('Arc Raiders is selected and its boost is on')
    const off = by({ boostEnabled: false }).pick
    expect(off).toMatchObject({ status: 'todo', action: { kind: 'enable' } })
    expect(off?.text).toContain('switched off')
  })

  it('step 2 is not done until something is switched on, and offers the Safe preset', () => {
    const none = by({ tweaks: [], matchedPreset: null }).preset
    expect(none).toMatchObject({ status: 'todo', action: { kind: 'safePreset' } })
    expect(none?.text).toContain('Safe')
    expect(none?.text).toContain('Competitive')
    expect(none?.text).toContain('Everything situational')
    expect(by({}).preset?.text).toContain('Safe preset is on (4 tweaks)')
    expect(by({ matchedPreset: null, tweaks: ['power.minProcessor'] }).preset?.text).toContain('custom mix')
  })

  it('preview and apply are blocked, with the reason, until a preset is chosen', () => {
    const s = by({ tweaks: [], matchedPreset: null })
    expect(s.preview).toMatchObject({ status: 'blocked' })
    expect(s.preview?.reason).toMatch(/preset first/i)
    expect(s.apply).toMatchObject({ status: 'blocked' })
    expect(s.apply?.reason).toMatch(/preset first/i)
  })

  it('step 3 is done after a preview and says nothing has changed yet', () => {
    expect(by({}).preview).toMatchObject({ status: 'todo', action: { kind: 'preview' } })
    const done = by({ previewed: true }).preview
    expect(done?.status).toBe('done')
    expect(done?.text).toContain('Nothing has changed yet')
  })

  it('step 4 offers Apply now when the game is running', () => {
    expect(by({}).apply).toMatchObject({ status: 'todo', action: { kind: 'apply', label: 'Apply now' } })
  })

  it('step 4 is blocked with "game not running" and points at the auto-apply switch', () => {
    const a = by({ gameRunning: false }).apply
    expect(a?.status).toBe('blocked')
    expect(a?.reason).toBe('Arc Raiders is not running.')
    expect(a?.action).toEqual({ kind: 'scroll', label: 'Show the auto-apply switch', target: GUIDE_TARGETS.auto })
  })

  it('step 4 counts "apply when the game starts" as set up', () => {
    const a = by({ gameRunning: false, autoOn: true }).apply
    expect(a?.status).toBe('done')
    expect(a?.text).toContain('by itself when Arc Raiders starts')
  })

  it('step 4 is blocked when the admin helper is not connected and every chosen tweak needs it', () => {
    const a = by({ helperConnected: false, tweaks: ['power.minProcessor', 'game.ecoQosOff'], matchedPreset: null }).apply
    expect(a?.status).toBe('blocked')
    expect(a?.reason).toContain('admin helper is not connected')
  })

  it('step 4 only warns when the helper is missing but some tweaks do not need it', () => {
    const a = by({ helperConnected: false }).apply
    expect(a?.status).toBe('todo')
    expect(a?.text).toContain('need the admin helper')
  })

  it('step 4 is done when applied here, and blocked by another game that is boosted', () => {
    expect(by({ appliedHere: true }).apply).toMatchObject({ status: 'done', action: null })
    const other = by({ appliedElsewhere: 'Roblox' }).apply
    expect(other?.status).toBe('blocked')
    expect(other?.reason).toContain('Roblox')
  })

  it('step 5 is blocked while the overlay is off and offers to turn it on', () => {
    const c = by({ overlayOn: false }).compare
    expect(c?.status).toBe('blocked')
    expect(c?.reason).toMatch(/overlay is off/i)
    expect(c?.reason).toMatch(/Compare needs its readings/)
    expect(c?.action).toMatchObject({ kind: 'overlay' })
  })

  it('step 5 asks for the game to run, then points at Compare, and is done with runs both ways', () => {
    expect(by({ gameRunning: false }).compare?.reason).toContain('is not running')
    expect(by({}).compare).toMatchObject({ status: 'todo', action: { kind: 'scroll', target: GUIDE_TARGETS.compare } })
    expect(by({ compareRuns: { off: 1, on: 1 } }).compare?.status).toBe('done')
    expect(by({ compareRuns: { off: 2, on: 0 } }).compare?.status).toBe('todo')
    // Runs already recorded count even when the overlay is off now.
    expect(by({ compareRuns: { off: 1, on: 2 }, overlayOn: false }).compare?.status).toBe('done')
  })

  it('nextStep is the first one not done', () => {
    expect(nextStep(deriveGuideSteps({ ...base, tweaks: [], matchedPreset: null }))?.id).toBe('preset')
    expect(nextStep(deriveGuideSteps(base))?.id).toBe('preview')
    expect(nextStep(deriveGuideSteps({ ...base, previewed: true, appliedHere: true, compareRuns: { off: 1, on: 1 } }))).toBeNull()
  })

  it('a single game has no "change game" button', () => {
    expect(by({ gameCount: 1 }).pick?.action).toBeNull()
    expect(by({ gameCount: 2 }).pick?.action).toMatchObject({ kind: 'scroll', target: GUIDE_TARGETS.game })
  })

  it('names what recommended setup set, with auto off unless asked for', () => {
    const lines = recommendedSummary({ gameName: 'Arc Raiders', presetTitle: 'Safe', tweakTitles: ['A', 'B'], boostEnabled: true, auto: false })
    expect(lines[0]).toBe('Safe preset: A, B.')
    expect(lines[1]).toContain('on for Arc Raiders')
    expect(lines[2]).toContain('off')
    expect(recommendedSummary({ gameName: 'X', presetTitle: 'Safe', tweakTitles: [], boostEnabled: true, auto: true })[2]).toContain('on')
  })
})
