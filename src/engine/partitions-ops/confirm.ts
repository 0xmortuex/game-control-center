// Binds the user's review of a plan to the exact disks and partitions it touches, and checks the
// confirmation main receives on Apply. Pure apart from hashing.
//
// Not re-exported from index.ts: it uses node:crypto, and the renderer imports index.ts.

import { createHash } from 'node:crypto'
import { formatSize, planQueue } from './planner'
import { PlanError, type DiskIdentity, type LayoutState, type PartIdentity, type Plan } from './types'

/** JSON with object keys sorted at every level, so equal data always hashes the same. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') {
    if (typeof v === 'number' && !Number.isFinite(v)) throw new Error('Cannot hash a non-finite number.')
    if (v === undefined) return 'null'
    return JSON.stringify(v)
  }
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`
  const o = v as Record<string, unknown>
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
    .join(',')}}`
}

/** SHA-256 over the step scripts and the identities of every disk and partition the plan touches. */
export function planIdOf(plan: Plan): string {
  const disks = new Map<string, DiskIdentity>()
  const parts = new Map<string, PartIdentity>()
  for (const s of plan.steps) {
    disks.set(canonicalJson(s.target.disk), s.target.disk)
    if (s.target.partition) parts.set(canonicalJson(s.target.partition), s.target.partition)
  }
  const body = canonicalJson({
    steps: plan.steps.map((s) => ({ script: s.script, destructive: s.destructive, disk: s.disk, moves: s.moves })),
    disks: [...disks.keys()].sort(),
    partitions: [...parts.keys()].sort()
  })
  return createHash('sha256').update(body, 'utf8').digest('hex')
}

export const PLAN_CHANGED = 'The disks changed since you reviewed the plan. Review it again.'

export class PlanChangedError extends Error {
  constructor() {
    super(PLAN_CHANGED)
    this.name = 'PlanChangedError'
  }
}

export interface ApplyRequest {
  ops: unknown[]
  planId: string
  /** What the user typed for each destructive disk, keyed by disk number. */
  typed: Record<string, string>
}

export function parseApplyRequest(req: unknown): ApplyRequest {
  if (!req || typeof req !== 'object' || Array.isArray(req)) throw new PlanError('Apply needs { ops, planId, typed }.')
  const r = req as Record<string, unknown>
  if (!Array.isArray(r.ops)) throw new PlanError('The operation queue must be a list.')
  if (typeof r.planId !== 'string' || !/^[0-9a-f]{64}$/.test(r.planId)) throw new PlanError('Apply needs the id of the plan you reviewed.')
  const t = r.typed
  if (!t || typeof t !== 'object' || Array.isArray(t)) throw new PlanError('Apply needs the typed confirmations.')
  const typed: Record<string, string> = {}
  for (const [k, v] of Object.entries(t as Record<string, unknown>)) if (typeof v === 'string') typed[k] = v
  return { ops: r.ops, planId: r.planId, typed }
}

/**
 * Re-plans `req.ops` against the live layout and refuses unless the result is exactly the plan the
 * user reviewed (same planId) and every disk with a destructive step was confirmed by typing its number.
 */
export function checkApply(req: unknown, live: LayoutState): Plan {
  const { ops, planId, typed } = parseApplyRequest(req)
  const plan = planQueue(ops, live)
  if (plan.steps.length === 0) throw new PlanError('There is nothing to apply.')
  if (planIdOf(plan) !== planId) throw new PlanChangedError()
  const missing = plan.destructiveDisks.filter((n) => typed[String(n)] !== String(n))
  if (missing.length) throw new PlanError(`Type the disk number to confirm the destructive changes on disk ${missing.join(', ')}.`)
  return plan
}

/** Text for the native confirmation dialog main shows before running a destructive plan. */
export function destructiveSummary(plan: Plan, live: LayoutState): { action: string; targets: string[]; warnings: string[]; consequence: string; confirmButton?: string } {
  // Every disk any step touches is listed, not only the ones with destructive steps.
  const touched = [...new Set(plan.steps.map((s) => s.disk))].sort((a, b) => a - b)
  const targets = touched.map((n) => {
    const d = live.disks.find((x) => x.number === n)
    if (!d) throw new PlanError(`Disk ${n} does not exist.`)
    const letters = d.partitions.map((p) => p.letter).filter((l): l is string => l !== null)
    return `Disk ${n}: ${d.name}, ${formatSize(d.size)}, ${letters.length ? letters.map((l) => `${l}:`).join(' ') : 'no drive letters'}`
  })
  const n = plan.steps.length
  const steps = `${n} partition step${n === 1 ? '' : 's'}`
  const moves = plan.steps.filter((s) => s.moves)
  // Destructive steps other than moves: those delete or overwrite data on purpose.
  const lossy = plan.steps.some((s) => s.destructive && !s.moves)
  const loss = 'Data on the partitions these steps delete, format, merge or convert will be lost. This cannot be undone.'
  const moveConsequence =
    'If a move is interrupted (power cut, crash, disk unplugged), the partition being moved can be left corrupted. DriveKit keeps a journal to resume it, but that is not guaranteed to save the data. Back up the partition before you continue.'
  return {
    action: plan.destructive
      ? `Apply ${steps} with destructive changes on disk ${plan.destructiveDisks.join(', ')}?`
      : `Apply ${steps} on disk ${touched.join(', ')}?`,
    targets,
    warnings: ['', 'Steps:', ...plan.steps.map((s, i) => `${i + 1}. ${s.description}`), ...(plan.warnings.length ? ['', ...plan.warnings] : [])],
    consequence: moves.length
      ? lossy
        ? `${loss} ${moveConsequence}`
        : moveConsequence
      : plan.destructive
        ? loss
        : 'These steps change the disk layout. No data is deleted, but a failure partway (for example a power cut during a resize) can damage the file system. Back up first.',
    ...(moves.length && !lossy ? { confirmButton: 'Move partition' } : {})
  }
}
