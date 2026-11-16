// Runs a PowerShell script as administrator (UAC prompt) and returns its exit code and output.
//
// Used only for operations that change disks (partitioning, conversion, boot media).
// Callers must build scripts from validated values only (numbers, letters checked by regex,
// allowlisted words), never by pasting free text into the script.
//
// Tamper resistance against other programs running as the same (non-admin) user:
// - The script is staged in the user's temp folder, but the elevated bootstrap reads it ONCE into
//   memory, checks its SHA-256 against the hash baked into the bootstrap command, and runs the
//   in-memory copy. Changing the staged file only makes the task refuse to run.
// - Everything the task writes (output, exit code, and any work files a script needs, via the
//   $DkWork variable) lives in %ProgramData%\DriveKit\run-<id>, a folder the elevated bootstrap
//   creates itself and locks to SYSTEM + Administrators (users can only read it). The bootstrap
//   refuses to run if that folder or its parent already exists with a non-admin owner.
// - There is no timeout: an elevated task can't be killed from a non-admin process, so the caller
//   waits until it has really finished instead of reporting a failure while it still runs.

import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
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

export function psQuote(s: string): string {
  return `'${s.replace(/'/g, "''")}'`
}

/** Exit code the bootstrap uses when the staged script no longer matches its hash. */
export const TAMPERED = 97
/** Exit code the bootstrap uses when the protected work folder can't be trusted. */
export const UNSAFE_FOLDER = 98
/** Win32 ERROR_CANCELLED: the user declined the UAC prompt (language-independent). */
export const UAC_DECLINED = 1223

/**
 * Helpers every elevated script can call. Invoke-DkNative runs a native tool without letting
 * Windows PowerShell 5.1 turn its stderr lines into terminating errors, and throws on a non-zero
 * exit code instead.
 */
export const PREAMBLE = `
function Invoke-DkNative {
  param([Parameter(Mandatory)][string]$File, [string[]]$ArgList = @(), [string]$InputText)
  $old = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    if ($PSBoundParameters.ContainsKey('InputText')) { $lines = $InputText | & $File @ArgList 2>&1 | ForEach-Object { [string]$_ } }
    else { $lines = & $File @ArgList 2>&1 | ForEach-Object { [string]$_ } }
    $code = $LASTEXITCODE
  } finally { $ErrorActionPreference = $old }
  $lines | Write-Output
  if ($code -ne 0) { throw "$File exited with code $code" }
}
`

/** The small script that runs elevated: creates and locks the work folder, checks the hash, runs the task. */
export function buildBootstrap(stagedPath: string, sha256Hex: string, runId: string): string {
  if (!/^[0-9a-f]{64}$/.test(sha256Hex)) throw new Error('Invalid script hash')
  if (!/^[0-9a-f]{16}$/.test(runId)) throw new Error('Invalid run id')
  return [
    `$ErrorActionPreference = 'Stop'`,
    `$admins = 'S-1-5-32-544'; $system = 'S-1-5-18'`,
    `function Protect-DkDir([string]$p) {`,
    // Owner must be Administrators or SYSTEM; otherwise a normal user created it first and could control it.
    `  $owner = (Get-Acl -LiteralPath $p).GetOwner([Security.Principal.SecurityIdentifier]).Value`,
    `  if ($owner -ne $admins -and $owner -ne $system) { exit ${UNSAFE_FOLDER} }`,
    // Replace the whole DACL with exactly three entries (SYSTEM full, Administrators full, Users read),
    // no inheritance: icacls /grant:r would leave any other explicit entries in place.
    `  $acl = New-Object System.Security.AccessControl.DirectorySecurity`,
    `  $acl.SetOwner([Security.Principal.SecurityIdentifier]$admins)`,
    `  $acl.SetAccessRuleProtection($true, $false)`,
    `  $inh = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'`,
    `  $none = [System.Security.AccessControl.PropagationFlags]::None`,
    `  $allow = [System.Security.AccessControl.AccessControlType]::Allow`,
    `  foreach ($r in @(@($system, 'FullControl'), @($admins, 'FullControl'), @('S-1-5-32-545', 'ReadAndExecute'))) {`,
    `    $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule([Security.Principal.SecurityIdentifier]$r[0], [System.Security.AccessControl.FileSystemRights]$r[1], $inh, $none, $allow)))`,
    `  }`,
    `  Set-Acl -LiteralPath $p -AclObject $acl`,
    // Read it back: refuse to run if anything other than those three entries remains.
    `  $rules = (Get-Acl -LiteralPath $p).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])`,
    `  foreach ($r in $rules) { if (@($system, $admins, 'S-1-5-32-545') -notcontains $r.IdentityReference.Value -or $r.IsInherited) { exit ${UNSAFE_FOLDER} } }`,
    `}`,
    `$base = Join-Path $env:ProgramData 'DriveKit'`,
    `if (-not (Test-Path -LiteralPath $base)) { New-Item -ItemType Directory -Path $base | Out-Null }`,
    `Protect-DkDir $base`,
    // Clean up finished runs from earlier days.
    `Get-ChildItem -LiteralPath $base -Directory -Filter 'run-*' | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-1) } | Remove-Item -Recurse -Force`,
    `$work = Join-Path $base 'run-${runId}'`,
    // New-Item without -Force fails if the folder already exists, so nobody can pre-create it.
    `New-Item -ItemType Directory -Path $work | Out-Null`,
    `Protect-DkDir $work`,
    `$bytes = [IO.File]::ReadAllBytes(${psQuote(stagedPath)})`,
    `$hash = -join ([Security.Cryptography.SHA256]::Create().ComputeHash($bytes) | ForEach-Object { $_.ToString('x2') })`,
    `if ($hash -ne '${sha256Hex}') { Set-Content -Encoding ASCII -LiteralPath (Join-Path $work 'code.txt') ${TAMPERED}; exit ${TAMPERED} }`,
    `$DkWork = $work`,
    `$code = 0`,
    `try {`,
    `  & ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString($bytes))) *> (Join-Path $work 'out.txt')`,
    `} catch {`,
    `  $_ | Out-String | Set-Content -Encoding UTF8 -LiteralPath (Join-Path $work 'err.txt')`,
    `  $code = 1`,
    `}`,
    `Set-Content -Encoding ASCII -LiteralPath (Join-Path $work 'code.txt') $code`,
    `exit $code`
  ].join('\r\n')
}

