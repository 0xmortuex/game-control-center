/**
 * Applies a boost plan and undoes it. Every system call goes through the
 * injected BoostOps, so tests use fakes (or dummy processes they spawn).
 * The session record is persisted after every step: if the app dies mid-way,
 * the next start can still restore what was changed.
 */
import { z } from 'zod'
import type { BoostPlan, RestoreResult } from '../../shared/types'
import type { ChangeRecorder } from '../restore/types' // restore
import { t } from '../i18n'

// The change journal's `target`, `before` and `after` stay English: undo finds an entry by its target,
// so it must not change with the language. `what` and `note` are for people and are translated.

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
  launch(exePath: string): Promise<void>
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
  now: () => Date = () => new Date(),
  rec?: ChangeRecorder // restore: the change journal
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
    let jid = '' // restore
    try {
      // restore: begin
      jid = rec?.begin({ source: 'boost', what: t('boost.journal.powerPlan', { plan: plan.powerPlan.toName }), target: 'power plan', before: plan.powerPlan.fromName, after: plan.powerPlan.toName, reversible: 'yes', ref: { gameId: plan.gameId } }) ?? ''
      // restore: end
      await ops.setPowerPlan(plan.powerPlan.toGuid)
      session.previousPowerPlan = { guid: plan.powerPlan.fromGuid, name: plan.powerPlan.fromName }
      if (jid) rec?.applied(jid) // restore
    } catch (err) {
      if (jid) rec?.failed(jid, message(err)) // restore
      session.errors.push(t('boost.error.powerPlan', { error: message(err) }))
    }
    persist(session)
  }

  if (plan.priority) {
    for (const pid of plan.priority.pids) {
      const target = plan.priority.targets?.find((x) => x.pid === pid)
      const exeName = target?.name ?? plan.gameExe // the listed program, or the program it started that plays
      let jid = '' // restore
      try {
        const previous = ops.getPriority(pid)
        // restore: begin
        jid = rec?.begin({ source: 'boost', what: t('boost.journal.priority', { exe: exeName }), target: `priority of ${plan.gameName} (PID ${pid})`, before: previous, after: plan.priority.to, reversible: 'yes', ref: { gameId: plan.gameId } }) ?? ''
        // restore: end
        await ops.setPriority(pid, plan.priority.to)
        session.priorities.push({ pid, previous })
        if (jid) rec?.applied(jid) // restore
      } catch (err) {
        if (jid) rec?.failed(jid, message(err)) // restore
        session.errors.push(t('boost.error.priority', { exe: exeName, pid: String(pid), error: message(err) }))
      }
    }
    persist(session)
  }

  for (const app of plan.suspend) {
    for (const pid of app.pids) {
      let jid = '' // restore
      try {
        // restore: begin
        jid = rec?.begin({ source: 'boost', what: t('boost.journal.paused', { app: app.name }), target: `${app.name} (PID ${pid}) paused`, before: 'running', after: 'paused', reversible: 'yes', ref: { gameId: plan.gameId } }) ?? ''
        // restore: end
        ops.suspendProcess(pid)
        session.suspended.push({ name: app.name, pid })
        if (jid) rec?.applied(jid) // restore
      } catch (err) {
        if (jid) rec?.failed(jid, message(err)) // restore
        session.errors.push(t('boost.error.suspend', { app: app.name, pid: String(pid), error: message(err) }))
      }
      persist(session)
    }
  }

  if (plan.close.length > 0) {
    let paths = new Map<number, string | null>()
    try {
      paths = await ops.getProcessPaths(plan.close.flatMap((a) => a.pids))
    } catch (err) {
      session.errors.push(t('boost.error.paths', { error: message(err) }))
    }
    for (const app of plan.close) {
      const path = app.pids.map((p) => paths.get(p) ?? null).find((p) => p !== null) ?? null
      const failures: string[] = []
      // restore: begin (closing is the one change here that may not come back: only a relaunch can undo it)
      let jid: string
      try {
        jid =
          rec?.begin({
            source: 'boost',
            what: t('boost.journal.closed', { app: app.name }),
            target: `${app.name} closed`,
            before: 'running',
            after: 'closed',
            reversible: plan.relaunchClosed ? 'partly' : 'no',
            persistent: !plan.relaunchClosed,
            note: plan.relaunchClosed ? t('boost.journal.closedRelaunch') : t('boost.journal.closedNoRelaunch'),
            ref: { gameId: plan.gameId }
          }) ?? ''
      } catch (err) {
        session.errors.push(t('boost.error.journal', { app: app.name, error: message(err) }))
        continue
      }
      // restore: end
      for (const pid of app.pids) {
        try {
          await ops.closeProcess(pid)
        } catch (err) {
          failures.push(`PID ${pid}: ${message(err)}`)
        }
      }
      if (failures.length < app.pids.length) session.closed.push({ name: app.name, path })
      if (failures.length > 0) session.errors.push(t('boost.error.close', { app: app.name, failures: failures.join('; ') }))
      // restore: begin
      if (jid) {
        if (failures.length === app.pids.length) rec?.failed(jid, failures.join('; '))
        else rec?.applied(jid, failures.length > 0 ? t('boost.journal.closedPartly', { failures: failures.join('; ') }) : undefined)
      }
      // restore: end
      persist(session)
    }
  }

  return session
}

