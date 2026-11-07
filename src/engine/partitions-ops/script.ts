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
}`

const MARK = '##DK-STEP'

/** One script for the whole queue. Steps run in order; the first error stops the rest. */
export function buildScript(steps: Step[]): string {
  if (steps.length === 0) throw new Error('There is nothing to apply.')
  const body = steps.map((s, i) => [`Write-Output '${MARK} ${i + 1} BEGIN'`, s.script, `Write-Output '${MARK} ${i + 1} DONE'`].join('\n'))
  return [HELPERS, ...body].join('\n')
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
