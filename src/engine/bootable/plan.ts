// Builds the plan and the administrator script that turn the ADK's WinPE into DriveKit rescue media.
//
// Pure: no file system, no processes. Every value that reaches the script is validated first
// (absolute ASCII paths with no quotes, newlines or cmd/PowerShell metacharacters, drive
// letters D-Z), and the script is assembled only from those values and fixed text.
// Native tools (copype, DISM, MakeWinPEMedia) are run through small .cmd files the script
// writes, so the quoting is exactly what Microsoft documents and PowerShell 5's argument
// mangling never applies.

import { win32 } from 'node:path'
import { componentCabs, type AdkPaths } from './adk'

export type MediaTarget = { kind: 'iso'; path: string } | { kind: 'usb'; letter: string; diskNumber: number; confirm: string }

/** A USB disk that may be turned into rescue media (it will be erased). */
export interface UsbCandidate {
  diskNumber: number
  name: string
  size: number
  busType: string
  isSystem: boolean
  isBoot: boolean
  /** Drive letters of the disk's removable volumes. MakeWinPEMedia erases the whole disk. */
  letters: string[]
}

export interface PlanInput {
  adk: AdkPaths
  nodeExe: string
  cliJs: string
  /** Fresh folder for this build; it holds the WinPE working dir, helper .cmd files and the progress log. */
  buildDir: string
  /** Letter of the running Windows (SystemDrive), never a target. */
  systemLetter: string
  target: MediaTarget
  /** Required for USB: the current USB disks, re-read just before planning. */
  usbDisks?: UsbCandidate[]
}

export interface PlanStep {
  title: string
  detail: string
  /** What is run, for display. */
  command: string
}

export interface MediaPlan {
  destructive: boolean
  steps: PlanStep[]
  warnings: string[]
  workDir: string
  progressLog: string
  /** PowerShell for runElevatedPowerShell. */
  script: string
}

// ------------------------------------------------------------------ validation

