// Turns planned steps into one PowerShell script and reads back which steps finished.

import type { Step } from './types'

/**
 * Helper functions every step may use. They fail loudly instead of guessing.
 * Disks are found by UniqueId (never by number alone) and must still have the planned number, size and
 * GPT GUID / MBR signature; GPT partitions are found by their partition GUID, MBR ones by offset, and
 * both must still have the planned offset and size. Native tools run through Invoke-DkNative and work
 * files go to $DkWork (both provided by the elevated runner, src/main/elevated.ts).
 */
export const HELPERS = `$ErrorActionPreference = 'Stop'
function Get-DkDisk([string]$UniqueId, [int]$Number, [UInt64]$Size, [string]$Guid, [string]$Signature) {
  if (-not $UniqueId) { throw "No disk identity given for disk $Number; refusing to continue." }
  $found = @(Get-Disk | Where-Object { [string]$_.UniqueId -ceq $UniqueId })
  if ($found.Count -ne 1) { throw "The disk planned as disk $Number is not connected any more (found $($found.Count) disks with its id); the disks changed since the plan was made." }
  $d = $found[0]
  if ($d.Number -ne $Number) { throw "The disk planned as disk $Number is now disk $($d.Number); the disks changed since the plan was made." }
  if ([UInt64]$d.Size -ne $Size) { throw "Disk $Number is $($d.Size) bytes, expected $Size; the disks changed since the plan was made." }
  if ($Guid -and [string]$d.Guid -ne $Guid) { throw "Disk $Number has GUID $($d.Guid), expected $Guid; the disks changed since the plan was made." }
  if ($Signature -and [string]$d.Signature -ne $Signature) { throw "Disk $Number has signature $($d.Signature), expected $Signature; the disks changed since the plan was made." }
  $d
}
function Get-DkPart([string]$DiskId, [int]$Disk, [UInt64]$DiskSize, [string]$DiskGuid, [string]$DiskSignature, [string]$Guid, [UInt64]$Offset, [UInt64]$Size) {
  $d = Get-DkDisk -UniqueId $DiskId -Number $Disk -Size $DiskSize -Guid $DiskGuid -Signature $DiskSignature
  if ($Guid) { $found = @(Get-Partition | Where-Object { $_.DiskNumber -eq $d.Number -and [string]$_.Guid -eq $Guid }) }
  else { $found = @(Get-Partition | Where-Object { $_.DiskNumber -eq $d.Number -and $_.Offset -eq $Offset }) }
  if ($found.Count -ne 1) { throw "Disk $Disk has no partition $(if ($Guid) { $Guid } else { "at offset $Offset" }); the layout changed since the plan was made." }
  if ($found[0].Offset -ne $Offset) { throw "The partition $Guid on disk $Disk starts at $($found[0].Offset), expected $Offset; the layout changed since the plan was made." }
  if ($found[0].Size -ne $Size) { throw "The partition at offset $Offset on disk $Disk is $($found[0].Size) bytes, expected $Size; the layout changed since the plan was made." }
  $found[0]
}
function Assert-DkSize($Part, [UInt64]$Size) {
  $s = $Part | Get-PartitionSupportedSize
  if ($Size -lt $s.SizeMin -or $Size -gt $s.SizeMax) { throw "Windows allows this partition to be between $($s.SizeMin) and $($s.SizeMax) bytes; the plan asked for $Size." }
}
function Assert-DkStyle([int]$Number, [string]$Style) {
  $now = [string](Get-Disk -Number $Number).PartitionStyle
  if ($now -ne $Style) { throw "The tool reported success, but disk $Number is $now instead of $Style." }
}
function Invoke-DkDiskpart([string[]]$Lines) {
  if (-not $DkWork -or -not (Test-Path -LiteralPath $DkWork -PathType Container)) { throw 'The protected work folder is missing; refusing to run diskpart.' }
  $f = Join-Path $DkWork ('diskpart-' + [guid]::NewGuid().ToString() + '.txt')
  Set-Content -Encoding ASCII -LiteralPath $f -Value $Lines
  try {
    Invoke-DkNative -File 'diskpart.exe' -ArgList @('/s', $f)
  } finally {
    Remove-Item -LiteralPath $f -Force
  }
}
function Invoke-DkMove([string]$DiskId, [int]$Disk, [UInt64]$DiskSize, [string]$DiskGuid, [string]$DiskSignature, [int]$SectorSize, [string]$Style, [string]$Guid, [UInt64]$From, [UInt64]$To, [UInt64]$Size, [switch]$Resume) {
  if (-not $DkMover) { throw 'DriveKit did not give this script its partition mover; refusing to move a partition.' }
  if (-not $DkWork -or -not (Test-Path -LiteralPath $DkWork -PathType Container)) { throw 'The protected work folder is missing; refusing to move a partition.' }
  $d = Get-DkDisk -UniqueId $DiskId -Number $Disk -Size $DiskSize -Guid $DiskGuid -Signature $DiskSignature
  if ($d.IsSystem -or $d.IsBoot) { throw "Disk $Disk is the system or boot disk; DriveKit never moves partitions on it." }
  if ($d.IsReadOnly) { throw "Disk $Disk is read-only." }
  if ([int]$d.LogicalSectorSize -ne $SectorSize) { throw "Disk $Disk has $($d.LogicalSectorSize)-byte sectors, expected $SectorSize; the disks changed since the plan was made." }
  if ([string]$d.PartitionStyle -ne $Style) { throw "Disk $Disk is $($d.PartitionStyle), expected $Style; the disks changed since the plan was made." }
  # The journal sits next to the run folders, inside the folder the runner locked to Administrators,
  # and must be on another disk than the one being changed.
  $moves = Join-Path (Split-Path -Parent $DkWork) 'moves'
  if (-not (Test-Path -LiteralPath $moves -PathType Container)) { New-Item -ItemType Directory -Path $moves | Out-Null }
  $owner = (Get-Acl -LiteralPath $moves).GetOwner([Security.Principal.SecurityIdentifier]).Value
  if ($owner -ne 'S-1-5-32-544' -and $owner -ne 'S-1-5-18') { throw "$moves is not owned by Administrators; refusing to keep a move journal there." }
  $jp = @(Get-Partition -DriveLetter ([string](Get-Item -LiteralPath $moves).PSDrive.Name))
  if ($jp.Count -ne 1 -or $jp[0].DiskNumber -eq $d.Number) { throw "The move journal folder $moves is on disk $Disk itself (or on an unknown disk); refusing to move." }
  if ($Resume) {
    if (-not $d.IsOffline) { Set-Disk -Number $d.Number -IsOffline $true }
  } else {
    if ($d.IsOffline) { throw "Disk $Disk is offline, but the plan expected it online; the disks changed since the plan was made." }
    $p = Get-DkPart -DiskId $DiskId -Disk $Disk -DiskSize $DiskSize -DiskGuid $DiskGuid -DiskSignature $DiskSignature -Guid $Guid -Offset $From -Size $Size
    foreach ($x in @(Get-Partition -DiskNumber $d.Number)) {
      $t = ([string]$x.GptType).ToLowerInvariant()
      if (@('{5808c8aa-7e8f-42e0-85d2-e1e90434cfb3}', '{af9b60a0-1431-4f62-bc68-3311714a69ad}', '{e75caf8f-f680-4cee-afa3-b001e56efc2d}') -contains $t -or [int]$x.MbrType -eq 0x42) { throw "Disk $Disk is a dynamic disk or part of a Storage Spaces pool; DriveKit does not move partitions on it." }
    }
    $v = @($p | Get-Volume)
    if ($v.Count -ne 1 -or -not $v[0].Path) { throw "Windows shows no volume on the partition at offset $From of disk $Disk; refusing to move it." }
    # BitLocker: only "no BitLocker on this Windows" (no WMI namespace) may skip the check; the mover
    # also checks the volume header on the raw disk.
    $bl = $null
    try { $bl = @(Get-CimInstance -Namespace 'root/CIMV2/Security/MicrosoftVolumeEncryption' -ClassName Win32_EncryptableVolume -ErrorAction Stop) }
    catch [Microsoft.Management.Infrastructure.CimException] { if ([string]$_.Exception.NativeErrorCode -ne 'InvalidNamespace') { throw } }
    foreach ($e in @($bl | Where-Object { $_ -and [string]$_.DeviceID -eq [string]$v[0].Path })) {
      $cs = Invoke-CimMethod -InputObject $e -MethodName GetConversionStatus
      if ($cs.ReturnValue -ne 0) { throw "Could not read the BitLocker state of the partition (code $($cs.ReturnValue)); refusing to move it." }
      if ($cs.ConversionStatus -ne 0) { throw "The partition at offset $From of disk $Disk is encrypted with BitLocker. Turn BitLocker off (fully decrypt it) before moving it." }
    }
    # Offline: every volume on the disk is dismounted and none can mount while the data is moved,
    # and the disk stays offline after a crash (Windows keeps this setting across restarts).
    Set-Disk -Number $d.Number -IsOffline $true
  }
  $id = [guid]::NewGuid().ToString()
  $job = Join-Path $DkWork ('move-' + $id + '.json')
  $res = Join-Path $DkWork ('move-' + $id + '.result.json')
  $spec = [ordered]@{ version = 1; mode = $(if ($Resume) { 'resume' } else { 'start' }); disk = [ordered]@{ number = [int]$d.Number; uniqueId = $DiskId; size = $DiskSize; sectorSize = $SectorSize; guid = $DiskGuid; signature = $DiskSignature }; style = $Style; partGuid = $Guid; from = $From; to = $To; length = $Size }
  ConvertTo-Json -InputObject $spec -Depth 4 -Compress | Set-Content -Encoding UTF8 -LiteralPath $job
  $line = (@($DkMover.Args) + @('--drivekit-move-worker', $job) | ForEach-Object { '"' + $_ + '"' }) -join ' '
  $proc = Start-Process -FilePath $DkMover.Exe -ArgumentList $line -Wait -PassThru -WindowStyle Hidden
  if (-not (Test-Path -LiteralPath $res -PathType Leaf)) { throw "The partition mover stopped without reporting a result (exit code $($proc.ExitCode)). Disk $Disk stays offline so Windows does not mount a half-moved partition; open Partition Manager to resume the move." }
  $r = Get-Content -Raw -Encoding UTF8 -LiteralPath $res | ConvertFrom-Json
  if (-not $r.ok) {
    if (-not $r.touched) {
      Set-Disk -Number $d.Number -IsOffline $false
      throw "$([string]$r.error) Nothing on disk $Disk was changed."
    }
    throw "$([string]$r.error) Disk $Disk stays offline so Windows does not mount the half-moved partition; open Partition Manager to resume the move."
  }
  if ($r.warning) { Write-Output ([string]$r.warning) }
  Set-Disk -Number $d.Number -IsOffline $false
  Update-Disk -Number $d.Number
  if ($r.moved) {
    # Windows can take a moment to list the partitions of a disk that just came online.
    for ($i = 0; $i -lt 20 -and @(Get-Partition -DiskNumber $d.Number -ErrorAction SilentlyContinue | Where-Object { [UInt64]$_.Offset -eq $To }).Count -ne 1; $i++) { Start-Sleep -Milliseconds 500 }
    Get-DkPart -DiskId $DiskId -Disk $Disk -DiskSize $DiskSize -DiskGuid $DiskGuid -DiskSignature $DiskSignature -Guid $Guid -Offset $To -Size $Size | Out-Null
    Write-Output "The partition on disk $Disk now starts at byte $To."
  } else {
    Write-Output "The interrupted move on disk $Disk had not written anything; its journal was removed."
  }
}`