export type { RestoreResult }

/** Undo a boost session. Every step is attempted; failures are returned, not hidden. */
export async function restoreBoost(session: BoostSession, ops: BoostOps, rec?: ChangeRecorder): Promise<RestoreResult> {
  const errors: string[] = []
  const notes: string[] = []

  for (const s of session.suspended) {
    if (!ops.isAlive(s.pid)) {
      rec?.reverted('boost', `${s.name} (PID ${s.pid}) paused`, { ok: true, note: t('boost.journal.noLongerRunning') }) // restore
      notes.push(t('boost.note.notRunning', { app: s.name, pid: String(s.pid) }))
      continue
    }
    try {
      ops.resumeProcess(s.pid)
      rec?.reverted('boost', `${s.name} (PID ${s.pid}) paused`, { ok: true }) // restore
    } catch (err) {
      rec?.reverted('boost', `${s.name} (PID ${s.pid}) paused`, { ok: false, error: message(err) }) // restore
      errors.push(t('boost.error.resume', { app: s.name, pid: String(s.pid), error: message(err) }))
    }
  }

  for (const p of session.priorities) {
    const priorityTarget = `priority of ${session.gameName} (PID ${p.pid})` // restore
    if (!ops.isAlive(p.pid)) {
      rec?.reverted('boost', priorityTarget, { ok: true, note: t('boost.journal.gameExited') }) // restore
      continue // game has exited: nothing to put back
    }
    try {
      await ops.setPriority(p.pid, p.previous)
      rec?.reverted('boost', priorityTarget, { ok: true }) // restore
    } catch (err) {
      rec?.reverted('boost', priorityTarget, { ok: false, error: message(err) }) // restore
      errors.push(t('boost.error.restorePriority', { pid: String(p.pid), error: message(err) }))
    }
  }

  if (session.previousPowerPlan) {
    try {
      await ops.setPowerPlan(session.previousPowerPlan.guid)
      rec?.reverted('boost', 'power plan', { ok: true }) // restore
    } catch (err) {
      rec?.reverted('boost', 'power plan', { ok: false, error: message(err) }) // restore
      errors.push(t('boost.error.restorePower', { plan: session.previousPowerPlan.name, error: message(err) }))
    }
  }

  if (session.relaunchClosed) {
    for (const c of session.closed) {
      if (!c.path) {
        errors.push(t('boost.error.noPath', { app: c.name }))
        continue
      }
      try {
        await ops.launch(c.path)
        rec?.reverted('boost', `${c.name} closed`, { ok: true, note: t('boost.journal.relaunched') }) // restore
      } catch (err) {
        rec?.reverted('boost', `${c.name} closed`, { ok: false, error: message(err) }) // restore
        errors.push(t('boost.error.relaunch', { app: c.name, error: message(err) }))
      }
    }
  }

  return { errors, notes }
}