const BAD_PATH_CHARS = /["'\r\n%&|<>^*?`$;]/

/** Accepts an absolute local Windows path made of printable ASCII and no shell metacharacters. */
export function validatePath(p: unknown, what: string): string {
  if (typeof p !== 'string' || p === '') throw new Error(`${what}: a path is required`)
  if (p.length > 240) throw new Error(`${what}: the path is too long (240 characters at most)`)
  if (!/^[\x20-\x7e]+$/.test(p)) throw new Error(`${what}: only plain ASCII characters are allowed in the path (${p})`)
  if (BAD_PATH_CHARS.test(p)) throw new Error(`${what}: the path may not contain quotes or any of % & | < > ^ * ? \` $ ; (${p})`)
  if (!/^[A-Za-z]:\\/.test(p)) throw new Error(`${what}: must be a full path such as C:\\folder\\file (${p})`)
  if (/(^|\\)\.\.?(\\|$)/.test(p.slice(3))) throw new Error(`${what}: . and .. are not allowed in the path (${p})`)
  if (/\s$|\\$/.test(p)) throw new Error(`${what}: the path may not end with a space or backslash (${p})`)
  return win32.normalize(p)
}

/** A target drive letter: D to Z (A/B are floppies, C is almost always Windows). */
export function validateLetter(l: unknown): string {
  if (typeof l !== 'string') throw new Error('Drive letter is required')
  const s = l.trim().replace(/:$/, '').toUpperCase()
  if (!/^[D-Z]$/.test(s)) throw new Error(`Invalid drive letter "${l}": use a single letter from D to Z`)
  return s
}

function under(child: string, parent: string): boolean {
  const c = child.toLowerCase()
  const p = parent.toLowerCase()
  return c === p || c.startsWith(p + '\\')
}

/** Checks the USB target against the current disk list. Returns the disk that will be erased. */
export function checkUsbTarget(letterIn: string, diskNumber: number, confirm: string, disks: UsbCandidate[], systemLetter: string): UsbCandidate {
  const letter = validateLetter(letterIn)
  if (!Number.isSafeInteger(diskNumber) || diskNumber < 0 || diskNumber > 255) throw new Error('Invalid disk number')
  if (letter === systemLetter.toUpperCase()) throw new Error(`${letter}: is the Windows drive and can never be used`)
  const disk = disks.find((d) => d.diskNumber === diskNumber)
  if (!disk) throw new Error(`Disk ${diskNumber} is not a removable USB drive (or is no longer connected)`)
  if (disk.busType !== 'USB') throw new Error(`Disk ${diskNumber} is not a USB drive (${disk.busType})`)
  if (disk.isSystem || disk.isBoot) throw new Error(`Disk ${diskNumber} holds the running Windows or its boot files and can never be used`)
  if (!disk.letters.map((x) => x.toUpperCase()).includes(letter)) throw new Error(`${letter}: is not a removable volume on disk ${diskNumber}`)
  const typed = typeof confirm === 'string' ? confirm.trim().replace(/:$/, '').toUpperCase() : ''
  if (typed !== letter) throw new Error(`Type the drive letter ${letter} to confirm that everything on disk ${diskNumber} may be erased`)
  return disk
}

/** Keeps USB disks that are not system/boot disks and have at least one removable volume with a letter. */
export function usbCandidates(
  disks: { number: number; name: string; size: number; busType: string; isSystem: boolean; isBoot: boolean; partitions: { letter: string | null }[] }[],
  driveTypes: Record<string, string>
): UsbCandidate[] {
  const out: UsbCandidate[] = []
  for (const d of disks) {
    if (d.busType !== 'USB' || d.isSystem || d.isBoot) continue
    const letters = d.partitions.flatMap((p) => (p.letter && driveTypes[p.letter.toUpperCase()] === 'Removable' && /^[D-Z]$/i.test(p.letter) ? [p.letter.toUpperCase()] : []))
    // A USB disk with any fixed volume (an external hard disk) is left alone entirely.
    const fixed = d.partitions.some((p) => p.letter && driveTypes[p.letter.toUpperCase()] !== 'Removable')
    if (letters.length && !fixed) out.push({ diskNumber: d.number, name: d.name, size: d.size, busType: d.busType, isSystem: d.isSystem, isBoot: d.isBoot, letters })
  }
  return out
}

// ------------------------------------------------------------------ startnet.cmd

/** The rescue menu WinPE runs at startup. Fixed text: nothing user-supplied goes in it. */
export const STARTNET_LINES: readonly string[] = [
  '@echo off',
  'wpeinit',
  'set DK=X:\\DriveKit',
  'set NODE=X:\\DriveKit\\node.exe',
  'set CLI=X:\\DriveKit\\drivekit-cli.js',
  'set RESULTS=X:\\DriveKit\\results.json',
  ':menu',
  'echo.',
  'echo  DriveKit rescue. Disks are only read; recovered files go to a drive you choose.',
  'echo  Scan results are kept in memory (X:) and are lost when the PC restarts.',
  'echo.',
  'echo    1  List disks',
  'echo    2  Show the partitions of a disk',
  'echo    3  Scan a disk, partition or image',
  'echo    4  Recover files from the last scan',
  'echo    5  Command prompt',
  'echo    6  Restart the PC',
  'echo    7  Shut down',
  'set "c="',
  'set /p "c=Choose 1-7: "',
  'if "%c%"=="1" goto list',
  'if "%c%"=="2" goto layout',
  'if "%c%"=="3" goto scan',
  'if "%c%"=="4" goto recover',
  'if "%c%"=="5" goto shell',
  'if "%c%"=="6" wpeutil reboot',
  'if "%c%"=="7" wpeutil shutdown',
  'goto menu',
  ':list',
  '"%NODE%" "%CLI%" list',
  'goto menu',
  ':layout',
  'set "d="',
  'set /p "d=Disk number (0, 1, ...), drive letter (E:) or image path: "',
  '"%NODE%" "%CLI%" layout "%d%"',
  'goto menu',
  ':scan',
  'set "d="',
  'set /p "d=Disk number (0, 1, ...), drive letter (E:) or image path: "',
  '"%NODE%" "%CLI%" scan "%d%" --out "%RESULTS%"',
  'goto menu',
  ':recover',
  'set "i="',
  'set "o="',
  'set /p "i=File numbers (all, or e.g. 1,4,10-20): "',
  'set /p "o=Save to folder on ANOTHER drive (e.g. F:\\Recovered): "',
  '"%NODE%" "%CLI%" recover "%RESULTS%" "%i%" "%o%"',
  'goto menu',
  ':shell',
  'echo Type exit to return to the menu. Run "%NODE%" "%CLI%" help for all commands.',
  'cmd /k',
  'goto menu'
]

// ------------------------------------------------------------------ plan

function psq(s: string): string {
  return `'${s.replace(/'/g, "''")}'`
}

export function buildPlan(input: PlanInput): MediaPlan {
  const a = input.adk
  const v = (p: string, what: string) => validatePath(p, what)
  const dandi = v(a.dandISetEnv, 'DandISetEnv.bat')
  const dism = v(a.dism, 'DISM')
  const copype = v(a.copype, 'copype.cmd')
  const makeMedia = v(a.makeWinPEMedia, 'MakeWinPEMedia.cmd')
  const cabs = componentCabs(a).map((c) => v(c, 'WinPE optional component'))
  const nodeExe = v(input.nodeExe, 'node.exe')
  if (!/\\node\.exe$/i.test(nodeExe)) throw new Error(`node.exe: expected a path ending in node.exe (${nodeExe})`)
  const cliJs = v(input.cliJs, 'DriveKit CLI')
  if (!/\.js$/i.test(cliJs)) throw new Error(`DriveKit CLI: expected a .js file (${cliJs})`)
  const buildDir = v(input.buildDir, 'Build folder')
  if (buildDir.length <= 3) throw new Error('Build folder may not be a drive root')
  const sys = validateSystemLetter(input.systemLetter)

  const workDir = win32.join(buildDir, 'winpe')
  const mountDir = win32.join(workDir, 'mount')
  const bootWim = win32.join(workDir, 'media', 'sources', 'boot.wim')
  const progressLog = win32.join(buildDir, 'progress.log')
  const warnings: string[] = []

  let mediaArgs: string
  let destructive = false
  let usb: UsbCandidate | null = null
  let usbLetter = ''
  if (input.target.kind === 'iso') {
    const iso = v(input.target.path, 'ISO file')
    if (!/\.iso$/i.test(iso)) throw new Error(`ISO file: the name must end in .iso (${iso})`)
    if (under(iso, buildDir)) throw new Error('ISO file: choose a location outside the build folder')
    mediaArgs = `/ISO /F "${workDir}" "${iso}"`
  } else {
    const t = input.target
    usb = checkUsbTarget(t.letter, t.diskNumber, t.confirm, input.usbDisks ?? [], sys)
    usbLetter = validateLetter(t.letter)
    if (under(buildDir, `${usbLetter}:`)) throw new Error('Build folder may not be on the USB drive being erased')
    destructive = true
    mediaArgs = `/UFD /F "${workDir}" ${usbLetter}:`
    if (usb.letters.length > 1) warnings.push(`Disk ${usb.diskNumber} also has ${usb.letters.filter((l) => l !== usbLetter).map((l) => `${l}:`).join(', ')}; they are erased too.`)
    if (usb.size > 32 * 1024 ** 3) warnings.push('MakeWinPEMedia formats the USB drive as FAT32. Windows may refuse FAT32 on drives over 32 GB; if the last step fails, use a smaller drive or make an ISO.')
  }
  if (under(nodeExe, buildDir) || under(cliJs, buildDir)) throw new Error('node.exe and the CLI must be outside the build folder')

  const startnet = win32.join(mountDir, 'Windows', 'System32', 'startnet.cmd')
  const dkDir = win32.join(mountDir, 'DriveKit')
  const steps: PlanStep[] = [
    { title: 'Set up a WinPE working folder', detail: `copype copies the 64-bit WinPE files from the ADK into ${workDir}.`, command: `call "${dandi}" & call "${copype}" amd64 "${workDir}"` },
    { title: 'Open the WinPE image for changes', detail: 'DISM mounts boot.wim so files can be added.', command: `"${dism}" /Mount-Image /ImageFile:"${bootWim}" /Index:1 /MountDir:"${mountDir}"` },
    ...cabs.map((c) => ({
      title: `Add ${win32.basename(c, '.cab')}`,
      detail: 'WMI, .NET, scripting and PowerShell let the rescue tool check which drive you save to.',
      command: `"${dism}" /Image:"${mountDir}" /Add-Package /PackagePath:"${c}"`
    })),
    { title: 'Copy the Node.js runtime', detail: 'A standalone node.exe runs DriveKit\'s command-line tool on WinPE.', command: `copy "${nodeExe}" "${win32.join(dkDir, 'node.exe')}"` },
    { title: 'Copy the DriveKit rescue tool', detail: 'The command-line recovery tool (list, layout, scan, recover).', command: `copy "${cliJs}" "${win32.join(dkDir, 'drivekit-cli.js')}"` },
    { title: 'Add the start-up menu', detail: 'startnet.cmd starts WinPE networking/drivers (wpeinit) and shows the DriveKit menu.', command: `write "${startnet}"` },
    { title: 'Save the image', detail: 'DISM unmounts boot.wim and commits the changes.', command: `"${dism}" /Unmount-Image /MountDir:"${mountDir}" /Commit` },
    usb
      ? {
          title: `ERASE disk ${usb.diskNumber} (${usbLetter}:) and make it bootable`,
          detail: `MakeWinPEMedia formats the whole USB drive "${usb.name}". Everything on it is lost.`,
          command: `call "${dandi}" & call "${makeMedia}" ${mediaArgs}`
        }
      : { title: 'Write the ISO file', detail: 'MakeWinPEMedia creates a bootable ISO (an existing file with this name is replaced).', command: `call "${dandi}" & call "${makeMedia}" ${mediaArgs}` },
    { title: 'Clean up', detail: `Removes ${workDir}.`, command: `rmdir /s /q "${workDir}"` }
  ]

  // ---- the script (runs elevated)
  const L: string[] = []
  const n = steps.length
  L.push(`$build = ${psq(buildDir)}`)
  L.push(`$work = ${psq(workDir)}`)
  L.push(`$mount = ${psq(mountDir)}`)
  L.push(`$log = ${psq(progressLog)}`)
  L.push(`$dism = ${psq(dism)}`)
  L.push(`function Say([int]$i, [string]$t) { Add-Content -LiteralPath $log -Encoding UTF8 -Value ('STEP ' + $i + '/${n} ' + $t); Write-Output ('== ' + $t) }`)
  // Writes a .cmd file and runs it; a non-zero exit code stops the build. Inside the function
  // stderr is plain output: with 'Stop', PowerShell 5 would turn any stderr line into an error.
  L.push(`function Run([string]$name, [string[]]$body) { $f = Join-Path $build ($name + '.cmd'); Set-Content -LiteralPath $f -Encoding ASCII -Value (@('@echo off') + $body); $ErrorActionPreference = 'Continue'; & cmd.exe /d /c $f 2>&1 | ForEach-Object { [string]$_ }; if ($LASTEXITCODE -ne 0) { throw ($name + ' failed with exit code ' + $LASTEXITCODE) } }`)
  L.push(`if (Test-Path -LiteralPath $work) { throw 'The WinPE working folder already exists' }`)
  if (usb) {
    // Re-check right before erasing: drive letters can change between planning and building.
    L.push(`$part = Get-Partition -DriveLetter ${psq(usbLetter)}`)
    L.push(`$disk = Get-Disk -Number $part.DiskNumber`)
    L.push(`$vol = Get-Volume -DriveLetter ${psq(usbLetter)}`)
    L.push(`if ($disk.Number -ne ${usb.diskNumber} -or [string]$disk.BusType -ne 'USB' -or $disk.IsSystem -or $disk.IsBoot -or [string]$vol.DriveType -ne 'Removable') { throw 'Drive ${usbLetter}: is no longer the removable USB disk ${usb.diskNumber}. Nothing was changed.' }`)
  }
  L.push(`$mounted = $false`)
  L.push(`try {`)
  let i = 0
  const say = () => `  Say ${++i} ${psq(steps[i - 1]!.title)}`
  L.push(say())
  L.push(`  Run 'copype' @(${psq(`call "${dandi}"`)}, ${psq(`call "${copype}" amd64 "${workDir}"`)}, 'exit /b %errorlevel%')`)
  L.push(say())
  L.push(`  Run 'mount' @(${psq(steps[1]!.command)}, 'exit /b %errorlevel%')`)
  L.push(`  $mounted = $true`)
  cabs.forEach((c, k) => {
    L.push(say())
    L.push(`  Run ${psq(`package${k + 1}`)} @(${psq(steps[2 + k]!.command)}, 'exit /b %errorlevel%')`)
  })
  L.push(say())
  L.push(`  New-Item -ItemType Directory -Force -Path ${psq(dkDir)} | Out-Null`)
  L.push(`  Copy-Item -LiteralPath ${psq(nodeExe)} -Destination ${psq(win32.join(dkDir, 'node.exe'))}`)
  L.push(say())
  L.push(`  Copy-Item -LiteralPath ${psq(cliJs)} -Destination ${psq(win32.join(dkDir, 'drivekit-cli.js'))}`)
  L.push(say())
  L.push(`  Set-Content -LiteralPath ${psq(startnet)} -Encoding ASCII -Value @(${STARTNET_LINES.map(psq).join(', ')})`)
  L.push(say())
  L.push(`  Run 'unmount' @(${psq(steps[steps.length - 3]!.command)}, 'exit /b %errorlevel%')`)
  L.push(`  $mounted = $false`)
  L.push(say())
  L.push(`  Run 'media' @(${psq(`call "${dandi}"`)}, ${psq(`call "${makeMedia}" ${mediaArgs}`)}, 'exit /b %errorlevel%')`)
  L.push(say())
  L.push(`} finally {`)
  // Never leave boot.wim mounted: a stale mount blocks later DISM runs until it is cleaned up.
  L.push(`  if ($mounted) { & { $ErrorActionPreference = 'Continue'; & $dism /Unmount-Image ('/MountDir:' + $mount) /Discard 2>&1 | ForEach-Object { [string]$_ } }; if ($LASTEXITCODE -ne 0) { Add-Content -LiteralPath $log -Value 'WARN DISM could not discard the mounted image; run: dism /Cleanup-Mountpoints' } }`)
  L.push(`  if (Test-Path -LiteralPath $work) { Remove-Item -LiteralPath $work -Recurse -Force }`)
  L.push(`}`)
  L.push(`Add-Content -LiteralPath $log -Encoding UTF8 -Value 'DONE'`)

  return { destructive, steps, warnings, workDir, progressLog, script: L.join('\r\n') }
}

function validateSystemLetter(l: unknown): string {
  if (typeof l !== 'string' || !/^[A-Za-z]$/.test(l)) throw new Error(`Invalid system drive letter ${String(l)}`)
  return l.toUpperCase()
}

/** Parses the progress log the script writes: the last "STEP i/n title" line. */
export function parseProgress(log: string): { step: number; total: number; title: string; done: boolean; warnings: string[] } | null {
  let last: { step: number; total: number; title: string } | null = null
  const warnings: string[] = []
  let done = false
  for (const line of log.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const m = /^STEP (\d+)\/(\d+) (.*)$/.exec(line)
    if (m) last = { step: Number(m[1]), total: Number(m[2]), title: m[3]! }
    else if (line.startsWith('WARN ')) warnings.push(line.slice(5))
    else if (line.trim() === 'DONE') done = true
  }
  return last ? { ...last, done, warnings } : null
}
