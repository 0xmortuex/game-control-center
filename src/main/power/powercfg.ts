/**
 * Power plans. Reading uses `powercfg /list` (no admin, read only).
 * Switching is done by the elevated helper (see helper/handlers.ts).
 */
import type { PowerPlanChoice } from '../../shared/schemas'
import { runFile } from '../exec'

export interface PowerPlan {
  guid: string
  name: string
  active: boolean
}

export const HIGH_PERFORMANCE_GUID = '8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c'
/** Template GUID of "Ultimate Performance" (copies get new GUIDs but keep the name). */
export const ULTIMATE_PERFORMANCE_GUID = 'e9a42b02-d5df-448d-aa00-03f14749eb61'

export const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Parse `powercfg /list`. Language independent: it only relies on GUID, (name) and the * marker. */
export function parsePowercfgList(text: string): PowerPlan[] {
  const plans: PowerPlan[] = []
  const re = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s+\((.+)\)\s*(\*)?\s*$/i
  for (const line of text.split(/\r?\n/)) {
    const m = re.exec(line)
    if (m) plans.push({ guid: (m[1] as string).toLowerCase(), name: m[2] as string, active: m[3] === '*' })
  }
  if (plans.length === 0) throw new Error('powercfg /list returned no power plans')
  return plans
}

export async function listPowerPlans(): Promise<PowerPlan[]> {
  const { stdout } = await runFile('powercfg.exe', ['/list'])
  return parsePowercfgList(stdout)
}

export interface PlanChoiceResult {
  plan: PowerPlan | null
  warning: string | null
}

/** Pick the plan for a boost choice from the installed plans. */
export function choosePlan(plans: readonly PowerPlan[], choice: PowerPlanChoice): PlanChoiceResult {
  if (choice === 'none') return { plan: null, warning: null }
  const high = plans.find((p) => p.guid === HIGH_PERFORMANCE_GUID) ?? null
  if (choice === 'high') {
    return high ? { plan: high, warning: null } : { plan: null, warning: 'The High performance plan is not installed; the power plan will not change.' }
  }
  const ultimate =
    plans.find((p) => p.guid === ULTIMATE_PERFORMANCE_GUID) ?? plans.find((p) => /^ultimate performance$/i.test(p.name.trim())) ?? null
  if (ultimate) return { plan: ultimate, warning: null }
  if (high) return { plan: high, warning: 'Ultimate Performance is not installed; High performance will be used instead.' }
  return { plan: null, warning: 'Neither Ultimate nor High performance is installed; the power plan will not change.' }
}
