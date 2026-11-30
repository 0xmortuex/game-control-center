// Scheduled runs of an encrypted set have nobody to type the password. The password itself is
// never stored; instead the derived AES key is saved, encrypted with Windows DPAPI for the
// current user (only this Windows account on this PC can unprotect it). Stored as
// <dataDir>/keys/<setId>.key. DPAPI is reached through PowerShell so the engine stays pure Node.

import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { SET_ID_RE } from './config'

function dpapi(op: 'Protect' | 'Unprotect', data: Buffer): Promise<Buffer> {
  if (process.platform !== 'win32') return Promise.reject(new Error('Saving a key for scheduled runs needs Windows (DPAPI)'))
  const script = `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String($env:DRIVEKIT_DPAPI_IN); [Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${op}($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)))`
  return new Promise((resolve, reject) => {
    // Data goes through the environment, not the command line, so it never shows in process lists.
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, timeout: 60000, env: { ...process.env, DRIVEKIT_DPAPI_IN: data.toString('base64') } },
      (err, stdout, stderr) => {
        if (err) return reject(new Error(`DPAPI ${op.toLowerCase()} failed: ${String(stderr).trim() || err.message}`))
        resolve(Buffer.from(String(stdout).trim(), 'base64'))
      }
    )
  })
}

function keyFile(dataDir: string, setId: string): string {
  if (!SET_ID_RE.test(setId)) throw new Error(`Invalid backup set id ${setId}`)
  return join(dataDir, 'keys', `${setId}.key`)
}

export async function saveKey(dataDir: string, setId: string, key: Buffer): Promise<void> {
  const file = keyFile(dataDir, setId)
  const blob = await dpapi('Protect', key)
  await mkdir(join(dataDir, 'keys'), { recursive: true })
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(tmp, blob.toString('base64'), { flag: 'wx' })
  await rename(tmp, file)
}

export async function loadKey(dataDir: string, setId: string): Promise<Buffer | null> {
  let text: string
  try {
    text = await readFile(keyFile(dataDir, setId), 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw e
  }
  const key = await dpapi('Unprotect', Buffer.from(text.trim(), 'base64'))
  if (key.length !== 32) throw new Error('The saved key for scheduled runs is damaged')
  return key
}

export async function hasKey(dataDir: string, setId: string): Promise<boolean> {
  return readFile(keyFile(dataDir, setId)).then(
    () => true,
    (e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return false
      throw e
    }
  )
}

export async function deleteKey(dataDir: string, setId: string): Promise<void> {
  await rm(keyFile(dataDir, setId), { force: true })
}