/** PowerShell -EncodedCommand payload: base64 of UTF-16LE. */
export function encodeCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64')
}

/** The non-elevated launcher: starts the bootstrap elevated and reports a declined UAC prompt by code. */
export function buildLauncher(bootstrap: string): string {
  const args = `-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${encodeCommand(bootstrap)}`
  return [
    `try {`,
    `  Start-Process -FilePath powershell.exe -ArgumentList ${psQuote(args)} -Verb RunAs -WindowStyle Hidden -Wait | Out-Null`,
    `} catch {`,
    `  $e = $_.Exception`,
    `  while ($e) { if ($e -is [ComponentModel.Win32Exception] -and $e.NativeErrorCode -eq ${UAC_DECLINED}) { exit ${UAC_DECLINED} }; $e = $e.InnerException }`,
    `  [Console]::Error.WriteLine($_.Exception.Message)`,
    `  exit 1`,
    `}`,
    `exit 0`
  ].join('\r\n')
}

/** Runs `script` elevated and waits for it to finish. Rejects if the user declines UAC or the task can't be trusted. */
export interface ElevatedOptions {
  /**
   * Called with the protected work folder (the script's $DkWork) just before the UAC prompt.
   * Users can read it, so a caller can follow a progress file the script writes there.
   */
  onStart?(workDir: string): void
}

export async function runElevatedPowerShell(script: string, opts: ElevatedOptions = {}): Promise<ElevatedResult> {
  const stage = await mkdtemp(join(tmpdir(), 'drivekit-elev-'))
  try {
    const stagedPath = join(stage, 'task.ps1')
    const body = Buffer.from(`${PREAMBLE}\r\n${script}`, 'utf8')
    await writeFile(stagedPath, body)
    const runId = randomBytes(8).toString('hex')
    const hash = createHash('sha256').update(body).digest('hex')
    const launcher = buildLauncher(buildBootstrap(stagedPath, hash, runId))
    const work = join(process.env.ProgramData ?? 'C:\\ProgramData', 'DriveKit', `run-${runId}`)
    opts.onStart?.(work)
    await new Promise<void>((resolve, reject) => {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodeCommand(launcher)], { windowsHide: true, maxBuffer: 1024 * 1024 }, (err, _o, stderr) => {
        // execFile puts the child's exit code on err.code (a number) when the process exits non-zero.
        const code: unknown = err ? (err as { code?: unknown }).code : 0
        if (code === UAC_DECLINED) return reject(new Error('Administrator permission was declined.'))
        if (err) return reject(new Error(`Could not run as administrator: ${stderr.trim() || err.message}`))
        resolve()
      })
    })
    const read = async (name: string) => {
      try {
        return decodeText(await readFile(join(work, name)))
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return ''
        throw e
      }
    }
    const codeText = (await read('code.txt')).trim()
    if (codeText === '') throw new Error('The administrator task did not record a result. It may have been blocked or the protected folder could not be created.')
    const code = Number(codeText)
    if (code === TAMPERED) throw new Error('The administrator task was refused because its script file changed after DriveKit wrote it.')
    if (code === UNSAFE_FOLDER) throw new Error(`The administrator task was refused because ${join(process.env.ProgramData ?? 'C:\\ProgramData', 'DriveKit')} is not owned by Administrators.`)
    return { code, stdout: await read('out.txt'), stderr: await read('err.txt') }
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}
