// The clone job: what the app hands the writer worker (or runs itself for file-only jobs).
// Both sides validate it with validateJob, so a malformed or unconfirmed job never runs.

import { createHmac, timingSafeEqual } from 'node:crypto'
import { isAbsolute, resolve } from 'node:path'
import { isRawDevicePath } from '../../../engine/device'
import type { CloneMode } from '../../../engine/clone/plan'

export type CloneTask = 'clone-disk' | 'clone-partition' | 'create-image' | 'restore-image' | 'migrate-os'
export const TASKS: CloneTask[] = ['clone-disk', 'clone-partition', 'create-image', 'restore-image', 'migrate-os']

export interface ByteRange {
  offset: number
  length: number
}

/**
 * What makes a disk *that* disk, as Get-Disk reported it when the job was planned. A disk number
 * alone is not enough: a swapped disk of the same model can take the same number.
 */
export interface DiskIdentity {
  /** Get-Disk UniqueId (from the device's own ID page). Required and compared exactly. */
  uniqueId: string
  /** Get-Disk Guid of a GPT disk, lower case with braces; null for MBR/RAW. */
  guid: string | null
  /** Get-Disk Signature of an MBR disk; null for GPT/RAW. */
  signature: number | null
  /** Get-Disk SerialNumber (trimmed), when the device reports one. */
  serial: string | null
}

export interface DiskEndpoint {
  type: 'disk'
  disk: number
  /** Size and sector size as Windows reported them when the job was planned; the worker re-checks them. */
  size: number
  sectorSize: number
  id: DiskIdentity
  /** A partition on the disk; absent for the whole disk. */
  range?: ByteRange
  /** Unique GUID of the GPT partition at `range`, lower case with braces, when Windows reported one. */
  partGuid?: string
}

/** Facts about one disk from the identity query (winops.identitiesScript), used when planning. */
export interface DiskFacts {
  identity: DiskIdentity
  size: number
  sectorSize: number
  partitions: { number: number; offset: number; size: number; guid: string | null }[]
}

export interface FileEndpoint {
  type: 'file'
  path: string
  range?: ByteRange
}

export type Endpoint = DiskEndpoint | FileEndpoint

export type TargetEndpoint = DiskEndpoint | (FileEndpoint & { create?: { overwrite: boolean } })

export interface SnapshotVolume {
  letter: string
  offset: number
  size: number
}

export interface CloneJob {
  task: CloneTask
  source: Endpoint
  target: TargetEndpoint
  mode: CloneMode
  verify: boolean
  /** Rebuild the backup GPT when the target size differs (default true). */
  fixGpt: boolean
  /** Required when the target is a disk: the target disk number the user typed. */
  confirm?: { targetDisk: number }
  /** Leave the target disk offline afterwards (OS migration: avoids a disk signature collision). */
  keepOffline?: boolean
  /** Write a .json description next to a file target. */
  sidecar?: { description: string; kind: 'disk' | 'partition' | 'image' }
  /** Read these source volumes from Volume Shadow Copy snapshots (live system disk). */
  snapshot?: SnapshotVolume[]
}

export class JobError extends Error {}

function obj(v: unknown, name: string): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new JobError(`${name} must be an object`)
  return v as Record<string, unknown>
}

function int(v: unknown, name: string, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0 || v > max) throw new JobError(`${name} must be an integer between 0 and ${max}`)
  return v
}

function bool(v: unknown, name: string, dflt?: boolean): boolean {
  if (v === undefined && dflt !== undefined) return dflt
  if (typeof v !== 'boolean') throw new JobError(`${name} must be true or false`)
  return v
}

function range(v: unknown, name: string): ByteRange | undefined {
  if (v === undefined) return undefined
  const r = obj(v, name)
  const out = { offset: int(r.offset, `${name}.offset`), length: int(r.length, `${name}.length`) }
  if (out.length === 0) throw new JobError(`${name}.length must be positive`)
  return out
}

/** Image paths must be plain absolute file paths: never a device or a \\?\ / \\.\ namespace path. */
export function filePath(v: unknown, name: string): string {
  if (typeof v !== 'string' || !v || v.length > 32767) throw new JobError(`${name} must be a file path`)
  if (isRawDevicePath(v) || /^\\\\[?.]\\/.test(v) || v.includes('\0')) throw new JobError(`${name} must be a file, not a device path`)
  if (!isAbsolute(v)) throw new JobError(`${name} must be an absolute path`)
  return resolve(v)
}

