/**
 * Builds the boost preview: exactly what would be closed, suspended,
 * re-prioritised and switched, computed from the current process list.
 * Pure: nothing here touches the system.
 */
import type { GameProfile } from '../../shared/schemas'
import type { AppAction, BoostPlan, PowerPlanChange } from '../../shared/types'
import type { ProcessInfo } from '../processes/list'
import { groupByName } from '../processes/list'
import { choosePlan, type PowerPlan } from '../power/powercfg'
import type { GameChild } from '../processes/game-tree'
import { t } from '../i18n'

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

export type { BoostPlan }

/**
 * `children` are the programs the listed game started that are the ones playing (see
 * gameChildren in the controller). The priority step goes to them as well as to the listed
 * program, so a launcher or stub entry does not leave the real game at normal priority.
 */
export function buildBoostPlan(
  game: GameProfile,
  processes: readonly ProcessInfo[],
  plans: readonly PowerPlan[],
  ownPids: ReadonlySet<number>,
  children: readonly GameChild[] = []
): BoostPlan {
  const warnings: string[] = []
  const groups = groupByName(processes.filter((p) => !ownPids.has(p.pid)))
  const byName = new Map(groups.map((g) => [g.name.toLowerCase(), g]))
  const gameKey = game.exe.toLowerCase()
  const gamePids = byName.get(gameKey)?.pids ?? []
  const notRunning: string[] = []
  const seen = new Set<string>()

  const pick = (names: readonly string[], kind: 'close' | 'suspend'): AppAction[] => {
    const out: AppAction[] = []
    for (const name of names) {
      const key = name.toLowerCase()
      if (seen.has(key)) {
        warnings.push(t('boost.warn.listedTwice', { name }))
        continue
      }
      seen.add(key)
      if (key === gameKey) {
        warnings.push(kind === 'close' ? t('boost.warn.gameItselfClose', { name }) : t('boost.warn.gameItselfSuspend', { name }))
        continue
      }
      if (PROTECTED_EXES.has(key)) {
        warnings.push(kind === 'close' ? t('boost.warn.protectedClose', { name }) : t('boost.warn.protectedSuspend', { name }))
        continue
      }
      const g = byName.get(key)
      if (g) out.push({ name: g.name, pids: [...g.pids] })
      else notRunning.push(name)
    }
    return out
  }

  const close = game.boost.enabled ? pick(game.boost.closeApps, 'close') : []
  const suspend = game.boost.enabled ? pick(game.boost.suspendApps, 'suspend') : []

  let priority: BoostPlan['priority'] = null
  if (game.boost.enabled && game.boost.raisePriority) {
    // A child only counts when it is in the current process list, is not this app and is not on the protected list.
    const running = new Set(processes.map((p) => p.pid))
    const kids = children.filter((c) => running.has(c.pid) && !ownPids.has(c.pid) && !PROTECTED_EXES.has(c.name.toLowerCase()) && !gamePids.includes(c.pid))
    if (gamePids.length > 0 || kids.length > 0) {
      priority = { pids: [...gamePids, ...kids.map((c) => c.pid)], to: 'high' }
      if (kids.length > 0) {
        priority.targets = [
          ...gamePids.map((pid) => ({ pid, name: game.exe, startedBy: null })),
          ...kids.map((c) => ({ pid: c.pid, name: c.name, startedBy: c.parentName || game.exe }))
        ]
      }
    } else warnings.push(t('boost.warn.priorityNotRunning', { exe: game.exe }))
  }

  let powerPlan: PowerPlanChange | null = null
  if (game.boost.enabled && game.boost.powerPlan !== 'none') {
    const choice = choosePlan(plans, game.boost.powerPlan)
    if (choice.warning) warnings.push(choice.warning)
    const active = plans.find((p) => p.active)
    if (!active) warnings.push(t('boost.warn.noActivePlan'))
    else if (choice.plan && choice.plan.guid !== active.guid) {
      powerPlan = { fromGuid: active.guid, fromName: active.name, toGuid: choice.plan.guid, toName: choice.plan.name }
      if (/performance|ultimate|highest|bitsum|gaming/i.test(active.name)) {
        warnings.push(t('boost.warn.alreadyPerformance', { current: active.name, target: choice.plan.name }))
      }
    } else if (choice.plan) {
      warnings.push(t('boost.warn.alreadyActive', { plan: choice.plan.name }))
    }
  }

  if (!game.boost.enabled) warnings.push(t('boost.warn.boostOff'))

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
