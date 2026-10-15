/**
 * An in-memory PC for the safe-mode probe and screenshots (GCC_NLCONTROL_FAKE=1, safe mode only).
 *
 * The actions change a small table instead of the machine, but they write to the REAL change journal
 * and the matching owners put values back through the REAL restore service, so "undo that" is driven
 * through the same History code a real run uses. The anti-cheat gate is the real one.
 */
// nlcontrol: begin
import type { NlGame, NlStartupEntry, PlanStep } from '../../shared/nlcontrol'
import type { JournalEntry, JournalSource } from '../../shared/restore'
import type { ChangeJournal } from '../restore/journal'
import type { RestoreOwner } from '../restore/service'
import type { NlActions } from './service'

export interface FakePcOptions {
  journal: ChangeJournal
  games: () => NlGame[]
  gate: NlActions['gate']
  /** Games treated as running (the probe uses it to show a gate on a game-less step). */
  running?: () => string[]
}

const START: NlStartupEntry[] = [
  { id: 'hkcu-run:ChatClient', name: 'ChatClient', enabled: true, canChange: true, isSelf: false, impact: 'high' },
  { id: 'hkcu-run:CloudSync', name: 'CloudSync', enabled: true, canChange: true, isSelf: false, impact: 'high' },
  { id: 'hkcu-run:Notes', name: 'Notes', enabled: true, canChange: true, isSelf: false, impact: 'low' },
  { id: 'hklm-run:Updater', name: 'Updater', enabled: true, canChange: false, isSelf: false, impact: 'high' }
]

