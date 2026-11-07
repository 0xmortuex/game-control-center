// Runs a PowerShell script as administrator (UAC prompt) and returns its exit code and output.
//
// Used only for operations that change disks (partitioning, conversion, cloning, boot media).
// Callers must build scripts from validated values only (numbers, drive letters checked by
// regex), never by pasting free text into the script. The script file is written to a fresh
// private temp folder; output is captured to files in that folder.

import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export interface ElevatedResult {
  code: number
  stdout: string
  stderr: string
}

/**
 * Windows PowerShell's `*>` redirection writes UTF-16LE with a BOM, while Set-Content -Encoding UTF8
 * writes UTF-8 with a BOM. Decode by BOM so both read correctly.
 */
export function decodeText(b: Buffer): string {
  if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) return b.toString('utf16le', 2)
  if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return b.toString('utf8', 3)
  return b.toString('utf8')
}

function psQuote(s: string): string {
  return `'${s.replace(/'/g, "''")}'`
}

/** Runs `script` elevated. Rejects if the user declines UAC. */
export async function runElevatedPowerShell(script: string, timeoutMs = 30 * 60 * 1000): Promise<ElevatedResult> {
  const dir = await mkdtemp(join(tmpdir(), 'drivekit-elev-'))
  try {
    const scriptPath = join(dir, 'task.ps1')
    const outPath = join(dir, 'out.txt')
    const errPath = join(dir, 'err.txt')
    const codePath = join(dir, 'code.txt')
    const wrapped = [
      `$ErrorActionPreference = 'Stop'`,
      `$code = 0`,
      `try {`,
      `  & { ${script} } *> ${psQuote(outPath)}`,
      `} catch {`,
      `  $_ | Out-String | Set-Content -Encoding UTF8 ${psQuote(errPath)}`,
      `  $code = 1`,
      `}`,
      `Set-Content -Encoding ASCII ${psQuote(codePath)} $code`
    ].join('\r\n')
    await writeFile(scriptPath, '﻿' + wrapped, 'utf8')
    const launcher = `$p = Start-Process -FilePath powershell.exe -ArgumentList ${psQuote(
      `-NoProfile -ExecutionPolicy Bypass -File "${scriptPath}"`
    )} -Verb RunAs -WindowStyle Hidden -Wait -PassThru; exit $p.ExitCode`
    // The launcher's own exit code mirrors the task's; the code file is the source of truth.
    const launchError = await new Promise<string | null>((resolve, reject) => {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', launcher], { windowsHide: true, timeout: timeoutMs }, (err, _o, stderr) => {
        if (err && /cancel/i.test(stderr)) return reject(new Error('Administrator permission was declined.'))
        resolve(err ? stderr.trim() || err.message : null)
      })
    })
    const read = async (p: string) => {
      try {
        return decodeText(await readFile(p))
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return ''
        throw e
      }
    }
    const codeText = (await read(codePath)).trim()
    if (codeText === '') throw new Error(`The administrator task did not finish${launchError ? `: ${launchError}` : '.'}`)
    return { code: Number(codeText), stdout: await read(outPath), stderr: await read(errPath) }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
