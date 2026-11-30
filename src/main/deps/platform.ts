/** The Windows pieces of the deps service: unpack with tar.exe, start an installer elevated, boot time. */
import os from 'node:os'
import path from 'node:path'
import { ExecError, describeExecFailure, runFile } from '../exec'
import { psQuote } from '../helper/setup'
import { InstallCancelledError } from './service'

function systemTool(name: string): string {
  const root = process.env['SystemRoot']
  if (!root) throw new Error('SystemRoot is not set, so Windows\' own tools cannot be found.')
  return path.join(root, 'System32', name)
}

/** Windows 10/11 ship bsdtar as tar.exe; it unpacks zip files. Members are tar patterns (e.g. "dir/*"). */
export async function extractWithTar(zip: string, destDir: string, members: readonly string[]): Promise<void> {
  await runFile(systemTool('tar.exe'), ['-x', '-f', zip, '-C', destDir, ...members], 120_000)
}

/** Arguments for the non-elevated PowerShell that shows UAC, starts `exe` elevated with its window visible and passes its exit code back. */
export function elevatedInstallerArgs(exe: string): string[] {
  return ['-NoProfile', '-NonInteractive', '-Command', `$p = Start-Process -FilePath ${psQuote(exe)} -Verb RunAs -Wait -PassThru; exit $p.ExitCode`]
}

/** Run an installer elevated and wait for it (the owner clicks through its window). Resolves with its exit code. */
export async function runInstallerElevated(exe: string): Promise<number> {
  try {
    await runFile('powershell.exe', elevatedInstallerArgs(exe), 30 * 60_000)
    return 0
  } catch (err) {
    if (!(err instanceof ExecError)) throw err
    const detail = `${err.stderr}\n${err.stdout}`.trim()
    if (/canceled by the user|cancelled by the user/i.test(detail)) throw new InstallCancelledError(detail, { cause: err })
    // Nothing on stderr and an exit code: PowerShell started the installer and passed on the installer's own exit code.
    if (detail === '' && err.exitCode !== null && !err.timedOut) return err.exitCode
    throw new Error(`The installer could not be started: ${describeExecFailure(err)}`, { cause: err })
  }
}

export function windowsBootTime(): Date {
  return new Date(Date.now() - os.uptime() * 1000)
}
