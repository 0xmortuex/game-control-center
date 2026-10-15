/**
 * The real `NlActions`: each step calls the function the app's own page or tray button calls.
 * Nothing here writes a registry value, a setting or a file by itself.
 *
 * The dependencies are narrow interfaces so the wiring in app.ts is a list of one-line lambdas and
 * the tests can pass fakes.
 */
// nlcontrol: begin
import type { GateFeature } from '../../shared/acgate'
import type { DisplayState, StartupList } from '../../shared/extras'
import type { NlGame, NlStartupEntry, PlanStep } from '../../shared/nlcontrol'
import type { QuickActionId, QuickActionView } from '../../shared/quick-actions'
import type { AppStatus, BoostPlan, RestoreResult } from '../../shared/types'
import type { GammaPresetId } from '../../shared/schemas'
import type { NlActions } from './service'

export interface RealActionDeps {
  games(): { id: string; name: string; exe: string }[]
  status(): AppStatus
  /** The quick strip's views (what is available and why not). */
  quickViews(): QuickActionView[]
  quickRun(id: QuickActionId): Promise<void>
  gate: NlActions['gate']
  applyGamma(preset: GammaPresetId): void
  previewBoost(gameId: string): Promise<BoostPlan>
  isEmptyBoostPlan(plan: BoostPlan): boolean
  applyBoost(gameId: string): Promise<void>
  restoreBoost(): Promise<RestoreResult>
  applyAdvanced(gameId: string): Promise<void>
  restoreAdvanced(): Promise<RestoreResult>
  displayState(): DisplayState
  setGameHz(gameId: string, hz: number | null): DisplayState
  startupList(): Promise<StartupList>
  setStartup(entryId: string, enabled: boolean): Promise<StartupList>
  runDoctor(): Promise<{ counts: { pass: number; warn: number; fail: number } }>
}

const noEffect = (what: string): string => `${what} (it was already like that, so nothing changed).`

