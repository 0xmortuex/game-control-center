/**
 * Applies the advanced plan and undoes it. Every system call goes through the injected
 * AdvancedOps, so tests use fakes. Each step is crash-safe the same way: the value that was there
 * is read FIRST and written to the restore record BEFORE the change is made. If the app dies in
 * between, the next start "restores" a value that was never changed, which is harmless.
 */
import {
  REGISTRY_TARGETS,
  type AdvancedPlan,
  type AdvancedSession,
  type AppliedItem,
  type PowerSettingKey,
  type RegistryTargetId,
  type Snapshot,
  type StepSpec
} from '../../shared/boost2'
import type { PriorityLevel } from '../boost/executor'
import type { RegRead } from './logic'

/** PROCESS_POWER_THROTTLING_EXECUTION_SPEED */
export const THROTTLE_EXECUTION_SPEED = 0x1

export interface AdvancedOps {
  /** Image name of the process with this PID, or null when it is not running. */
  processName(pid: number): Promise<string | null>
  getThrottle(pid: number): Promise<{ controlMask: number; stateMask: number }>
  setThrottle(pid: number, controlMask: number, stateMask: number): Promise<void>
  getPriority(pid: number): PriorityLevel
  setPriority(pid: number, level: PriorityLevel): Promise<void>
  getCpuSets(pid: number): Promise<number[]>
  setCpuSets(pid: number, ids: number[]): Promise<void>
  trimWorkingSet(pid: number): void
  getPowerAc(scheme: string, key: PowerSettingKey): Promise<number>
  setPowerAc(scheme: string, key: PowerSettingKey, value: number): Promise<void>
  readRegistry(target: RegistryTargetId, valueName: string | null): Promise<RegRead>
  writeRegistry(target: RegistryTargetId, valueName: string | null, data: number | string): Promise<void>
  deleteRegistry(target: RegistryTargetId, valueName: string | null): Promise<void>
  queryTimer(): number
  requestTimer(hundredNs: number): void
  releaseTimer(): void
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export function describeSpec(spec: StepSpec): string {
  switch (spec.kind) {
    case 'throttle':
      return `efficiency mode ${spec.mode} for ${spec.name} (PID ${spec.pid})`
    case 'priority':
      return `priority of ${spec.name} (PID ${spec.pid})`
    case 'cpuSet':
      return `CPU set of ${spec.name} (PID ${spec.pid})`
    case 'power':
      return `power setting ${spec.setting}`
    case 'registry':
      return `registry ${REGISTRY_TARGETS[spec.target].key}`
    case 'timer':
      return 'timer resolution request'
    case 'trim':
      return `working set of ${spec.name} (PID ${spec.pid})`
  }
}

/** Read what is there now. */
async function snapshotOf(spec: StepSpec, ops: AdvancedOps): Promise<Snapshot> {
  switch (spec.kind) {
    case 'throttle': {
      const t = await ops.getThrottle(spec.pid)
      return { kind: 'throttle', controlMask: t.controlMask, stateMask: t.stateMask }
    }
    case 'priority':
      return { kind: 'priority', level: ops.getPriority(spec.pid) }
    case 'cpuSet':
      return { kind: 'cpuSet', ids: await ops.getCpuSets(spec.pid) }
    case 'power':
      return { kind: 'power', ac: await ops.getPowerAc(spec.scheme, spec.setting) }
    case 'registry': {
      const r = await ops.readRegistry(spec.target, spec.valueName)
      return { kind: 'registry', present: r.present, data: r.present ? r.data : null }
    }
    case 'timer':
      return { kind: 'timer', currentHundredNs: ops.queryTimer() }
    case 'trim':
      return { kind: 'trim' }
  }
}

async function doStep(spec: StepSpec, before: Snapshot, ops: AdvancedOps): Promise<void> {
  switch (spec.kind) {
    case 'throttle': {
      // Keep every bit the process already controlled; only the execution-speed bit changes.
      const oldControl = before.kind === 'throttle' ? before.controlMask : 0
      const oldState = before.kind === 'throttle' ? before.stateMask : 0
      const control = oldControl | THROTTLE_EXECUTION_SPEED
      const state = (oldState & ~THROTTLE_EXECUTION_SPEED) | (spec.mode === 'on' ? THROTTLE_EXECUTION_SPEED : 0)
      await ops.setThrottle(spec.pid, control, state & control)
      return
    }
    case 'priority':
      await ops.setPriority(spec.pid, spec.to)
      return
    case 'cpuSet':
      await ops.setCpuSets(spec.pid, spec.ids)
      return
    case 'power':
      await ops.setPowerAc(spec.scheme, spec.setting, spec.value)
      return
    case 'registry':
      await ops.writeRegistry(spec.target, spec.valueName, spec.data)
      return
    case 'timer':
      ops.requestTimer(spec.hundredNs)
      return
    case 'trim':
      ops.trimWorkingSet(spec.pid)
      return
  }
}

export interface RevertOutcome {
  /** The item is no longer needed on record (restored, or nothing to restore). */
  done: boolean
  note?: string
  error?: string
}

/** Put one item back. Process items are only touched when the PID still belongs to the same program. */
export async function revertItem(item: AppliedItem, ops: AdvancedOps): Promise<RevertOutcome> {
  const spec = item.spec
  const before = item.before
  try {
    if (spec.kind === 'throttle' || spec.kind === 'priority' || spec.kind === 'cpuSet' || spec.kind === 'trim') {
      if (spec.kind === 'trim') return { done: true }
      const name = await ops.processName(spec.pid)
      if (name === null) return { done: true, note: `${spec.name} (PID ${spec.pid}) is no longer running; nothing to put back.` }
      if (name.toLowerCase() !== spec.name.toLowerCase()) {
        return { done: true, note: `PID ${spec.pid} now belongs to ${name}, not ${spec.name}; left alone.` }
      }
    }
    if (spec.kind === 'throttle' && before.kind === 'throttle') await ops.setThrottle(spec.pid, before.controlMask, before.stateMask)
    else if (spec.kind === 'priority' && before.kind === 'priority') await ops.setPriority(spec.pid, before.level)
    else if (spec.kind === 'cpuSet' && before.kind === 'cpuSet') await ops.setCpuSets(spec.pid, before.ids)
    else if (spec.kind === 'power' && before.kind === 'power') await ops.setPowerAc(spec.scheme, spec.setting, before.ac)
    else if (spec.kind === 'registry' && before.kind === 'registry') {
      if (before.present && before.data !== null) await ops.writeRegistry(spec.target, spec.valueName, before.data)
      else await ops.deleteRegistry(spec.target, spec.valueName)
    } else if (spec.kind === 'timer') ops.releaseTimer()
    else return { done: false, error: `${describeSpec(spec)}: the record does not match the step, left for the next start` }
    return { done: true }
  } catch (err) {
    return { done: false, error: `${describeSpec(spec)}: ${message(err)}` }
  }
}

export async function applyAdvanced(
  plan: AdvancedPlan,
  ops: AdvancedOps,
  persist: (session: AdvancedSession) => void,
  now: () => Date = () => new Date(),
  existing: AdvancedSession | null = null
): Promise<AdvancedSession> {
  const session: AdvancedSession = existing
    ? { ...existing, gameId: plan.gameId, gameName: plan.gameName, startedAt: now().toISOString(), items: [...existing.items], errors: [] }
    : { gameId: plan.gameId, gameName: plan.gameName, startedAt: now().toISOString(), items: [], errors: [] }
  let seq = session.items.reduce((m, i) => Math.max(m, i.seq + 1), 0)
  persist(session)

  for (const step of plan.steps) {
    let before: Snapshot
    try {
      before = await snapshotOf(step.spec, ops)
    } catch (err) {
      session.errors.push(`${step.text}: could not read the current value first, so nothing was changed (${message(err)})`)
      persist(session)
      continue
    }
    const item: AppliedItem = { seq: seq++, tweak: step.tweak, persistent: step.persistent, status: 'pending', spec: step.spec, before }
    session.items.push(item)
    persist(session) // the snapshot is on disk before the change is made
    try {
      await doStep(step.spec, before, ops)
      item.status = 'applied'
    } catch (err) {
      session.errors.push(`${step.text}: ${message(err)}`)
      const back = await revertItem(item, ops)
      if (back.done) session.items.splice(session.items.indexOf(item), 1)
      else if (back.error) session.errors.push(`Could not undo the half-done step: ${back.error}`)
    }
    persist(session)
  }
  return session
}

export interface AdvancedRestoreResult {
  errors: string[]
  notes: string[]
  /** Items that could not be put back (kept on record for another try). */
  failed: AppliedItem[]
  /** Items deliberately left on (persistent ones when includePersistent is false). */
  kept: AppliedItem[]
}

/**
 * Undo, newest first. Every item is attempted; failures are returned, not hidden. With
 * includePersistent false the "stays until undone" items are left alone (game exit, crash recovery).
 */
export async function restoreAdvanced(
  session: AdvancedSession,
  ops: AdvancedOps,
  opts: { includePersistent: boolean }
): Promise<AdvancedRestoreResult> {
  const errors: string[] = []
  const notes: string[] = []
  const failed: AppliedItem[] = []
  const kept: AppliedItem[] = []
  for (const item of [...session.items].sort((a, b) => b.seq - a.seq)) {
    if (item.persistent && !opts.includePersistent) {
      kept.push(item)
      continue
    }
    const r = await revertItem(item, ops)
    if (r.note) notes.push(r.note)
    if (!r.done) {
      failed.push(item)
      if (r.error) errors.push(r.error)
    }
  }
  return { errors, notes, failed, kept }
}
