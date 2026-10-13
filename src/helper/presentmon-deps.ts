/**
 * The real disk and Windows operations behind the PresentMon gate (see
 * src/main/overlay/presentmon-gate.ts, which holds the rules and is unit tested with fakes).
 *
 * The verified copy lives in %ProgramFiles%\GameControlCenter-helper\presentmon. Program Files
 * is chosen on purpose: Windows only lets administrators create folders there, so an ordinary
 * user cannot have made the folder first (a folder created under ProgramData by a user would
 * stay owned by that user). The ACL is still set explicitly: owner Administrators, only SYSTEM
 * and Administrators allowed, nothing inherited.
 */
import fs from 'node:fs'
import path from 'node:path'
import { runFile, runPowerShell } from '../main/exec'
import { sha256File } from '../main/helper/setup'
import { parseSignatureJson, signatureScript, type GateDeps } from '../main/overlay/presentmon-gate'

const SID_SYSTEM = '*S-1-5-18'
const SID_ADMINISTRATORS = '*S-1-5-32-544'

export function presentMonTargetDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(env['ProgramFiles'] ?? 'C:\\Program Files', 'GameControlCenter-helper', 'presentmon')
}

/** Make `dir` (and what is in it) writable only by SYSTEM and Administrators. Raises when icacls fails. */
export async function lockDownDirectory(dir: string): Promise<void> {
  // Start from a clean slate so no stray entry (an old explicit permission, a different owner) survives.
  await runFile('icacls.exe', [dir, '/reset', '/T', '/C'])
  await runFile('icacls.exe', [dir, '/setowner', SID_ADMINISTRATORS, '/T', '/C'])
  await runFile('icacls.exe', [dir, '/inheritance:r'])
  await runFile('icacls.exe', [dir, '/grant:r', `${SID_SYSTEM}:(OI)(CI)F`, `${SID_ADMINISTRATORS}:(OI)(CI)F`])
}

export function realGateDeps(sourceFile: string): GateDeps {
  return {
    sourceFile,
    targetDir: presentMonTargetDir(),
    exists: (file) => fs.existsSync(file),
    mkdir: (dir) => void fs.mkdirSync(dir, { recursive: true }),
    copy: (from, to) => fs.copyFileSync(from, to),
    rename: (from, to) => fs.renameSync(from, to),
    remove: (file) => fs.rmSync(file, { force: true }),
    harden: lockDownDirectory,
    sha256: sha256File,
    signature: async (file) => parseSignatureJson(await runPowerShell(signatureScript(file)))
  }
}
