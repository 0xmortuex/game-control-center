// Windows Task Scheduler integration through schtasks.exe. Tasks are created for the current
// user with limited rights (no admin, runs only while the user is signed in, no stored Windows
// password). The task runs:  "<DriveKit exe>" ["<app path>"] --drivekit-backup <setId>
// The argument builders are pure so they can be tested without creating a real task.

import { execFile } from 'node:child_process'
import { SET_ID_RE } from './config'
import type { Schedule } from './types'

export const BACKUP_FLAG = '--drivekit-backup'
/** schtasks rejects /TR values longer than this. */
const MAX_TR = 261

export function taskName(setId: string): string {
  if (!SET_ID_RE.test(setId)) throw new Error(`Invalid backup set id ${setId}`)
  return `DriveKit Backup ${setId}`
}

export interface LaunchCommand {
  /** process.execPath of DriveKit. */
  exePath: string
  /** app.getAppPath() when running unpackaged (electron.exe needs to be told which app to load), else null. */
  appPath: string | null
}

/** The command line the task runs. Paths are quoted; quotes inside paths are refused, not escaped. */
export function taskCommand(setId: string, launch: LaunchCommand): string {
  taskName(setId)
  const parts = [launch.exePath, ...(launch.appPath ? [launch.appPath] : [])]
  for (const p of parts) {
    if (!p || p.includes('"')) throw new Error(`Cannot schedule: unusable program path ${p}`)
  }
  const tr = `${parts.map((p) => `"${p}"`).join(' ')} ${BACKUP_FLAG} ${setId}`
  if (tr.length > MAX_TR) throw new Error(`Cannot schedule: the DriveKit program path is too long for Task Scheduler (${tr.length} of ${MAX_TR} characters)`)
  return tr
}

export function buildCreateTaskArgs(setId: string, schedule: Schedule, launch: LaunchCommand): string[] {
  const args = ['/Create', '/TN', taskName(setId), '/TR', taskCommand(setId, launch)]
  if (schedule.kind === 'daily') args.push('/SC', 'DAILY', '/ST', checkTime(schedule.time))
  else if (schedule.kind === 'weekly') {
    if (!schedule.days.length) throw new Error('A weekly schedule needs at least one day')
    args.push('/SC', 'WEEKLY', '/D', schedule.days.join(','), '/ST', checkTime(schedule.time))
  } else if (schedule.kind === 'onlogon') args.push('/SC', 'ONLOGON')
  else throw new Error('Unknown schedule kind')
  // LIMITED: never elevated. /F: replace an existing task of the same name (re-saving a schedule).
  args.push('/RL', 'LIMITED', '/F')
  return args
}

function checkTime(t: string): string {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) throw new Error('Schedule time must be HH:MM (24-hour)')
  return t
}

export function buildDeleteTaskArgs(setId: string): string[] {
  return ['/Delete', '/TN', taskName(setId), '/F']
}

/** Lists every task as CSV without headers. Task names are not translated, unlike error messages. */
export function buildQueryArgs(): string[] {
  return ['/Query', '/FO', 'CSV', '/NH']
}

export interface ExecResult {
  code: number
  stdout: string
  stderr: string
}
export type SchtasksRunner = (args: string[]) => Promise<ExecResult>

export const runSchtasks: SchtasksRunner = (args) =>
  new Promise((resolve, reject) => {
    execFile('schtasks.exe', args, { windowsHide: true, timeout: 60000 }, (err, stdout, stderr) => {
      if (err && typeof (err as NodeJS.ErrnoException).code === 'string') return reject(new Error(`Could not run schtasks.exe: ${err.message}`))
      resolve({ code: err ? Number((err as { code?: number }).code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) })
    })
  })

function check(r: ExecResult, what: string): void {
  if (r.code !== 0) throw new Error(`${what} failed: ${(r.stderr || r.stdout).trim() || `schtasks exit code ${r.code}`}`)
}

export async function createTask(setId: string, schedule: Schedule, launch: LaunchCommand, run: SchtasksRunner = runSchtasks): Promise<void> {
  check(await run(buildCreateTaskArgs(setId, schedule, launch)), 'Creating the scheduled task')
}

export async function deleteTask(setId: string, run: SchtasksRunner = runSchtasks): Promise<void> {
  check(await run(buildDeleteTaskArgs(setId)), 'Deleting the scheduled task')
}

/** Minimal CSV line parser for schtasks output (quoted fields, "" escapes). */
export function parseCsvLine(line: string): string[] {
  const out: string[] = []
  let cur = ''
  let q = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!
    if (q) {
      if (c === '"' && line[i + 1] === '"') {
        cur += '"'
        i++
      } else if (c === '"') q = false
      else cur += c
    } else if (c === '"') q = true
    else if (c === ',') {
      out.push(cur)
      cur = ''
    } else cur += c
  }
  out.push(cur)
  return out
}

export interface TaskStatus {
  exists: boolean
  nextRun: string | null
  status: string | null
}

export function findTaskInQuery(stdout: string, setId: string): TaskStatus {
  const want = `\\${taskName(setId)}`.toLowerCase()
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue
    const [name, nextRun, status] = parseCsvLine(line.trim())
    if (name?.toLowerCase() === want) return { exists: true, nextRun: nextRun ?? null, status: status ?? null }
  }
  return { exists: false, nextRun: null, status: null }
}

export async function queryTask(setId: string, run: SchtasksRunner = runSchtasks): Promise<TaskStatus> {
  const r = await run(buildQueryArgs())
  check(r, 'Reading scheduled tasks')
  return findTaskInQuery(r.stdout, setId)
}