function endpoint(v: unknown, name: string): Endpoint {
  const e = obj(v, name)
  if (e.type === 'disk') {
    const sectorSize = int(e.sectorSize, `${name}.sectorSize`, 65536)
    if (sectorSize < 512 || (sectorSize & (sectorSize - 1)) !== 0) throw new JobError(`${name}.sectorSize must be a power of two of at least 512`)
    const size = int(e.size, `${name}.size`)
    if (size === 0) throw new JobError(`${name}.size must be positive`)
    const out: DiskEndpoint = { type: 'disk', disk: int(e.disk, `${name}.disk`, 999), size, sectorSize, id: parseIdentity(e.id, `${name}.id`) }
    const r = range(e.range, `${name}.range`)
    if (r) {
      if (r.offset + r.length > size) throw new JobError(`${name}.range is outside the disk`)
      if (r.offset % sectorSize || r.length % sectorSize) throw new JobError(`${name}.range must be sector-aligned`)
      out.range = r
    }
    const pg = normGuid(e.partGuid, `${name}.partGuid`)
    if (pg) {
      if (!out.range) throw new JobError(`${name}.partGuid needs a range`)
      out.partGuid = pg
    }
    return out
  }
  if (e.type === 'file') {
    const out: FileEndpoint = { type: 'file', path: filePath(e.path, `${name}.path`) }
    const r = range(e.range, `${name}.range`)
    if (r) out.range = r
    return out
  }
  throw new JobError(`${name}.type must be "disk" or "file"`)
}

export const GUID_RE = /^\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}$/

/** Normalises a Windows GUID string ("{ABC...}") to lower case with braces, or null when absent. Throws on anything else. */
export function normGuid(v: unknown, name: string): string | null {
  if (v === null || v === undefined || v === '') return null
  if (typeof v !== 'string') throw new JobError(`${name} must be a GUID`)
  const g = (v.startsWith('{') ? v : `{${v}}`).toLowerCase()
  if (!GUID_RE.test(g)) throw new JobError(`${name} must be a GUID`)
  return g
}

export function parseIdentity(v: unknown, name: string): DiskIdentity {
  const o = obj(v, name)
  if (typeof o.uniqueId !== 'string' || !o.uniqueId || o.uniqueId.length > 512 || /[\x00-\x1f]/.test(o.uniqueId)) {
    throw new JobError(`${name}.uniqueId must be the disk's unique ID`)
  }
  let signature: number | null = null
  if (o.signature !== null && o.signature !== undefined) signature = int(o.signature, `${name}.signature`, 0xffffffff)
  let serial: string | null = null
  if (o.serial !== null && o.serial !== undefined) {
    if (typeof o.serial !== 'string' || o.serial.length > 256) throw new JobError(`${name}.serial must be a short string`)
    serial = o.serial
  }
  return { uniqueId: o.uniqueId, guid: normGuid(o.guid, `${name}.guid`), signature, serial }
}

/** True when both describe the same physical disk (every recorded field equal). */
export function sameIdentity(a: DiskIdentity, b: DiskIdentity): boolean {
  return a.uniqueId === b.uniqueId && a.guid === b.guid && a.signature === b.signature && a.serial === b.serial
}

function samePath(a: string, b: string): boolean {
  // Windows paths are case-insensitive.
  return resolve(a).toLowerCase() === resolve(b).toLowerCase()
}

/**
 * Validates a job and checks the rules that need no disk access. Throws JobError with a user-readable reason.
 * `worker: true` is the elevated writer worker: it runs only jobs that write a raw disk. Jobs that
 * write files (create-image, possibly replacing a file) run only in the non-elevated app, so a
 * forged job can never make the administrator process create or overwrite a file.
 */
