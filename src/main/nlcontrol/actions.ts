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
import { t } from '../i18n'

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

/** "<state> (it was already like that, so nothing changed)." around a whole sentence of its own. */
const noEffect = (state: string): string => t('assist.nl.act.noEffect', { state })

export function createRealActions(d: RealActionDeps): NlActions {
  const view = (id: QuickActionId): QuickActionView | undefined => d.quickViews().find((v) => v.id === id)

  async function perform(step: PlanStep): Promise<string> {
    switch (step.action) {
      case 'gamma.set': {
        d.applyGamma(step.args.mode as GammaPresetId)
        return t(`assist.nl.act.gamma.${step.args.mode}`)
      }
      case 'overlay.set': {
        if (d.status().overlay.visible === step.args.visible) return noEffect(step.args.visible ? t('assist.nl.act.overlayShowingState') : t('assist.nl.act.overlayHiddenState'))
        await d.quickRun('overlay')
        return step.args.visible ? t('assist.nl.act.overlayShowing') : t('assist.nl.act.overlayHidden')
      }
      case 'crosshair.set': {
        if (d.status().crosshair.visible === step.args.visible) return noEffect(step.args.visible ? t('assist.nl.act.crosshairShowingState') : t('assist.nl.act.crosshairHiddenState'))
        await d.quickRun('crosshair')
        return step.args.visible ? t('assist.nl.act.crosshairShowing') : t('assist.nl.act.crosshairHidden')
      }
      case 'mic.set': {
        const v = view('mic')
        if (v === undefined) throw new Error(t('assist.nl.act.micMissing'))
        if (v.on === step.args.on) return noEffect(step.args.on ? t('assist.nl.act.micRunningState') : t('assist.nl.act.micStoppedState'))
        await d.quickRun('mic')
        return step.args.on ? t('assist.nl.act.micStarting') : t('assist.nl.act.micStopped')
      }
      case 'bypass.set': {
        const v = view('bypass')
        if (v?.on === step.args.on) return noEffect(step.args.on ? t('assist.nl.act.bypassRunningState') : t('assist.nl.act.bypassStoppedState'))
        await d.quickRun('bypass')
        return step.args.on ? t('assist.nl.act.bypassStarting') : t('assist.nl.act.bypassStopped')
      }
      case 'boost.apply':
        await d.applyBoost(step.args.gameId)
        return t('assist.nl.act.boostApplied')
      case 'boost.restore': {
        const r = await d.restoreBoost()
        if (r.errors.length > 0) throw new Error(t('assist.nl.act.boostRestoreProblems', { errors: r.errors.join('; ') }))
        return r.notes[0] ?? t('assist.nl.act.boostRestored')
      }
      case 'boost2.apply':
        await d.applyAdvanced(step.args.gameId)
        return t('assist.nl.act.boost2Applied')
      case 'boost2.restore': {
        const r = await d.restoreAdvanced()
        if (r.errors.length > 0) throw new Error(t('assist.nl.act.boost2RestoreProblems', { errors: r.errors.join('; ') }))
        return r.notes[0] ?? t('assist.nl.act.boost2Restored')
      }
      case 'display.set': {
        d.setGameHz(step.args.gameId, step.args.hz)
        return step.args.hz === null ? t('assist.nl.act.hzLeft') : t('assist.nl.act.hzSaved', { hz: step.args.hz })
      }
      case 'startup.disable': {
        await d.setStartup(step.args.entryId, false)
        return t('assist.nl.act.startupOff')
      }
      case 'doctor.check': {
        const r = await d.runDoctor()
        return t('assist.nl.act.doctor', { fail: r.counts.fail, warn: r.counts.warn, pass: r.counts.pass })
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
          if (v === undefined) return t('assist.nl.act.micMissing')
          return v.on === step.args.on || v.available ? null : v.unavailableReason
        }
        case 'bypass.set': {
          const v = view('bypass')
          if (v === undefined || v.on === step.args.on) return null
          return v.available ? null : v.unavailableReason
        }
        case 'boost.apply': {
          const active = d.status().boost.active
          if (active) return t('assist.nl.act.boostActive', { game: active.gameName })
          const plan = await d.previewBoost(step.args.gameId)
          return d.isEmptyBoostPlan(plan) ? t('assist.nl.act.nothingFor', { game: plan.gameName, why: plan.warnings.join(' ') || t('assist.nl.act.noMatch') }) : null
        }
        case 'boost.restore':
          return d.status().boost.active ? null : t('assist.nl.act.noBoost')
        case 'startup.disable': {
          const l = await d.startupList()
          const e = l.entries.find((x) => x.id === step.args.entryId)
          if (!e) return t('assist.nl.act.startupGone')
          if (e.isSelf) return t('assist.nl.act.startupSelf')
          if (!e.canChange) return e.readOnlyReason ?? t('assist.nl.act.startupAdmin')
          return e.enabled ? null : t('assist.nl.act.startupAlready')
        }
        case 'display.set': {
          if (d.status().safeMode) return null
          const hz = step.args.hz
          if (hz !== null && !d.displayState().supportedHz.includes(hz)) return t('assist.nl.act.hzNotOffered', { hz })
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
        if (p.close.length > 0) parts.push(t('assist.nl.act.wouldClose', { count: p.close.length }))
        if (p.suspend.length > 0) parts.push(t('assist.nl.act.wouldPause', { n: p.suspend.length }))
        if (p.priority) parts.push(t('assist.nl.act.wouldPriority'))
        if (p.powerPlan) parts.push(t('assist.nl.act.wouldPower'))
        return parts.length > 0 ? t('assist.nl.act.wouldList', { list: parts.join(', ') }) : null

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
