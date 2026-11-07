// Windows disk operations for the clone writer worker, through the Storage cmdlets and the VSS
// WMI provider. Scripts are built only from validated integers, drive letters and GUIDs, never
// from free text. These run inside the already-elevated worker, so they call powershell.exe
// directly instead of going through runElevatedPowerShell (which would prompt again).

import { execFile } from 'node:child_process'
import { open } from 'node:fs/promises'
import { HandleDevice, openDevice, type BlockDevice } from '../../../engine/device'
import { openWritable, type WritableDevice } from '../../../engine/clone/writable'

export interface DiskInfo {
  number: number
  name: string
  size: number
  sectorSize: number
  isSystem: boolean
  isBoot: boolean
  isOffline: boolean
  partitionStyle: string
}

export interface Snapshot {
  id: string
  device: string
}

/** Everything a clone job needs from the operating system. Tests supply fakes backed by image files. */
export interface JobDeps {
  diskInfo(disk: number): Promise<DiskInfo>
  /** Disk number holding a file path, or null when it is not on a local disk (network share). */
  diskOfPath(path: string): Promise<number | null>
  /** Clears (whole-disk target) and takes the disk offline so raw writes are allowed. */
  prepareTarget(disk: number, opts: { clear: boolean }): Promise<void>
  /** Brings the disk back online (unless told not to) and rescans it. */
  releaseTarget(disk: number, opts: { online: boolean }): Promise<void>
  openDisk(disk: number, size: number, sectorSize: number): Promise<BlockDevice>
  openDiskWritable(disk: number, size: number, sectorSize: number): Promise<WritableDevice>
  createSnapshot(letter: string): Promise<Snapshot>
  deleteSnapshot(id: string): Promise<void>
  openSnapshot(snap: Snapshot, size: number, sectorSize: number): Promise<BlockDevice>
}

function diskNo(n: number): number {
  if (!Number.isSafeInteger(n) || n < 0 || n > 999) throw new Error(`Invalid disk number ${n}`)
  return n
}

export function physicalDrivePath(n: number): string {
  return `\\\\.\\PhysicalDrive${diskNo(n)}`
}

const GUID_RE = /^\{[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}\}$/
const SHADOW_RE = /^\\\\\?\\GLOBALROOT\\Device\\HarddiskVolumeShadowCopy\d{1,6}$/

export function runPowerShell(script: string, timeoutMs = 10 * 60 * 1000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `$ErrorActionPreference = 'Stop'\n${script}`],
      { windowsHide: true, maxBuffer: 4 * 1024 * 1024, timeout: timeoutMs },
      (err, stdout, stderr) => {
        if (err) reject(new Error(stderr.trim() || err.message))
        else resolve(stdout)
      }
    )
  })
}

export function diskInfoScript(n: number): string {
  return `Get-Disk -Number ${diskNo(n)} | Select-Object Number,FriendlyName,Size,LogicalSectorSize,IsSystem,IsBoot,IsOffline,@{n='Style';e={[string]$_.PartitionStyle}} | ConvertTo-Json -Compress`
}

/** Clear-Disk needs an online disk; raw writes need an offline one (no mounted volumes). */
export function prepareScript(n: number, clear: boolean): string {
  const d = diskNo(n)
  return [
    `$d = Get-Disk -Number ${d}`,
    `if ($d.IsSystem -or $d.IsBoot) { throw 'Disk ${d} is the system or boot disk; refusing to change it' }`,
    `if ($d.IsReadOnly) { Set-Disk -Number ${d} -IsReadOnly $false }`,
    ...(clear
      ? [`if ($d.IsOffline) { Set-Disk -Number ${d} -IsOffline $false }`, `if ([string]$d.PartitionStyle -ne 'RAW') { Clear-Disk -Number ${d} -RemoveData -RemoveOEM -Confirm:$false }`]
      : []),
    `if (-not (Get-Disk -Number ${d}).IsOffline) { Set-Disk -Number ${d} -IsOffline $true }`
  ].join('\n')
}

export function releaseScript(n: number, online: boolean): string {
  const d = diskNo(n)
  return [...(online ? [`Set-Disk -Number ${d} -IsOffline $false`] : []), `Update-Disk -Number ${d}`].join('\n')
}

