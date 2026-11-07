// Turns planned steps into one PowerShell script and reads back which steps finished.

import type { Step } from './types'

/** Helper functions every step may use. They fail loudly instead of guessing. */
export const HELPERS = `$ErrorActionPreference = 'Stop'
function Get-DkPart([int]$Disk, [UInt64]$Offset, [UInt64]$Size) {
  $found = @(Get-Partition | Where-Object { $_.DiskNumber -eq $Disk -and $_.Offset -eq $Offset })
  if ($found.Count -ne 1) { throw "Disk $Disk has no partition at offset $Offset; the layout changed since the plan was made." }
  if ($found[0].Size -ne $Size) { throw "The partition at offset $Offset on disk $Disk is $($found[0].Size) bytes, expected $Size; the layout changed since the plan was made." }
  $found[0]
}
function Assert-DkSize($Part, [UInt64]$Size) {
  $s = $Part | Get-PartitionSupportedSize
  if ($Size -lt $s.SizeMin -or $Size -gt $s.SizeMax) { throw "Windows allows this partition to be between $($s.SizeMin) and $($s.SizeMax) bytes; the plan asked for $Size." }
}
function Invoke-DkDiskpart([string[]]$Lines) {
  $f = Join-Path $env:TEMP ('drivekit-diskpart-' + [guid]::NewGuid().ToString() + '.txt')
  Set-Content -Encoding ASCII -LiteralPath $f -Value $Lines
  try {
    & diskpart.exe /s $f | Write-Output
    if ($LASTEXITCODE -ne 0) { throw "diskpart failed with exit code $LASTEXITCODE" }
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