export function validateJob(v: unknown, opts: { worker?: boolean } = {}): CloneJob {
  const j = obj(v, 'job')
  if (typeof j.task !== 'string' || !TASKS.includes(j.task as CloneTask)) throw new JobError('job.task is not a known clone task')
  if (j.mode !== 'sector' && j.mode !== 'used') throw new JobError('job.mode must be "sector" or "used"')
  const source = endpoint(j.source, 'source')
  const t = endpoint(j.target, 'target')
  let target: TargetEndpoint = t
  if (t.type === 'file') {
    const raw = obj(j.target, 'target')
    if (raw.create !== undefined) {
      if (t.range) throw new JobError('A new image file cannot have a target range')
      target = { ...t, create: { overwrite: bool(obj(raw.create, 'target.create').overwrite, 'target.create.overwrite') } }
    }
  }
  const job: CloneJob = {
    task: j.task as CloneTask,
    source,
    target,
    mode: j.mode,
    verify: bool(j.verify, 'job.verify'),
    fixGpt: bool(j.fixGpt, 'job.fixGpt', true)
  }
  if (j.keepOffline !== undefined) job.keepOffline = bool(j.keepOffline, 'job.keepOffline')
  if (j.confirm !== undefined) job.confirm = { targetDisk: int(obj(j.confirm, 'job.confirm').targetDisk, 'job.confirm.targetDisk', 999) }
  if (j.sidecar !== undefined) {
    const s = obj(j.sidecar, 'job.sidecar')
    if (typeof s.description !== 'string' || s.description.length > 2000) throw new JobError('job.sidecar.description must be a short string')
    if (s.kind !== 'disk' && s.kind !== 'partition' && s.kind !== 'image') throw new JobError('job.sidecar.kind is invalid')
    if (target.type !== 'file') throw new JobError('A sidecar can only be written next to an image file')
    job.sidecar = { description: s.description, kind: s.kind }
  }
  if (j.snapshot !== undefined) {
    if (!Array.isArray(j.snapshot) || j.snapshot.length > 26) throw new JobError('job.snapshot must be a list of volumes')
    if (source.type !== 'disk' || source.range) throw new JobError('Snapshots are only used when copying a whole disk')
    job.snapshot = j.snapshot.map((x, i) => {
      const s = obj(x, `job.snapshot[${i}]`)
      if (typeof s.letter !== 'string' || !/^[A-Za-z]$/.test(s.letter)) throw new JobError(`job.snapshot[${i}].letter must be a drive letter`)
      const vol = { letter: s.letter.toUpperCase(), offset: int(s.offset, `job.snapshot[${i}].offset`), size: int(s.size, `job.snapshot[${i}].size`) }
      if (vol.offset + vol.size > source.size) throw new JobError(`job.snapshot[${i}] is outside the source disk`)
      return vol
    })
  }

  // Rules that hold before any disk is touched.
  if (target.type === 'disk') {
    if (!job.confirm) throw new JobError(`Writing to disk ${target.disk} needs explicit confirmation`)
    if (job.confirm.targetDisk !== target.disk) throw new JobError(`The confirmation names disk ${job.confirm.targetDisk}, but the target is disk ${target.disk}`)
  }
  if (source.type === 'disk' && target.type === 'disk' && source.disk === target.disk) throw new JobError('The source and the target are the same disk')
  if (source.type === 'file' && target.type === 'file' && samePath(source.path, target.path)) throw new JobError('The source and the target are the same file')
  if (job.keepOffline && target.type !== 'disk') throw new JobError('keepOffline only applies to a disk target')
  if (opts.worker && target.type !== 'disk') throw new JobError('The clone writer worker only writes to disks; jobs that write files run in DriveKit itself')
  return job
}

/** True when the job writes to a raw disk and therefore must run in the elevated writer worker. */
export function needsWriter(job: CloneJob): boolean {
  return job.target.type === 'disk'
}

// Messages on the worker pipe (frames from src/shared/frames.ts):
//   worker -> app  { auth: token, nonce }                              first frame, always (nonce: 64 hex, fresh per run)
//   app -> worker  { authOk: HMAC-SHA256(key = token, nonce) }         first frame; the worker refuses everything before it
//   app -> worker  { job: CloneJob }                                   exactly once
//   app -> worker  { cancel: true }                                    any time after the job
//   worker -> app  { event: 'progress', phase, done, total }
//   worker -> app  { event: 'log', message }
//   worker -> app  { event: 'done', ok: true, result } | { event: 'done', ok: false, error }
export interface ProgressMsg {
  event: 'progress'
  phase: string
  done: number
  total: number
}

export const HEX64_RE = /^[0-9a-f]{64}$/

/**
 * The app's answer to the worker's auth frame: proves the app (the pipe server) knows the token too.
 *
 * Residual risk, stated honestly: the token travels on the worker's command line, so any process of
 * the same user that can read it (and win the race for the pipe name) can still answer correctly
 * and impersonate the app. This proof only stops a pipe server that does not know the token; what a
 * successful impersonator can make the worker do is narrowed by validateJob(..., { worker: true }):
 * raw disk targets only, each with an exact disk identity and a matching confirmation.
 */
export function authProof(tokenHex: string, nonceHex: string): string {
  if (!HEX64_RE.test(tokenHex) || !HEX64_RE.test(nonceHex)) throw new Error('Invalid token or nonce')
  return createHmac('sha256', Buffer.from(tokenHex, 'hex')).update(Buffer.from(nonceHex, 'hex')).digest('hex')
}

/** Constant-time check of the app's authOk answer. */
export function checkAuthProof(given: unknown, tokenHex: string, nonceHex: string): boolean {
  if (typeof given !== 'string' || !HEX64_RE.test(given)) return false
  return timingSafeEqual(Buffer.from(given, 'hex'), Buffer.from(authProof(tokenHex, nonceHex), 'hex'))
}