export function diskOfPathScript(letter: string): string {
  if (!/^[A-Za-z]$/.test(letter)) throw new Error('Invalid drive letter')
  // A letter with no partition (network drive, subst) is a real "not on a local disk" answer.
  return `$p = Get-Partition -DriveLetter ${letter.toUpperCase()} -ErrorAction SilentlyContinue; if ($p) { $p.DiskNumber } else { '' }`
}

export function createSnapshotScript(letter: string): string {
  if (!/^[A-Za-z]$/.test(letter)) throw new Error('Invalid drive letter')
  return [
    `$r = Invoke-CimMethod -ClassName Win32_ShadowCopy -MethodName Create -Arguments @{ Volume = '${letter.toUpperCase()}:\\'; Context = 'ClientAccessible' }`,
    `if ($r.ReturnValue -ne 0) { throw "Creating a shadow copy of ${letter.toUpperCase()}: failed (code $($r.ReturnValue))" }`,
    `$s = Get-CimInstance Win32_ShadowCopy | Where-Object { $_.ID -eq $r.ShadowID }`,
    `ConvertTo-Json -Compress @{ id = [string]$r.ShadowID; device = [string]$s.DeviceObject }`
  ].join('\n')
}

export function deleteSnapshotScript(id: string): string {
  if (!GUID_RE.test(id)) throw new Error('Invalid shadow copy id')
  return `Get-CimInstance Win32_ShadowCopy | Where-Object { $_.ID -eq '${id}' } | Remove-CimInstance`
}

export function parseDiskInfo(json: string): DiskInfo {
  const d = JSON.parse(json) as { Number: number; FriendlyName: string; Size: number; LogicalSectorSize: number; IsSystem: boolean; IsBoot: boolean; IsOffline: boolean; Style: string }
  if (typeof d?.Number !== 'number' || typeof d.Size !== 'number') throw new Error('Unexpected Get-Disk output')
  return {
    number: d.Number,
    name: String(d.FriendlyName ?? ''),
    size: d.Size,
    sectorSize: d.LogicalSectorSize || 512,
    isSystem: d.IsSystem === true,
    isBoot: d.IsBoot === true,
    isOffline: d.IsOffline === true,
    partitionStyle: String(d.Style ?? '')
  }
}

export function driveLetterOf(path: string): string | null {
  const m = /^([A-Za-z]):[\\/]/.exec(path)
  return m ? m[1]!.toUpperCase() : null
}

/** The real operations, used by the elevated worker. */
export function windowsDeps(): JobDeps {
  return {
    async diskInfo(n) {
      return parseDiskInfo(await runPowerShell(diskInfoScript(n)))
    },
    async diskOfPath(path) {
      const letter = driveLetterOf(path)
      if (!letter) return null
      const out = (await runPowerShell(diskOfPathScript(letter))).trim()
      return out === '' ? null : Number(out)
    },
    async prepareTarget(n, { clear }) {
      await runPowerShell(prepareScript(n, clear))
    },
    async releaseTarget(n, { online }) {
      await runPowerShell(releaseScript(n, online))
    },
    openDisk: (n, size, sectorSize) => openDevice(physicalDrivePath(n), { size, sectorSize }),
    openDiskWritable: (n, size, sectorSize) => openWritable(physicalDrivePath(n), { size, sectorSize }),
    async createSnapshot(letter) {
      const s = JSON.parse(await runPowerShell(createSnapshotScript(letter))) as Snapshot
      if (!GUID_RE.test(s.id) || !SHADOW_RE.test(s.device)) throw new Error(`Unexpected shadow copy answer for ${letter}:`)
      return s
    },
    async deleteSnapshot(id) {
      await runPowerShell(deleteSnapshotScript(id))
    },
    async openSnapshot(snap, size, sectorSize) {
      if (!SHADOW_RE.test(snap.device)) throw new Error('Invalid shadow copy device')
      const fh = await open(snap.device, 'r')
      // Shadow copy devices are volume devices: sector-aligned reads, size given by the partition.
      return new HandleDevice(snap.device, fh, size, sectorSize)
    }
  }
}
