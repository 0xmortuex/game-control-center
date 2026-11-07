// Builds the planner's LayoutState from listDisks() output plus an extra read-only query
// (partition flags, volumes by access path, supported resize sizes).

import type { DiskState, LayoutState, PartState } from './types'

/** Same shape as src/main/windisks.ts WinDisk (kept structural so the engine has no main imports). */
export interface BaseDisk {
  number: number
  name: string
  size: number
  partitionStyle: string
  sectorSize: number
  isSystem: boolean
  isBoot: boolean
  partitions: { number: number; offset: number; size: number; letter: string | null; label: string | null; fileSystem: string | null; type: string | null }[]
}

/** Read-only PowerShell query whose JSON parseExtra() reads. Get-PartitionSupportedSize needs admin; failures are reported per partition. */
export const EXTRA_SCRIPT = `
$ErrorActionPreference = 'Stop'
$vols = @(Get-Volume | Where-Object { $_.Path } | Select-Object Path,FileSystem,FileSystemLabel,Size,SizeRemaining)
$all = @(Get-Partition)
$parts = @($all | ForEach-Object { [pscustomobject]@{ Disk = $_.DiskNumber; Number = $_.PartitionNumber; Offset = $_.Offset; Size = $_.Size; Guid = $_.Guid; GptType = $_.GptType; MbrType = $_.MbrType; IsSystem = [bool]$_.IsSystem; IsBoot = [bool]$_.IsBoot; IsActive = [bool]$_.IsActive; Paths = @($_.AccessPaths | Where-Object { $_ }) } })
$disks = @(Get-Disk | Select-Object Number,Size,IsOffline,IsReadOnly,UniqueId,Guid,Signature,SerialNumber)
$letters = @(Get-PSDrive -PSProvider FileSystem | Where-Object { $_.Name.Length -eq 1 } | ForEach-Object { [string]$_.Name })
$sizes = @($all | ForEach-Object {
  $p = $_
  try { $s = $p | Get-PartitionSupportedSize; [pscustomobject]@{ Disk = $p.DiskNumber; Number = $p.PartitionNumber; Min = $s.SizeMin; Max = $s.SizeMax; Error = $null } }
  catch { [pscustomobject]@{ Disk = $p.DiskNumber; Number = $p.PartitionNumber; Min = $null; Max = $null; Error = $_.Exception.Message } }
})
ConvertTo-Json -Compress -Depth 6 @{ volumes = $vols; parts = $parts; disks = $disks; letters = $letters; sizes = $sizes }
`

export interface Extra {
  volumes: { Path: string; FileSystem: string | null; FileSystemLabel: string | null; Size: number; SizeRemaining: number }[]
  parts: { Disk: number; Number: number; Offset?: number; Size?: number; Guid?: string | null; GptType: string | null; MbrType: number | null; IsSystem: boolean; IsBoot: boolean; IsActive: boolean; Paths: string[] | string | null }[]
  disks: { Number: number; Size?: number; IsOffline: boolean; IsReadOnly: boolean; UniqueId?: string | null; Guid?: string | null; Signature?: number | null; SerialNumber?: string | null }[]
  letters: string[] | string | null
  sizes: { Disk: number; Number: number; Min: number | null; Max: number | null; Error: string | null }[]
}

const arr = <T>(v: T[] | T | null | undefined): T[] => (v === null || v === undefined ? [] : Array.isArray(v) ? v : [v])

export function parseExtra(json: string): Extra {
  const raw = JSON.parse(json) as Partial<Extra>
  return {
    volumes: arr(raw.volumes),
    parts: arr(raw.parts),
    disks: arr(raw.disks),
    letters: arr(raw.letters),
    sizes: arr(raw.sizes)
  }
}

export interface BuiltState {
  state: LayoutState
  /** Things the user should know about the data (e.g. resize limits unknown without admin). */
  notes: string[]
}

