/**
 * First-run setup of the admin helper: one scheduled task with "run with
 * highest privileges" and no trigger (it only runs when the app asks for it).
 *
 * The owner clicks "Set up admin helper"; the app then starts PowerShell,
 * which uses Start-Process -Verb RunAs (one UAC prompt) to run an elevated
 * PowerShell that writes the task XML to %SystemRoot%\Temp and calls
 * `schtasks /create /xml`. Everything here only BUILDS those strings; the one
 * function that runs them (runElevated) is only called from the setup button.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import { t } from '../i18n'
import { HELPER_FLAG, HELPER_TASK_NAME } from '../../shared/app'
import { ExecError, runFile } from '../exec'

export function xmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}

/** PowerShell single-quoted literal. */
export function psQuote(s: string): string {
  return `'${s.replace(/'/g, "''")}'`
}

/** Quote one Windows command-line argument (CommandLineToArgvW rules). */
export function quoteArg(arg: string): string {
  if (arg !== '' && !/[\s"]/.test(arg)) return arg
  let out = '"'
  let backslashes = 0
  for (const ch of arg) {
    if (ch === '\\') {
      backslashes++
    } else if (ch === '"') {
      out += '\\'.repeat(backslashes * 2 + 1) + '"'
      backslashes = 0
    } else {
      out += '\\'.repeat(backslashes) + ch
      backslashes = 0
    }
  }
  return out + '\\'.repeat(backslashes * 2) + '"'
}

export interface HelperLaunchSpec {
  /** The exe the task runs: the installed app exe, or electron.exe in development. */
  exePath: string
  /** Development only: the app folder electron.exe should load. */
  appPath: string | null
  dataDir: string
  /**
   * The Zapret folder and the SHA-256 of its winws.exe, pinned in the task (which only an elevated
   * process can change); the helper refuses a different file. Both null when no Zapret was there at
   * setup: the helper then does everything except start winws.
   */
  zapretDir: string | null
  winwsSha256: string | null
}

export function buildHelperArguments(spec: HelperLaunchSpec): string {
  const args = [
    ...(spec.appPath ? [spec.appPath] : []),
    HELPER_FLAG,
    `--data-dir=${spec.dataDir}`,
    ...(spec.zapretDir !== null && spec.winwsSha256 !== null ? [`--zapret-dir=${spec.zapretDir}`, `--winws-sha256=${spec.winwsSha256}`] : [])
  ]
  return args.map(quoteArg).join(' ')
}

export function buildHelperTaskXml(spec: HelperLaunchSpec, userSid: string): string {
  if (!/^S-1-5-21(-\d+){3,4}$/.test(userSid)) throw new Error(`unexpected user SID: ${userSid}`)
  if ((spec.zapretDir === null) !== (spec.winwsSha256 === null)) throw new Error('the Zapret folder and the winws hash must be given together')
  if (spec.winwsSha256 !== null && !/^[0-9a-f]{64}$/.test(spec.winwsSha256)) throw new Error('winws hash must be 64 hex characters')
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    '  <RegistrationInfo>',
    `    <Description>${xmlEscape('Elevated helper for Game Control Center. Runs only when the app starts it; accepts a fixed list of commands.')}</Description>`,
    `    <URI>\\${xmlEscape(HELPER_TASK_NAME)}</URI>`,
    '  </RegistrationInfo>',
    '  <Principals>',
    '    <Principal id="Author">',
    `      <UserId>${userSid}</UserId>`,
    '      <LogonType>InteractiveToken</LogonType>',
    '      <RunLevel>HighestAvailable</RunLevel>',
    '    </Principal>',
    '  </Principals>',
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    '    <AllowHardTerminate>true</AllowHardTerminate>',
    '    <StartWhenAvailable>false</StartWhenAvailable>',
    '    <AllowStartOnDemand>true</AllowStartOnDemand>',
    '    <Enabled>true</Enabled>',
    '    <Hidden>false</Hidden>',
    '    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>',
    '    <Priority>7</Priority>',
    '  </Settings>',
    '  <Actions Context="Author">',
    '    <Exec>',
    `      <Command>${xmlEscape(spec.exePath)}</Command>`,
    `      <Arguments>${xmlEscape(buildHelperArguments(spec))}</Arguments>`,
    '    </Exec>',
    '  </Actions>',
    '</Task>',
    ''
  ].join('\r\n')
}

/** Script the ELEVATED PowerShell runs: write the XML somewhere users cannot edit, register, clean up. */
export function buildInstallScript(taskXml: string, nonce: string): string {
  if (!/^[0-9a-f]{16}$/.test(nonce)) throw new Error('nonce must be 16 hex characters')
  return [
    "$ErrorActionPreference = 'Stop'",
    `$xml = ${psQuote(taskXml)}`,
    `$path = Join-Path $env:SystemRoot ${psQuote(`Temp\\gcc-helper-task-${nonce}.xml`)}`,
    '[IO.File]::WriteAllText($path, $xml, [Text.Encoding]::Unicode)',
    `& schtasks.exe /create /tn ${psQuote(HELPER_TASK_NAME)} /xml $path /f`,
    '$code = $LASTEXITCODE',
    'Remove-Item -LiteralPath $path -Force',
    'exit $code'
  ].join('\n')
}

export function buildUninstallScript(): string {
  return [`& schtasks.exe /delete /tn ${psQuote(HELPER_TASK_NAME)} /f`, 'exit $LASTEXITCODE'].join('\n')
}

/** PowerShell -EncodedCommand payload (UTF-16LE, base64): no quoting problems, no script file. */
export function encodePowerShell(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64')
}

/**
 * Arguments for the NON-elevated powershell.exe that triggers the UAC prompt.
 * It waits for the elevated one and passes its exit code back.
 */
export function buildElevationArgs(elevatedScript: string): string[] {
  const encoded = encodePowerShell(elevatedScript)
  return [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `$p = Start-Process -FilePath 'powershell.exe' -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList '-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand','${encoded}'; exit $p.ExitCode`
  ]
}

/** Runs a script elevated (shows UAC). ONLY called when the owner clicks the setup/remove buttons. */
export async function runElevated(elevatedScript: string): Promise<void> {
  try {
    await runFile('powershell.exe', buildElevationArgs(elevatedScript), 180000)
  } catch (err) {
    if (err instanceof ExecError) {
      const detail = (err.stderr || err.stdout).trim()
      if (/canceled by the user|cancelled by the user/i.test(detail)) {
        throw new Error(t('main.helper.promptCancelled'), { cause: err })
      }
      const code = err.exitCode ?? t('main.helper.unknownCode')
      throw new Error(detail === '' ? t('main.helper.elevatedFailed', { code }) : t('main.helper.elevatedFailedDetail', { code, detail }), { cause: err })
    }
    throw err
  }
}

/** Read-only: is the helper task registered? */
export async function isHelperTaskInstalled(): Promise<boolean> {
  try {
    await runFile('schtasks.exe', ['/query', '/tn', HELPER_TASK_NAME])
    return true
  } catch (err) {
    if (err instanceof ExecError && err.exitCode === 1) return false
    throw err
  }
}

/** Start the (already installed) task. Non-elevated callers may run a task; this is what triggers the helper. */
export async function runHelperTask(): Promise<void> {
  await runFile('schtasks.exe', ['/run', '/tn', HELPER_TASK_NAME])
}

export function parseWhoamiSid(csv: string): string {
  const m = /"(S-1-5-21(?:-\d+){3,4})"/.exec(csv)
  if (!m) throw new Error(`could not read the user SID from whoami output: ${csv.trim()}`)
  return m[1] as string
}

export async function currentUserSid(): Promise<string> {
  const { stdout } = await runFile('whoami.exe', ['/user', '/fo', 'csv', '/nh'])
  return parseWhoamiSid(stdout)
}

export function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
}

export function randomNonce(): string {
  return crypto.randomBytes(8).toString('hex')
}