export function createRealActions(d: RealActionDeps): NlActions {
  const view = (id: QuickActionId): QuickActionView | undefined => d.quickViews().find((v) => v.id === id)

  async function perform(step: PlanStep): Promise<string> {
    switch (step.action) {
      case 'gamma.set': {
        d.applyGamma(step.args.mode as GammaPresetId)
        return step.args.mode === 'off' ? 'Screen light is off.' : `Screen light is ${step.args.mode}.`
      }
      case 'overlay.set': {
        if (d.status().overlay.visible === step.args.visible) return noEffect(step.args.visible ? 'The overlay is showing' : 'The overlay is hidden')
        await d.quickRun('overlay')
        return step.args.visible ? 'The overlay is showing.' : 'The overlay is hidden.'
      }
      case 'crosshair.set': {
        if (d.status().crosshair.visible === step.args.visible) return noEffect(step.args.visible ? 'The crosshair is showing' : 'The crosshair is hidden')
        await d.quickRun('crosshair')
        return step.args.visible ? 'The crosshair is showing.' : 'The crosshair is hidden.'
      }
      case 'mic.set': {
        const v = view('mic')
        if (v === undefined) throw new Error('The microphone engine was not found on this PC.')
        if (v.on === step.args.on) return noEffect(step.args.on ? 'The microphone engine is running' : 'The microphone engine is stopped')
        await d.quickRun('mic')
        return step.args.on ? 'The microphone engine is starting.' : 'The microphone engine is stopped.'
      }
      case 'bypass.set': {
        const v = view('bypass')
        if (v?.on === step.args.on) return noEffect(step.args.on ? 'The bypass is running' : 'The bypass is stopped')
        await d.quickRun('bypass')
        return step.args.on ? 'The bypass is starting.' : 'The bypass is stopped.'
      }
      case 'boost.apply':
        await d.applyBoost(step.args.gameId)
        return 'Boost applied. It is put back when the game ends, or from the History tab.'
      case 'boost.restore': {
        const r = await d.restoreBoost()
        if (r.errors.length > 0) throw new Error(`Restoring the boost had problems: ${r.errors.join('; ')}`)
        return r.notes[0] ?? 'The boost was put back.'
      }
      case 'boost2.apply':
        await d.applyAdvanced(step.args.gameId)
        return 'Advanced boost applied. It is put back when the game ends, or from the History tab.'
      case 'boost2.restore': {
        const r = await d.restoreAdvanced()
        if (r.errors.length > 0) throw new Error(`Restoring the advanced boost had problems: ${r.errors.join('; ')}`)
        return r.notes[0] ?? 'The advanced boost was put back.'
      }
      case 'display.set': {
        d.setGameHz(step.args.gameId, step.args.hz)
        return step.args.hz === null ? 'The refresh rate for this game is left alone.' : `${step.args.hz} Hz is saved for this game; the display switches when it starts.`
      }
      case 'startup.disable': {
        await d.setStartup(step.args.entryId, false)
        return 'Turned off at start-up.'
      }
      case 'doctor.check': {
        const r = await d.runDoctor()
        return `Doctor: ${r.counts.fail} to fix, ${r.counts.warn} worth a look, ${r.counts.pass} fine. Open the Doctor page for the list.`
      }
    }
  }

  return {
    games: (): NlGame[] => d.games().map((g) => ({ id: g.id, name: g.name, exe: g.exe })),
    startup: async (): Promise<NlStartupEntry[]> => {
      const l = await d.startupList()
      return l.entries.map((e) => ({ id: e.id, name: e.name, enabled: e.enabled, canChange: e.canChange, isSelf: e.isSelf, impact: e.impact }))
    },
    supportedHz: () => d.displayState().supportedHz,
    runningGameIds: () => d.status().runningGames.map((g) => g.gameId),
    gate: (gameId: string, features: readonly GateFeature[]) => d.gate(gameId, features),
    availability: async (step) => {
      switch (step.action) {
        case 'mic.set': {
          const v = view('mic')
          if (v === undefined) return 'The microphone engine was not found on this PC.'
          return v.on === step.args.on || v.available ? null : v.unavailableReason
        }
        case 'bypass.set': {
          const v = view('bypass')
          if (v === undefined || v.on === step.args.on) return null
          return v.available ? null : v.unavailableReason
        }
        case 'boost.apply': {
          const active = d.status().boost.active
          if (active) return `A boost for ${active.gameName} is already active; restore it first.`
          const plan = await d.previewBoost(step.args.gameId)
          return d.isEmptyBoostPlan(plan) ? `Nothing to do for ${plan.gameName}: ${plan.warnings.join(' ') || 'no running apps match.'}` : null
        }
        case 'boost.restore':
          return d.status().boost.active ? null : 'No boost is active.'
        case 'startup.disable': {
          const l = await d.startupList()
          const e = l.entries.find((x) => x.id === step.args.entryId)
          if (!e) return 'That start-up app is not in the list any more.'
          if (e.isSelf) return 'That is this app\'s own start-up entry; it is left alone.'
          if (!e.canChange) return e.readOnlyReason ?? 'Windows needs administrator rights to change that entry.'
          return e.enabled ? null : 'It is already turned off.'
        }
        case 'display.set': {
          if (d.status().safeMode) return null
          const hz = step.args.hz
          if (hz !== null && !d.displayState().supportedHz.includes(hz)) return `${hz} Hz is not one of the rates the display offers.`
          return null
        }
        default:
          return null
      }
    },
    describe: async (step) => {
      if (step.action !== 'boost.apply') return null
      try {
        const p = await d.previewBoost(step.args.gameId)
        const parts: string[] = []
        if (p.close.length > 0) parts.push(`close ${p.close.length} app${p.close.length === 1 ? '' : 's'}`)
        if (p.suspend.length > 0) parts.push(`pause ${p.suspend.length}`)
        if (p.priority) parts.push('raise the game priority')
        if (p.powerPlan) parts.push('switch the power plan')
        return parts.length > 0 ? `Right now it would ${parts.join(', ')}.` : null
      } catch {
        return null
      }
    },
    inverse: async (step) => {
      switch (step.action) {
        case 'overlay.set':
          return d.status().overlay.visible === step.args.visible ? null : { action: 'overlay.set', args: { visible: !step.args.visible } }
        case 'crosshair.set':
          return d.status().crosshair.visible === step.args.visible ? null : { action: 'crosshair.set', args: { visible: !step.args.visible } }
        case 'mic.set': {
          const v = view('mic')
          return v === undefined || v.on === step.args.on ? null : { action: 'mic.set', args: { on: !step.args.on } }
        }
        case 'bypass.set': {
          const v = view('bypass')
          return v?.on === step.args.on ? null : { action: 'bypass.set', args: { on: !step.args.on } }
        }
        case 'display.set': {
          const prev = d.displayState().perGame[step.args.gameId] ?? null
          return prev === step.args.hz ? null : { action: 'display.set', args: { gameId: step.args.gameId, hz: prev } }
        }
        default:
          return null
      }
    },
    perform
  }
}
// nlcontrol: end
