/**
 * Applies a boost plan and undoes it. Every system call goes through the
 * injected BoostOps, so tests use fakes (or dummy processes they spawn).
 * The session record is persisted after every step: if the app dies mid-way,
 * the next start can still restore what was changed.
 */
import { z } from 'zod'
import type { BoostPlan } from './plan'

export const priorityLevels = ['idle', 'belowNormal', 'normal', 'aboveNormal', 'high'] as const
export type PriorityLevel = (typeof priorityLevels)[number]

export interface BoostOps {
  getProcessPaths(pids: readonly number[]): Promise<Map<number, string | null>>
  getPriority(pid: number): PriorityLevel
  setPriority(pid: number, level: PriorityLevel): Promise<void>
  setPowerPlan(guid: string): Promise<void>
  closeProcess(pid: number): Promise<void>
  suspendProcess(pid: number): void
  resumeProcess(pid: number): void
  isAlive(pid: number): boolean
  launch(exePath: string): void
}

export const boostSessionSchema = z.object({
  gameId: z.string(),
  gameName: z.string(),
  startedAt: z.string(),
  closed: z.array(z.object({ name: z.string(), path: z.string().nullable() })),
  suspended: z.array(z.object({ name: z.string(), pid: z.number().int() })),
  priorities: z.array(z.object({ pid: z.number().int(), previous: z.enum(priorityLevels) })),
  previousPowerPlan: z.object({ guid: z.string(), name: z.string() }).nullable(),
  relaunchClosed: z.boolean(),
  errors: z.array(z.string())
})
export type BoostSession = z.infer<typeof boostSessionSchema>

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export async function executeBoost(
  plan: BoostPlan,
  ops: BoostOps,
  persist: (session: BoostSession) => void,
  now: () => Date = () => new Date()
): Promise<BoostSession> {
  const session: BoostSession = {
    gameId: plan.gameId,
    gameName: plan.gameName,
    startedAt: now().toISOString(),
    closed: [],
    suspended: [],
    priorities: [],
    previousPowerPlan: null,
    relaunchClosed: plan.relaunchClosed,
    errors: []
  }
  persist(session)

  if (plan.powerPlan) {
    try {
      await ops.setPowerPlan(plan.powerPlan.toGuid)
      session.previousPowerPlan = { guid: plan.powerPlan.fromGuid, name: plan.powerPlan.fromName }
    } catch (err) {
      session.errors.push(`Power plan: ${message(err)}`)
    }
    persist(session)
  }

  if (plan.priority) {
    for (const pid of plan.priority.pids) {
      try {
        const previous = ops.getPriority(pid)
        await ops.setPriority(pid, plan.priority.to)
        session.priorities.push({ pid, previous })
      } catch (err) {
        session.errors.push(`Priority of ${plan.gameExe} (PID ${pid}): ${message(err)}`)
      }
    }
    persist(session)
  }

  for (const app of plan.suspend) {
    for (const pid of app.pids) {
      try {
        ops.suspendProcess(pid)
        session.suspended.push({ name: app.name, pid })
      } catch (err) {
        session.errors.push(`Suspend ${app.name} (PID ${pid}): ${message(err)}`)
      }
      persist(session)
    }
  }

  if (plan.close.length > 0) {
    let paths = new Map<number, string | null>()
    try {
      paths = await ops.getProcessPaths(plan.close.flatMap((a) => a.pids))
    } catch (err) {
      session.errors.push(`Could not read app paths (closed apps cannot be relaunched): ${message(err)}`)
    }
    for (const app of plan.close) {
      const path = app.pids.map((p) => paths.get(p) ?? null).find((p) => p !== null) ?? null
      const failures: string[] = []
      for (const pid of app.pids) {
        try {
          await ops.closeProcess(pid)
        } catch (err) {
          failures.push(`PID ${pid}: ${message(err)}`)
        }
      }
      if (failures.length < app.pids.length) session.closed.push({ name: app.name, path })
      if (failures.length > 0) session.errors.push(`Close ${app.name}: ${failures.join('; ')}`)
      persist(session)
    }
  }

  return session
}

export interface RestoreResult {
  errors: string[]
  notes: string[]
}

/** Undo a boost session. Every step is attempted; failures are returned, not hidden. */
export async function restoreBoost(session: BoostSession, ops: BoostOps): Promise<RestoreResult> {
  const errors: string[] = []
  const notes: string[] = []

  for (const s of session.suspended) {
    if (!ops.isAlive(s.pid)) {
      notes.push(`${s.name} (PID ${s.pid}) is no longer running; nothing to resume.`)
      continue
    }
    try {
      ops.resumeProcess(s.pid)
    } catch (err) {
      errors.push(`Resume ${s.name} (PID ${s.pid}): ${message(err)}`)
    }
  }

  for (const p of session.priorities) {
    if (!ops.isAlive(p.pid)) continue // game has exited: nothing to put back
    try {
      await ops.setPriority(p.pid, p.previous)
    } catch (err) {
      errors.push(`Priority of PID ${p.pid}: ${message(err)}`)
    }
  }

  if (session.previousPowerPlan) {
    try {
      await ops.setPowerPlan(session.previousPowerPlan.guid)
    } catch (err) {
      errors.push(`Power plan back to ${session.previousPowerPlan.name}: ${message(err)}`)
    }
  }

  if (session.relaunchClosed) {
    for (const c of session.closed) {
      if (!c.path) {
        errors.push(`Cannot relaunch ${c.name}: its file path was not known when it was closed.`)
        continue
      }
      try {
        ops.launch(c.path)
      } catch (err) {
        errors.push(`Relaunch ${c.name}: ${message(err)}`)
      }
    }
  }

  return { errors, notes }
}
