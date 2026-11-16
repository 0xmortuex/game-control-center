// Lists physical disks, partitions and volumes through Windows' own Storage cmdlets (read-only).

import { execFile } from 'node:child_process'

export interface WinPartition {
  number: number
  offset: number
  size: number
  letter: string | null
  label: string | null
  fileSystem: string | null
  type: string | null
}

export interface WinDisk {
  number: number
  name: string
  size: number
  busType: string
  partitionStyle: string
  sectorSize: number
  isSystem: boolean
  isBoot: boolean
  partitions: WinPartition[]
}

const SCRIPT = `
$ErrorActionPreference = 'Stop'
$d = @(Get-Disk | Select-Object Number,FriendlyName,Size,BusType,PartitionStyle,LogicalSectorSize,IsSystem,IsBoot)
$p = @(Get-Partition | Select-Object DiskNumber,PartitionNumber,Offset,Size,Type,@{n='Letter';e={ if ($_.DriveLetter -and $_.DriveLetter -ne [char]0) { [string]$_.DriveLetter } else { $null } }})
$v = @(Get-Volume | Where-Object { $_.DriveLetter } | Select-Object @{n='Letter';e={[string]$_.DriveLetter}},FileSystemLabel,FileSystem)
ConvertTo-Json -Compress -Depth 4 @{ disks = $d; partitions = $p; volumes = $v }
`

function runPowerShell(script: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, maxBuffer: 16 * 1024 * 1024, timeout: 60000 },
      (err, stdout, stderr) => {
        if (err) reject(new Error(`Listing disks failed: ${stderr.trim() || err.message}`))
        else resolve(stdout)
      }
    )
  })
}

interface Raw {
  disks: { Number: number; FriendlyName: string; Size: number; BusType: string | number; PartitionStyle: string | number; LogicalSectorSize: number; IsSystem: boolean; IsBoot: boolean }[]
  partitions: { DiskNumber: number; PartitionNumber: number; Offset: number; Size: number; Type: string | null; Letter: string | null }[]
  volumes: { Letter: string; FileSystemLabel: string | null; FileSystem: string | null }[]
}

const BUS: Record<number, string> = { 1: 'SCSI', 3: 'ATA', 7: 'USB', 8: 'RAID', 10: 'SAS', 11: 'SATA', 12: 'SD', 13: 'MMC', 17: 'NVMe' }
const STYLE: Record<number, string> = { 0: 'RAW', 1: 'MBR', 2: 'GPT' }

export function parseDiskJson(json: string): WinDisk[] {
  const raw = JSON.parse(json) as Raw
  const vols = new Map(raw.volumes.map((v) => [v.Letter.toUpperCase(), v]))
  return raw.disks
    .map((d) => ({
      number: d.Number,
      name: d.FriendlyName,
      size: d.Size,
      busType: typeof d.BusType === 'number' ? (BUS[d.BusType] ?? String(d.BusType)) : d.BusType,
      partitionStyle: typeof d.PartitionStyle === 'number' ? (STYLE[d.PartitionStyle] ?? String(d.PartitionStyle)) : d.PartitionStyle,
      sectorSize: d.LogicalSectorSize || 512,
      isSystem: d.IsSystem,
      isBoot: d.IsBoot,
      partitions: raw.partitions
        .filter((p) => p.DiskNumber === d.Number)
        .sort((a, b) => a.Offset - b.Offset)
        .map((p) => {
          const letter = p.Letter ? p.Letter.toUpperCase() : null
          const v = letter ? vols.get(letter) : undefined
          return { number: p.PartitionNumber, offset: p.Offset, size: p.Size, letter, label: v?.FileSystemLabel || null, fileSystem: v?.FileSystem || null, type: p.Type }
        })
    }))
    .sort((a, b) => a.number - b.number)
}

export async function listDisks(): Promise<WinDisk[]> {
  return parseDiskJson(await runPowerShell(SCRIPT))
}

export async function isElevated(): Promise<boolean> {
  const out = await runPowerShell(
    '([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)'
  )
  return out.trim() === 'True'
}