const MARK = '##DK-STEP'

/** How the elevated script starts DriveKit's partition mover: the app's exe plus its leading arguments. */
export interface MoverCommand {
  exe: string
  /** Arguments before the worker flag (the app folder when running unpackaged). */
  args: string[]
}

// Each value is wrapped in "..." on the Start-Process command line, so it may not contain a quote
// or end in a backslash (which would escape the closing quote).
const MOVER_ARG_RE = /^[^"\x00-\x1f]*[^"\\\x00-\x1f]$/

function moverLine(m: MoverCommand): string {
  if (!/^[A-Za-z]:\\/.test(m.exe) || !MOVER_ARG_RE.test(m.exe)) throw new Error(`Unexpected DriveKit executable path ${JSON.stringify(m.exe)}.`)
  for (const a of m.args) if (!MOVER_ARG_RE.test(a)) throw new Error(`Unexpected DriveKit argument ${JSON.stringify(a)}.`)
  const q = (s: string) => `'${s.replace(/'/g, "''")}'`
  return `$DkMover = @{ Exe = ${q(m.exe)}; Args = @(${m.args.map(q).join(', ')}) }`
}

/**
 * One script for the whole queue. Steps run in order; the first error stops the rest. A plan that
 * moves a partition needs `mover`: the elevated script starts DriveKit itself to copy the data.
 */