export function createFakePc(o: FakePcOptions): { actions: NlActions; owners: RestoreOwner[]; state: () => Record<string, unknown> } {
  const s = {
    gamma: 'off',
    overlay: false,
    crosshair: false,
    mic: false,
    bypass: false,
    boost: null as string | null,
    hz: {} as Record<string, number>,
    startup: START.map((e) => ({ ...e }))
  }
  const supported = [60, 120, 144, 165]
  const gameName = (id: string): string => o.games().find((g) => g.id === id)?.name ?? id

  function journalled(source: JournalSource, what: string, target: string, before: string, after: string, ref?: Record<string, unknown>): void {
    const id = o.journal.begin({ source, what, target, before, after, reversible: 'yes', persistent: source !== 'boost', ...(ref ? { ref } : {}) })
    o.journal.applied(id)
  }

  const actions: NlActions = {
    games: () => o.games(),
    startup: async () => s.startup.map((e) => ({ ...e })),
    supportedHz: () => [...supported],
    runningGameIds: () => o.running?.() ?? [],
    gate: o.gate,
    availability: async (step: PlanStep) => {
      if (step.action === 'boost.apply') return s.boost ? `A boost for ${gameName(s.boost)} is already active; restore it first.` : null
      if (step.action === 'boost.restore') return s.boost ? null : 'No boost is active.'
      if (step.action === 'startup.disable') {
        const e = s.startup.find((x) => x.id === step.args.entryId)
        if (!e) return 'That start-up app is not in the list any more.'
        if (!e.canChange) return 'Windows needs administrator rights to change that entry.'
        return e.enabled ? null : 'It is already turned off.'
      }
      return null
    },
    describe: async (step) => (step.action === 'boost.apply' ? 'Right now it would close 2 apps, raise the game priority.' : null),
    inverse: async (step) => {
      switch (step.action) {
        case 'overlay.set':
          return s.overlay === step.args.visible ? null : { action: 'overlay.set', args: { visible: !step.args.visible } }
        case 'crosshair.set':
          return s.crosshair === step.args.visible ? null : { action: 'crosshair.set', args: { visible: !step.args.visible } }
        case 'mic.set':
          return s.mic === step.args.on ? null : { action: 'mic.set', args: { on: !step.args.on } }
        case 'bypass.set':
          return s.bypass === step.args.on ? null : { action: 'bypass.set', args: { on: !step.args.on } }
        case 'display.set': {
          const prev = s.hz[step.args.gameId] ?? null
          return prev === step.args.hz ? null : { action: 'display.set', args: { gameId: step.args.gameId, hz: prev } }
        }
        default:
          return null
      }
    },
    perform: async (step: PlanStep) => {
      switch (step.action) {
        case 'gamma.set': {
          const before = s.gamma
          journalled('gamma', `Changed the screen colours (${step.args.mode})`, 'screen colour curve', before, step.args.mode)
          s.gamma = step.args.mode
          return `Screen light is ${step.args.mode}.`
        }
        case 'overlay.set':
          s.overlay = step.args.visible
          return step.args.visible ? 'The overlay is showing.' : 'The overlay is hidden.'
        case 'crosshair.set':
          s.crosshair = step.args.visible
          return step.args.visible ? 'The crosshair is showing.' : 'The crosshair is hidden.'
        case 'mic.set':
          s.mic = step.args.on
          return step.args.on ? 'The microphone engine is running.' : 'The microphone engine is stopped.'
        case 'bypass.set':
          s.bypass = step.args.on
          return step.args.on ? 'The bypass is running.' : 'The bypass is stopped.'
        case 'boost.apply': {
          if (s.boost) throw new Error(`A boost for ${gameName(s.boost)} is already active; restore it first.`)
          journalled('boost', `Closed 2 apps for ${gameName(step.args.gameId)}`, `boost ${step.args.gameId}`, 'running', 'closed', { gameId: step.args.gameId })
          s.boost = step.args.gameId
          return 'Boost applied. It is put back when the game ends, or from the History tab.'
        }
        case 'boost.restore':
          s.boost = null
          return 'The boost was put back.'
        case 'boost2.apply':
          journalled('boost2', `Advanced boost for ${gameName(step.args.gameId)}`, `advanced ${step.args.gameId}`, 'off', 'on')
          return 'Advanced boost applied.'
        case 'boost2.restore':
          return 'The advanced boost was put back.'
        case 'display.set': {
          if (step.args.hz !== null && !supported.includes(step.args.hz)) throw new Error(`${step.args.hz} Hz is not one of the refresh rates this display offers.`)
          s.hz = Object.fromEntries(Object.entries(s.hz).filter(([k]) => k !== step.args.gameId))
          if (step.args.hz !== null) s.hz[step.args.gameId] = step.args.hz
          return step.args.hz === null ? 'The refresh rate for this game is left alone.' : `${step.args.hz} Hz is saved for this game.`
        }
        case 'startup.disable': {
          const e = s.startup.find((x) => x.id === step.args.entryId)
          if (!e) throw new Error('That start-up app is not in the list.')
          journalled('startup', `Turned off "${e.name}" at start-up`, `startup ${e.id}`, 'on', 'off', { changeId: `chg-${e.id}` })
          e.enabled = false
          return 'Turned off at start-up.'
        }
        case 'doctor.check':
          return 'Doctor: 0 to fix, 1 worth a look, 12 fine. Open the Doctor page for the list.'
      }
    }
  }

  const valueOf = (e: JournalEntry): string | null => {
    if (e.source === 'gamma') return s.gamma
    if (e.source === 'startup') {
      const id = e.target.replace(/^startup /, '')
      const x = s.startup.find((y) => y.id === id)
      return x ? (x.enabled ? 'on' : 'off') : null
    }
    if (e.source === 'boost') return s.boost === (e.ref?.['gameId'] as string | undefined) ? 'closed' : 'running'
    return e.after
  }
  const undoOf = (e: JournalEntry): void => {
    if (e.source === 'gamma') s.gamma = e.before
    else if (e.source === 'startup') {
      const x = s.startup.find((y) => y.id === e.target.replace(/^startup /, ''))
      if (x) x.enabled = true
    } else if (e.source === 'boost') s.boost = null
    o.journal.reverted(e.source, e.target, { ok: true })
  }
  const sources: JournalSource[] = ['gamma', 'startup', 'boost', 'boost2', 'display', 'dns', 'mic', 'overlay']
  const owners: RestoreOwner[] = sources.map((source) => ({
    source,
    current: async (e) => valueOf(e),
    hasRecord: async () => true,
    undo: async (e) => undoOf(e)
  }))
  return { actions, owners, state: () => ({ ...s, hz: { ...s.hz }, startup: s.startup.map((e) => ({ ...e })) }) }
}
// nlcontrol: end
