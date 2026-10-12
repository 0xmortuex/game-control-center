/**
 * Builds the boost preview: exactly what would be closed, suspended,
 * re-prioritised and switched, computed from the current process list.
 * Pure: nothing here touches the system.
 */
import type { GameProfile } from '../../shared/schemas'
import type { ProcessInfo } from '../processes/list'
import { groupByName } from '../processes/list'
import { choosePlan, type PowerPlan } from '../power/powercfg'

/** Never closed or suspended, whatever the profile says. */
export const PROTECTED_EXES: ReadonlySet<string> = new Set(
  [
    'system',
    'registry',
    'smss.exe',
    'csrss.exe',
    'wininit.exe',
    'winlogon.exe',
    'services.exe',
    'lsass.exe',
    'lsaiso.exe',
    'svchost.exe',
    'dwm.exe',
    'explorer.exe',
    'fontdrvhost.exe',
    'sihost.exe',
    'ctfmon.exe',
    'audiodg.exe',
    'conhost.exe',
    'msmpeng.exe',
    'securityhealthservice.exe',
    'winws.exe',
    'game control center.exe',
    'electron.exe'
  ].map((s) => s.toLowerCase())
)

export interface AppAction {
  name: string
  pids: number[]
}

export interface PowerPlanChange {
  fromGuid: string
  fromName: string
  toGuid: string
  toName: string
}

export interface BoostPlan {
  gameId: string
  gameName: string
  gameExe: string
  gamePids: number[]
  close: AppAction[]
  suspend: AppAction[]
  /** Configured apps that are not running right now (nothing to do for them). */
  notRunning: string[]
  priority: { pids: number[]; to: 'high' } | null
  powerPlan: PowerPlanChange | null
  relaunchClosed: boolean
  warnings: string[]
}

export function buildBoostPlan(
  game: GameProfile,
  processes: readonly ProcessInfo[],
  plans: readonly PowerPlan[],
  ownPids: ReadonlySet<number>
): BoostPlan {
  const warnings: string[] = []
  const groups = groupByName(processes.filter((p) => !ownPids.has(p.pid)))
  const byName = new Map(groups.map((g) => [g.name.toLowerCase(), g]))
  const gameKey = game.exe.toLowerCase()
  const gamePids = byName.get(gameKey)?.pids ?? []
  const notRunning: string[] = []
  const seen = new Set<string>()

  const pick = (names: readonly string[], verb: string): AppAction[] => {
    const out: AppAction[] = []
    for (const name of names) {
      const key = name.toLowerCase()
      if (seen.has(key)) {
        warnings.push(`${name} is listed twice (close and suspend); only the first action is used.`)
        continue
      }
      seen.add(key)
      if (key === gameKey) {
        warnings.push(`${name} is the game itself and will not be ${verb}.`)
        continue
      }
      if (PROTECTED_EXES.has(key)) {
        warnings.push(`${name} is a protected Windows or app process and will not be ${verb}.`)
        continue
      }
      const g = byName.get(key)
      if (g) out.push({ name: g.name, pids: [...g.pids] })
      else notRunning.push(name)
    }
    return out
  }

  const close = game.boost.enabled ? pick(game.boost.closeApps, 'closed') : []
  const suspend = game.boost.enabled ? pick(game.boost.suspendApps, 'suspended') : []

  let priority: BoostPlan['priority'] = null
  if (game.boost.enabled && game.boost.raisePriority) {
    if (gamePids.length > 0) priority = { pids: [...gamePids], to: 'high' }
    else warnings.push(`${game.exe} is not running, so its priority cannot be raised yet.`)
  }

  let powerPlan: PowerPlanChange | null = null
  if (game.boost.enabled && game.boost.powerPlan !== 'none') {
    const choice = choosePlan(plans, game.boost.powerPlan)
    if (choice.warning) warnings.push(choice.warning)
    const active = plans.find((p) => p.active)
    if (!active) warnings.push('Could not tell which power plan is active; the power plan will not change.')
    else if (choice.plan && choice.plan.guid !== active.guid) {
      powerPlan = { fromGuid: active.guid, fromName: active.name, toGuid: choice.plan.guid, toName: choice.plan.name }
    } else if (choice.plan) {
      warnings.push(`${choice.plan.name} is already the active power plan.`)
    }
  }

  if (!game.boost.enabled) warnings.push('Boost is turned off for this game.')

  return {
    gameId: game.id,
    gameName: game.name,
    gameExe: game.exe,
    gamePids,
    close,
    suspend,
    notRunning,
    priority,
    powerPlan,
    relaunchClosed: game.boost.relaunchClosed,
    warnings
  }
}

/** True when applying the plan would change nothing. */
export function isEmptyPlan(plan: BoostPlan): boolean {
  return plan.close.length === 0 && plan.suspend.length === 0 && plan.priority === null && plan.powerPlan === null
}