export function buildScript(steps: Step[], opts: { mover?: MoverCommand } = {}): string {
  if (steps.length === 0) throw new Error('There is nothing to apply.')
  const body = steps.map((s, i) => [`Write-Output '${MARK} ${i + 1} BEGIN'`, s.script, `Write-Output '${MARK} ${i + 1} DONE'`].join('\n'))
  const moves = steps.some((s) => s.moves)
  if (moves && !opts.mover) throw new Error('This plan moves a partition, but DriveKit did not say how to start its mover.')
  return [HELPERS, ...(moves ? [moverLine(opts.mover!)] : []), ...body].join('\n')
}

export interface RunReport {
  ok: boolean
  /** Number of steps that finished. */
  completed: number
  /** 1-based step that failed, or null. */
  failedStep: number | null
  error: string
  output: string
}

/** Reads the step markers from the elevated run's output. */
export function parseRun(code: number, stdout: string, stderr: string, total: number): RunReport {
  // Windows PowerShell writes redirected output as UTF-16; drop the NULs and BOM it leaves behind.
  const clean = (s: string) => s.replace(/\u0000|�|﻿/g, '')
  const out = clean(stdout)
  let begun = 0
  let done = 0
  for (const m of out.matchAll(/##DK-STEP (\d+) (BEGIN|DONE)/g)) {
    const n = Number(m[1])
    if (m[2] === 'BEGIN') begun = Math.max(begun, n)
    else done = Math.max(done, n)
  }
  const ok = code === 0 && done === total
  const output = out
    .split(/\r?\n/)
    .filter((l) => !l.startsWith(MARK))
    .join('\n')
    .trim()
  const error = clean(stderr).trim() || (ok ? '' : code === 0 ? `The script ended after ${done} of ${total} steps without reporting an error.` : `Exit code ${code}.`)
  return { ok, completed: done, failedStep: ok ? null : begun > done ? begun : done + 1 <= total ? done + 1 : null, error, output }
}
