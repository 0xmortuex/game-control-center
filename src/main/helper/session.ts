/**
 * Per-session handoff between the app and the helper. The app writes a fresh
 * random pipe name + 256-bit token to helper-session.json (after it has
 * created that pipe itself), then starts the task; the helper reads the file
 * once, deletes it and CONNECTS to that pipe, sending the token first.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { APP_ID, HELPER_SESSION_FILE } from '../../shared/app'
import { readJsonFile, removeFile, writeJsonFile } from '../json-file'

export const SESSION_MAX_AGE_MS = 60_000

const pipeRe = new RegExp(`^\\\\\\\\\\.\\\\pipe\\\\${APP_ID}-[0-9a-f]{16}$`)

export const helperSessionSchema = z.object({
  pipe: z.string().regex(pipeRe),
  token: z.string().regex(/^[0-9a-f]{64}$/),
  createdAt: z.string()
})
export type HelperSession = z.infer<typeof helperSessionSchema>

export function newSession(now: Date = new Date()): HelperSession {
  return {
    pipe: `\\\\.\\pipe\\${APP_ID}-${crypto.randomBytes(8).toString('hex')}`,
    token: crypto.randomBytes(32).toString('hex'),
    createdAt: now.toISOString()
  }
}

export function writeSession(dataDir: string, session: HelperSession): void {
  writeJsonFile(path.join(dataDir, HELPER_SESSION_FILE), session)
}

/** Helper side: read once, delete, reject stale files. */
export function takeSession(dataDir: string, now: Date = new Date()): HelperSession {
  const file = path.join(dataDir, HELPER_SESSION_FILE)
  const session = readJsonFile(file, helperSessionSchema)
  if (!session) throw new Error(`no helper session file at ${file}; the helper must be started by the app`)
  removeFile(file)
  const age = now.getTime() - Date.parse(session.createdAt)
  if (!(age >= -5000 && age <= SESSION_MAX_AGE_MS)) throw new Error('helper session file is stale; start the helper from the app again')
  return session
}

export function sessionFileExists(dataDir: string): boolean {
  return fs.existsSync(path.join(dataDir, HELPER_SESSION_FILE))
}
