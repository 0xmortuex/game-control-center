// Partition Manager: reads the disk layout (read-only), plans queued operations with the pure
// planner and applies a plan through one elevated PowerShell run of Windows' own tools.
//
// The renderer only ever sends operations (validated data), never scripts. Apply re-reads the
// live layout and re-plans before running anything, and refuses unless the new plan has the same
// planId as the one the user reviewed (same steps, same disk and partition identities) and every
// disk with a destructive step was confirmed by typing its number. Destructive plans are then
// confirmed once more in a native dialog shown by main, because the window is not trusted.

import { execFile } from 'node:child_process'
import { buildScript, buildState, EXTRA_SCRIPT, layoutOf, parseExtra, parseRun, planQueue, type DiskLayout, type LayoutState, type Plan, type RunReport } from '../../../engine/partitions-ops'
import { checkApply, destructiveSummary, PlanChangedError, planIdOf } from '../../../engine/partitions-ops/confirm'
import { confirmDestructive } from '../../confirm'
import { runElevatedPowerShell } from '../../elevated'
import { listDisks } from '../../windisks'
import type { ModuleContext } from '../types'

export interface StateResult {
  state: LayoutState
  layout: DiskLayout[]
  notes: string[]
}

export interface PlanResult extends Plan {
  layout: DiskLayout[]
  script: string
  /** Send back with Apply; main refuses if the live re-plan differs. Empty when there are no steps. */
  planId: string
}

export interface ApplyResult {
  report: RunReport
  steps: string[]
  after: StateResult
}

function runReadOnlyPowerShell(script: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, maxBuffer: 16 * 1024 * 1024, timeout: 120000 },
      (err, stdout, stderr) => {
        if (err) reject(new Error(`Reading the partition layout failed: ${stderr.trim() || err.message}`))
        else resolve(stdout)
      }
    )
  })
}

async function readState(): Promise<StateResult> {
  const [base, extraJson] = await Promise.all([listDisks(), runReadOnlyPowerShell(EXTRA_SCRIPT)])
  const systemDrive = process.env.SystemDrive
  if (!systemDrive) throw new Error('The SystemDrive environment variable is not set.')
  const { state, notes } = buildState(base, parseExtra(extraJson), systemDrive)
  return { state, layout: layoutOf(state), notes }
}

function toPlanResult(plan: Plan): PlanResult {
  return { ...plan, layout: layoutOf(plan.state), script: plan.steps.length ? buildScript(plan.steps) : '', planId: plan.steps.length ? planIdOf(plan) : '' }
}

export function register(ctx: ModuleContext): void {
  let last: StateResult | null = null
  let applying = false

  ctx.handle('partitions:state', async () => {
    last = await readState()
    return last
  })

  // Plans against the last state the UI saw, so the preview matches the map on screen.
  ctx.handle('partitions:plan', async (ops: unknown) => {
    if (!last) last = await readState()
    return toPlanResult(planQueue(ops, last.state))
  })

  // req: { ops, planId, typed: { [diskNumber]: string } }
  ctx.handle('partitions:apply', async (req: unknown) => {
    if (applying) throw new Error('Changes are already being applied.')
    applying = true
    try {
      ctx.send('partitions-progress', { stage: 'checking', message: 'Reading the current layout again…' })
      // Never trust an older plan: re-plan against the live layout and compare with what was reviewed.
      const fresh = await readState()
      let plan: Plan
      try {
        plan = checkApply(req, fresh.state)
      } catch (e) {
        // The next Plan request must show the disks as they are now.
        if (e instanceof PlanChangedError) last = fresh
        throw e
      }
      // Every elevated change is confirmed natively, with wording that matches what can be lost.
      await confirmDestructive(destructiveSummary(plan, fresh.state))
      const script = buildScript(plan.steps)
      ctx.send('partitions-progress', { stage: 'running', message: `Running ${plan.steps.length} steps as administrator…` })
      const res = await runElevatedPowerShell(script)
      const report = parseRun(res.code, res.stdout, res.stderr, plan.steps.length)
      ctx.send('partitions-progress', { stage: 'refreshing', message: 'Reading the new layout…' })
      try {
        last = await readState()
      } catch (e) {
        // Keep the run result visible: it matters more than the refresh.
        const ran = `${report.completed} of ${plan.steps.length} steps finished${report.ok ? '' : ` (step ${report.failedStep ?? '?'} failed: ${report.error})`}`
        throw new Error(`${ran}, but reading the new layout failed: ${e instanceof Error ? e.message : String(e)}`)
      }
      ctx.send('partitions-progress', { stage: 'done', message: report.ok ? 'All steps finished.' : `Stopped at step ${report.failedStep ?? '?'}.` })
      return { report, steps: plan.steps.map((s) => s.description), after: last } satisfies ApplyResult
    } catch (e) {
      ctx.send('partitions-progress', { stage: 'error', message: e instanceof Error ? e.message : String(e) })
      throw e
    } finally {
      applying = false
    }
  })
}
