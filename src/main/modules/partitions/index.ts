// Partition Manager: reads the disk layout (read-only), plans queued operations with the pure
// planner and applies a plan through one elevated PowerShell run of Windows' own tools (plus
// DriveKit's mover for move steps).
//
// The renderer only ever sends operations (validated data), never scripts. Apply re-reads the
// live layout and re-plans before running anything, and refuses unless the new plan has the same
// planId as the one the user reviewed (same steps, same disk and partition identities) and every
// disk with a destructive step was confirmed by typing its number. Destructive plans are then
// confirmed once more in a native dialog shown by main, because the window is not trusted.
//
// A move step runs DriveKit's own mover (./mover.ts) from inside that same elevated script; its
// journal of interrupted moves is read here (read-only) so the planner can lock those disks and
// offer to resume.

import { execFile } from 'node:child_process'
import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { app } from 'electron'
import { buildScript, buildState, EXTRA_SCRIPT, formatSize, layoutOf, parseExtra, parseRun, planQueue, type DiskLayout, type LayoutState, type MoverCommand, type Plan, type RunReport } from '../../../engine/partitions-ops'
import { checkApply, destructiveSummary, PlanChangedError, planIdOf } from '../../../engine/partitions-ops/confirm'
import type { MoveProgress } from '../../../engine/partitions-ops/move'
import { confirmDestructive } from '../../confirm'
import { runElevatedPowerShell } from '../../elevated'
import { listDisks } from '../../windisks'
import type { ModuleContext } from '../types'
import { attachInterruptedMoves, movesDir, readInterruptedMoves } from './mover'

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
  const [base, extraJson, moves] = await Promise.all([listDisks(), runReadOnlyPowerShell(EXTRA_SCRIPT), readInterruptedMoves(movesDir())])
  const systemDrive = process.env.SystemDrive
  if (!systemDrive) throw new Error('The SystemDrive environment variable is not set.')
  const { state, notes } = buildState(base, parseExtra(extraJson), systemDrive)
  const moveNotes = attachInterruptedMoves(state, moves)
  return { state, layout: layoutOf(state), notes: [...moveNotes, ...notes] }
}

/** How the elevated script starts this app as the mover. Unpackaged, the exe is electron.exe and needs the app folder. */
function moverCommand(): MoverCommand {
  return { exe: process.execPath, args: app.isPackaged ? [] : [app.getAppPath()] }
}

function toPlanResult(plan: Plan): PlanResult {
  return { ...plan, layout: layoutOf(plan.state), script: plan.steps.length ? buildScript(plan.steps, { mover: moverCommand() }) : '', planId: plan.steps.length ? planIdOf(plan) : '' }
}

/** The newest move progress the mover wrote into the run's work folder, as a status line, or null. */
async function readMoveProgress(work: string): Promise<string | null> {
  let names: string[]
  try {
    names = await readdir(work)
  } catch (e) {
    // The elevated task creates the folder only after the UAC prompt was accepted.
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw e
  }
  const files = names.filter((n) => /^move-[0-9a-f-]{36}\.progress\.json$/.test(n))
  if (!files.length) return null
  const withTimes = await Promise.all(files.map(async (n) => ({ n, t: (await stat(join(work, n))).mtimeMs })))
  const newest = withTimes.sort((a, b) => b.t - a.t)[0]!.n
  let p: MoveProgress
  try {
    p = JSON.parse(await readFile(join(work, newest), 'utf8')) as MoveProgress
  } catch (e) {
    // The mover rewrites the file in place; a read that races with it sees a partial file. Next tick.
    if (e instanceof SyntaxError) return null
    throw e
  }
  if (p.stage === 'table') return 'Moving the partition: writing the new partition table…'
  if (p.stage === 'done') return 'Moving the partition: finished, checking…'
  const pct = p.total > 0 ? Math.floor((p.done / p.total) * 100) : 0
  return `Moving the partition: ${pct}% (${formatSize(p.done)} of ${formatSize(p.total)}). Do not turn off the PC or unplug the disk.`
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
      const script = buildScript(plan.steps, { mover: moverCommand() })
      ctx.send('partitions-progress', { stage: 'running', message: `Running ${plan.steps.length} steps as administrator…` })
      let poll: ReturnType<typeof setInterval> | null = null
      const res = await runElevatedPowerShell(script, {
        onStart: (work) => {
          if (!plan.steps.some((s) => s.moves)) return
          poll = setInterval(() => {
            readMoveProgress(work).then(
              (m) => m && ctx.send('partitions-progress', { stage: 'running', message: m }),
              (e: unknown) => ctx.send('partitions-progress', { stage: 'running', message: `Move progress is not available: ${e instanceof Error ? e.message : String(e)}` })
            )
          }, 1000)
        }
      }).finally(() => {
        if (poll) clearInterval(poll)
      })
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