export function buildState(base: BaseDisk[], extra: Extra, systemDrive: string): BuiltState {
  const systemLetter = systemDrive.replace(/:.*$/, '').toUpperCase()
  if (!/^[A-Z]$/.test(systemLetter)) throw new Error(`Unexpected Windows drive ${JSON.stringify(systemDrive)}.`)
  const notes = new Set<string>()
  const vols = new Map(extra.volumes.map((v) => [v.Path.toLowerCase(), v]))
  const disks: DiskState[] = base.map((d) => {
    const xd = extra.disks.find((x) => x.Number === d.number)
    if (!xd) throw new Error(`Disk ${d.number} disappeared while DriveKit was reading the layout. Refresh to try again.`)
    if (xd.Size !== undefined && xd.Size !== d.size) throw new Error(`Disk ${d.number} changed while DriveKit was reading the layout. Refresh to try again.`)
    const partitions: PartState[] = d.partitions.map((p) => {
      const xp = extra.parts.find((x) => x.Disk === d.number && x.Number === p.number)
      if (!xp || (xp.Offset !== undefined && xp.Offset !== p.offset) || (xp.Size !== undefined && xp.Size !== p.size))
        throw new Error(`Partition ${p.number} on disk ${d.number} changed while DriveKit was reading the layout. Refresh to try again.`)
      const vol = arr(xp.Paths)
        .map((path) => vols.get(path.toLowerCase()))
        .find((v) => v !== undefined)
      const sz = extra.sizes.find((x) => x.Disk === d.number && x.Number === p.number)
      if (sz?.Error) notes.add(/CIM resource|access/i.test(sz.Error) ? 'Exact resize limits need administrator rights; Windows checks them when the queue runs.' : `Resize limits for partition ${p.number} on disk ${d.number}: ${sz.Error.trim()}`)
      return {
        number: p.number,
        offset: p.offset,
        size: p.size,
        guid: typeof xp.Guid === 'string' && xp.Guid.trim() ? xp.Guid.trim().toLowerCase() : null,
        letter: p.letter,
        label: (vol ? vol.FileSystemLabel : p.label) || null,
        fileSystem: (vol ? vol.FileSystem : p.fileSystem) || null,
        type: p.type,
        gptType: xp.GptType ? xp.GptType.toLowerCase() : null,
        mbrType: typeof xp.MbrType === 'number' ? xp.MbrType : null,
        isSystem: xp.IsSystem,
        isBoot: xp.IsBoot,
        isActive: xp.IsActive,
        usedBytes: vol && vol.Size > 0 ? vol.Size - vol.SizeRemaining : null,
        sizeMin: sz && !sz.Error && typeof sz.Min === 'number' ? sz.Min : null,
        sizeMax: sz && !sz.Error && typeof sz.Max === 'number' ? sz.Max : null
      }
    })
    return {
      number: d.number,
      name: d.name,
      size: d.size,
      uniqueId: typeof xd.UniqueId === 'string' && xd.UniqueId.trim() ? xd.UniqueId : null,
      guid: typeof xd.Guid === 'string' && xd.Guid.trim() ? xd.Guid.trim().toLowerCase() : null,
      signature: typeof xd.Signature === 'number' ? xd.Signature : null,
      serialNumber: typeof xd.SerialNumber === 'string' && xd.SerialNumber.trim() ? xd.SerialNumber.trim() : null,
      partitionStyle: d.partitionStyle,
      sectorSize: d.sectorSize,
      isSystem: d.isSystem,
      isBoot: d.isBoot,
      isOffline: xd.IsOffline,
      isReadOnly: xd.IsReadOnly,
      partitions
    }
  })
  const partLetters = new Set(disks.flatMap((d) => d.partitions.map((p) => p.letter).filter((l): l is string => l !== null)))
  const reservedLetters = arr(extra.letters)
    .map((l) => String(l).toUpperCase())
    .filter((l) => /^[A-Z]$/.test(l) && !partLetters.has(l))
  return { state: { disks, systemLetter, reservedLetters }, notes: [...notes] }
}
