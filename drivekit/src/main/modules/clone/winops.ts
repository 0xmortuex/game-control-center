// Windows disk operations for the clone writer worker, through the Storage cmdlets and the VSS
// WMI provider. Scripts are built only from validated integers, drive letters and GUIDs, never
// from free text; free text (disk IDs, serial numbers) travels as JSON in an environment variable.
// These run inside the already-elevated worker, so they call powershell.exe directly instead of
// going through runElevatedPowerShell (which would prompt again).
//
// Only Storage cmdlets and CIM run here, no native tools, so stderr from native programs cannot
// abort a script half-way. Nothing here writes a temporary file (no Add-Type, which compiles into
// %TEMP%: a user-writable folder that elevated code must not use).

import { execFile } from 'node:child_process'
import { lookup } from 'node:dns/promises'
import { realpath } from 'node:fs/promises'
import { open } from 'node:fs/promises'
import { isIP } from 'node:net'
import { hostname, networkInterfaces } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fsPath, HandleDevice, openDevice, type BlockDevice } from '../../../engine/device'
import { openWritable, type WritableDevice } from '../../../engine/clone/writable'
import { JobError, normGuid, type ByteRange, type DiskFacts, type DiskIdentity } from './protocol'

export interface DiskInfo {
  number: number
  name: string
  size: number
  sectorSize: number
  isSystem: boolean
  isBoot: boolean
  isOffline: boolean
  isReadOnly: boolean
  partitionStyle: string
  identity: DiskIdentity
}

export interface Snapshot {
  id: string
  device: string
}

/** How the target disk was before the job touched it, so release can put it back. */
export interface TargetState {
  readOnly: boolean
  offline: boolean
}

/** What prepare re-checks on the live disk right before it changes anything. */
export interface TargetExpect {
  identity: DiskIdentity
  size: number
  sectorSize: number
  range?: ByteRange
  partGuid?: string
}

/** Everything a clone job needs from the operating system. Tests supply fakes backed by image files. */
export interface JobDeps {
  diskInfo(disk: number): Promise<DiskInfo>
  /**
   * Disk number holding a file path, or null when it is on another computer (network share).
   * Throws when it cannot tell (never answers "not on that disk" by default).
   */
  diskOfPath(path: string): Promise<number | null>
  /**
   * Re-checks the disk against `expect`, clears it (whole-disk target) and takes it offline so raw
   * writes are allowed. Resolves with how the disk was before.
   */
  prepareTarget(disk: number, opts: { clear: boolean; expect: TargetExpect }): Promise<TargetState>
  /** Brings the disk back online (when `online`), restores read-only (when `readOnly`) and rescans it. */
  releaseTarget(disk: number, opts: { online: boolean; readOnly: boolean; uniqueId: string }): Promise<void>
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

export function runPowerShell(script: string, opts: { timeoutMs?: number; env?: Record<string, string> } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `$ErrorActionPreference = 'Stop'\n${script}`],
      { windowsHide: true, maxBuffer: 4 * 1024 * 1024, timeout: opts.timeoutMs ?? 10 * 60 * 1000, env: { ...process.env, ...(opts.env ?? {}) } },
      (err, stdout, stderr) => {
        if (err) reject(new Error(stderr.trim() || err.message))
        else resolve(stdout)
      }
    )
  })
}

// ---------------------------------------------------------------- identity

interface RawIdentity {
  UniqueId?: unknown
  Guid?: unknown
  Signature?: unknown
  SerialNumber?: unknown
}

/** Builds a DiskIdentity from Get-Disk fields. A missing UniqueId becomes '' (the planner blocks it). */
export function identityFromRaw(d: RawIdentity): DiskIdentity {
  const serial = typeof d.SerialNumber === 'string' ? d.SerialNumber.trim() : ''
  return {
    uniqueId: typeof d.UniqueId === 'string' ? d.UniqueId : '',
    guid: normGuid(d.Guid, 'Get-Disk Guid'),
    signature: typeof d.Signature === 'number' && Number.isSafeInteger(d.Signature) && d.Signature > 0 ? d.Signature : null,
    serial: serial || null
  }
}

const IDENTITY_FIELDS = `UniqueId,@{n='Guid';e={[string]$_.Guid}},Signature,SerialNumber`

export function diskInfoScript(n: number): string {
  return `Get-Disk -Number ${diskNo(n)} | Select-Object Number,FriendlyName,Size,LogicalSectorSize,IsSystem,IsBoot,IsOffline,IsReadOnly,@{n='Style';e={[string]$_.PartitionStyle}},${IDENTITY_FIELDS} | ConvertTo-Json -Compress`
}

/** Read-only: identity and partition GUIDs of every disk, for planning. */
export const IDENTITIES_SCRIPT = [
  `$d = @(Get-Disk | Select-Object Number,Size,LogicalSectorSize,${IDENTITY_FIELDS})`,
  `$p = @(Get-Partition | Select-Object DiskNumber,PartitionNumber,Offset,Size,@{n='Guid';e={[string]$_.Guid}})`,
  `ConvertTo-Json -Compress -Depth 4 @{ disks = $d; partitions = $p }`
].join('\n')

function num(v: unknown, what: string): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw new Error(`Unexpected ${what} in the disk identity answer`)
  return v
}

export function parseIdentities(json: string): Map<number, DiskFacts> {
  const raw = JSON.parse(json) as { disks?: unknown; partitions?: unknown }
  if (!raw || !Array.isArray(raw.disks) || !Array.isArray(raw.partitions)) throw new Error('Unexpected disk identity answer')
  const out = new Map<number, DiskFacts>()
  for (const d of raw.disks as (RawIdentity & { Number: unknown; Size: unknown; LogicalSectorSize: unknown })[]) {
    const n = num(d.Number, 'disk number')
    out.set(n, { identity: identityFromRaw(d), size: num(d.Size, 'disk size'), sectorSize: num(d.LogicalSectorSize || 512, 'sector size'), partitions: [] })
  }
  for (const p of raw.partitions as { DiskNumber: unknown; PartitionNumber: unknown; Offset: unknown; Size: unknown; Guid: unknown }[]) {
    const f = out.get(num(p.DiskNumber, 'disk number'))
    if (!f) continue
    f.partitions.push({ number: num(p.PartitionNumber, 'partition number'), offset: num(p.Offset, 'partition offset'), size: num(p.Size, 'partition size'), guid: normGuid(p.Guid, 'partition Guid') })
  }
  return out
}

export async function diskIdentities(): Promise<Map<number, DiskFacts>> {
  return parseIdentities(await runPowerShell(IDENTITIES_SCRIPT, { timeoutMs: 60000 }))
}

// ---------------------------------------------------------------- prepare / release

const stripBraces = (g: string | null | undefined) => (g ? g.replace(/[{}]/g, '').toLowerCase() : '')

/** The JSON prepareScript reads from DRIVEKIT_EXPECT. Free text never enters the script itself. */
export function expectEnv(e: TargetExpect): string {
  return JSON.stringify({
    uniqueId: e.identity.uniqueId,
    guid: stripBraces(e.identity.guid),
    signature: e.identity.signature === null ? '' : String(e.identity.signature),
    serial: e.identity.serial ?? '',
    size: e.size,
    sectorSize: e.sectorSize,
    range: e.range ?? null,
    partGuid: stripBraces(e.partGuid)
  })
}

/**
 * Re-checks the target, then makes raw writes possible. Clear-Disk needs an online disk; raw writes
 * need an offline one (no mounted volumes). The partition check runs while the disk is still online,
 * because Windows may not list the partitions of an offline disk; job.ts checks the raw table again
 * after the disk is offline. Prints the disk's original read-only/offline state as JSON.
 */
export function prepareScript(n: number, clear: boolean): string {
  const d = diskNo(n)
  return [
    `$want = ConvertFrom-Json $env:DRIVEKIT_EXPECT`,
    `$d = Get-Disk -Number ${d}`,
    `$g = if ($d.Guid) { ([string]$d.Guid).Replace('{','').Replace('}','').ToLowerInvariant() } else { '' }`,
    `$s = if ($d.Signature) { [string]$d.Signature } else { '' }`,
    `$n = if ($d.SerialNumber) { ([string]$d.SerialNumber).Trim() } else { '' }`,
    `if (([string]$d.UniqueId -cne [string]$want.uniqueId) -or ($g -cne [string]$want.guid) -or ($s -cne [string]$want.signature) -or ($n -cne [string]$want.serial) -or ([int64]$d.Size -ne [int64]$want.size) -or ([int64]$d.LogicalSectorSize -ne [int64]$want.sectorSize)) { throw 'Disk ${d} is not the disk that was planned (its ID, size or sector size changed). Nothing was changed; plan the job again.' }`,
    `if ($d.IsSystem -or $d.IsBoot) { throw 'Disk ${d} is the system or boot disk; refusing to change it' }`,
    `$state = @{ readOnly = [bool]$d.IsReadOnly; offline = [bool]$d.IsOffline }`,
    `if ($want.range) {`,
    `  $ro = [int64]$want.range.offset; $rl = [int64]$want.range.length`,
    `  $m = @(Get-Partition -DiskNumber ${d} -ErrorAction SilentlyContinue | Where-Object { [string]$_.Type -ne 'Extended' -and [int64]$_.Offset -lt ($ro + $rl) -and ([int64]$_.Offset + [int64]$_.Size) -gt $ro })`,
    `  if ($m.Count -ne 1 -or [int64]$m[0].Offset -ne $ro -or [int64]$m[0].Size -ne $rl) { throw 'The target partition on disk ${d} is not where it was planned (or the disk is offline). Nothing was changed; plan the job again.' }`,
    `  if ([string]$want.partGuid -and ([string]$m[0].Guid).Replace('{','').Replace('}','').ToLowerInvariant() -cne [string]$want.partGuid) { throw 'The target partition on disk ${d} is a different partition than the one planned. Nothing was changed.' }`,
    `}`,
    `if ($d.IsReadOnly) { Set-Disk -Number ${d} -IsReadOnly $false }`,
    ...(clear
      ? [`if ($d.IsOffline) { Set-Disk -Number ${d} -IsOffline $false }`, `if ([string]$d.PartitionStyle -ne 'RAW') { Clear-Disk -Number ${d} -RemoveData -RemoveOEM -Confirm:$false }`]
      : []),
    `if (-not (Get-Disk -Number ${d}).IsOffline) { Set-Disk -Number ${d} -IsOffline $true }`,
    `ConvertTo-Json -Compress $state`
  ].join('\n')
}

export function parseTargetState(stdout: string): TargetState {
  const line = stdout.trim().split(/\r?\n/).at(-1) ?? ''
  let v: unknown
  try {
    v = JSON.parse(line)
  } catch {
    throw new Error(`Unexpected answer while preparing the disk: ${line.slice(0, 200)}`)
  }
  const o = v as { readOnly?: unknown; offline?: unknown }
  if (typeof o?.readOnly !== 'boolean' || typeof o.offline !== 'boolean') throw new Error(`Unexpected answer while preparing the disk: ${line.slice(0, 200)}`)
  return { readOnly: o.readOnly, offline: o.offline }
}

/** Puts the disk back as it was: online only if asked, read-only again if it was. Checks it is still the same disk. */
export function releaseScript(n: number, opts: { online: boolean; readOnly: boolean }): string {
  const d = diskNo(n)
  return [
    `$want = ConvertFrom-Json $env:DRIVEKIT_EXPECT`,
    `$d = Get-Disk -Number ${d}`,
    `if ([string]$d.UniqueId -cne [string]$want.uniqueId) { throw 'Disk ${d} is no longer the disk this job wrote to; DriveKit leaves it as it is' }`,
    ...(opts.online ? [`if ($d.IsOffline) { Set-Disk -Number ${d} -IsOffline $false }`] : []),
    ...(opts.readOnly ? [`Set-Disk -Number ${d} -IsReadOnly $true`] : []),
    `Update-Disk -Number ${d}`
  ].join('\n')
}

// ---------------------------------------------------------------- which disk holds a file

/** Host of a UNC path (\\host\share\... or \\?\UNC\host\share\...), or null for a local path. */
export function uncHost(p: string): string | null {
  const s = p.replace(/\//g, '\\')
  const long = /^\\\\\?\\UNC\\([^\\]+)(?:\\|$)/i.exec(s)
  if (long) return long[1]!
  if (/^\\\\[?.]\\/.test(s)) return null
  const m = /^\\\\([^\\]+)(?:\\|$)/.exec(s)
  return m ? m[1]! : null
}

function isLoopback(a: string): boolean {
  const x = a.toLowerCase()
  return /^127\./.test(x) || x === '::1' || x === '0.0.0.0' || x === '::' || /^::ffff:127\./.test(x)
}

/** Normalises a UNC host: drops WebDAV suffixes (@SSL, @8080), a trailing dot and the ipv6-literal.net form. */
export function normHost(host: string): string {
  let h = host.toLowerCase().split('@')[0]!.replace(/\.$/, '')
  const v6 = /^(.+)\.ipv6-literal\.net$/.exec(h)
  if (v6) h = v6[1]!.replace(/-/g, ':').replace(/s.*$/, '')
  return h.replace(/^\[|\]$/g, '')
}

/**
 * True when a UNC host names this computer. `resolved` is what the name resolves to (may be empty
 * for an IP literal). Pure, so it can be tested; windowsDeps feeds it the real names and addresses.
 */
export function isLocalHost(host: string, local: { hostname: string; addresses: string[] }, resolved: string[]): boolean {
  const h = normHost(host)
  const me = local.hostname.toLowerCase()
  const mine = new Set(local.addresses.map((a) => a.toLowerCase().replace(/%.*$/, '')))
  if (h === '' || h === '.' || h === '?' || h === 'localhost' || h === me) return true
  // A name whose first label is this computer's name (MYPC.corp.example) is this computer.
  if (isIP(h) === 0 && h.split('.')[0] === me.split('.')[0]) return true
  for (const a of [h, ...resolved.map((x) => x.toLowerCase().replace(/%.*$/, ''))]) {
    if (isIP(a) !== 0 && (isLoopback(a) || mine.has(a))) return true
  }
  return false
}

/** Parses the answer of ACCESS_PATHS_SCRIPT: every partition's disk number and access paths. */
export function parseAccessPaths(json: string): { disk: number; paths: string[] }[] {
  let raw: unknown
  try {
    raw = JSON.parse(json)
  } catch {
    throw new JobError(`Unexpected answer from Get-Partition: ${json.trim().slice(0, 200)}`)
  }
  if (!Array.isArray(raw)) throw new JobError('Unexpected answer from Get-Partition')
  return raw.map((p: { DiskNumber?: unknown; AccessPaths?: unknown }) => {
    if (typeof p?.DiskNumber !== 'number' || !Number.isSafeInteger(p.DiskNumber) || p.DiskNumber < 0) throw new JobError('Unexpected disk number from Get-Partition')
    const ap = p.AccessPaths
    const paths = ap === null || ap === undefined ? [] : Array.isArray(ap) ? ap : [ap]
    if (!paths.every((x) => typeof x === 'string')) throw new JobError('Unexpected access path from Get-Partition')
    return { disk: p.DiskNumber, paths: paths as string[] }
  })
}

export const ACCESS_PATHS_SCRIPT = `ConvertTo-Json -Compress -Depth 3 -InputObject @(Get-Partition | Select-Object DiskNumber,AccessPaths)`

/**
 * Disk holding `real` (a resolved local path): the partition whose access path (drive letter,
 * mount folder or \\?\Volume{...}\) is the longest prefix of it. Throws when no partition or more
 * than one disk matches: an unknown answer must never count as "not on the target".
 */
export function diskOfAccessPath(real: string, parts: { disk: number; paths: string[] }[]): number {
  const norm = (x: string) => {
    const y = x.replace(/\//g, '\\').toLowerCase().replace(/^\\\\\?\\(?=[a-z]:)/, '')
    return y.endsWith('\\') ? y : `${y}\\`
  }
  const target = norm(real)
  let best = -1
  let disks = new Set<number>()
  for (const p of parts) {
    for (const ap of p.paths) {
      const a = norm(ap)
      if (!target.startsWith(a)) continue
      if (a.length > best) {
        best = a.length
        disks = new Set([p.disk])
      } else if (a.length === best) disks.add(p.disk)
    }
  }
  if (best < 0) throw new JobError(`Could not find which disk holds ${real}, so DriveKit cannot make sure it is not the disk being overwritten`)
  if (disks.size !== 1) throw new JobError(`${real} is on a volume that spans disks ${[...disks].join(', ')}; choose an image on a plain volume`)
  return [...disks][0]!
}

/** Real path of a file, or of its folder when the file does not exist yet (a new image). */
export async function realPathOf(p: string): Promise<string> {
  try {
    return await realpath(p)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    return join(await realpath(dirname(p)), basename(p))
  }
}

export function localMachine(): { hostname: string; addresses: string[] } {
  const addresses: string[] = []
  for (const list of Object.values(networkInterfaces())) for (const a of list ?? []) addresses.push(a.address)
  return { hostname: hostname(), addresses }
}

// ---------------------------------------------------------------- snapshots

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
  const d = JSON.parse(json) as RawIdentity & { Number: number; FriendlyName: string; Size: number; LogicalSectorSize: number; IsSystem: boolean; IsBoot: boolean; IsOffline: boolean; IsReadOnly: boolean; Style: string }
  if (typeof d?.Number !== 'number' || typeof d.Size !== 'number') throw new Error('Unexpected Get-Disk output')
  return {
    number: d.Number,
    name: String(d.FriendlyName ?? ''),
    size: d.Size,
    sectorSize: d.LogicalSectorSize || 512,
    isSystem: d.IsSystem === true,
    isBoot: d.IsBoot === true,
    isOffline: d.IsOffline === true,
    isReadOnly: d.IsReadOnly === true,
    partitionStyle: String(d.Style ?? ''),
    identity: identityFromRaw(d)
  }
}

/** The real operations, used by the elevated worker (and, read-only parts, by the app). */
export function windowsDeps(): JobDeps {
  return {
    async diskInfo(n) {
      return parseDiskInfo(await runPowerShell(diskInfoScript(n)))
    },
    async diskOfPath(path) {
      const real = await realPathOf(path)
      const host = uncHost(real)
      if (host !== null) {
        const h = normHost(host)
        let resolved: string[] = []
        if (isIP(h) === 0) {
          try {
            resolved = (await lookup(h, { all: true })).map((a) => a.address)
          } catch (e) {
            throw new JobError(`Could not tell whether \\\\${host} is this computer (${(e as Error).message}); copy the image to a local folder first`)
          }
        }
        if (isLocalHost(host, localMachine(), resolved)) throw new JobError(`${path} is a network path to this computer; use the local path of the image instead`)
        return null
      }
      return diskOfAccessPath(real, parseAccessPaths(await runPowerShell(ACCESS_PATHS_SCRIPT, { timeoutMs: 60000 })))
    },
    async prepareTarget(n, { clear, expect }) {
      return parseTargetState(await runPowerShell(prepareScript(n, clear), { env: { DRIVEKIT_EXPECT: expectEnv(expect) } }))
    },
    async releaseTarget(n, { online, readOnly, uniqueId }) {
      await runPowerShell(releaseScript(n, { online, readOnly }), { env: { DRIVEKIT_EXPECT: JSON.stringify({ uniqueId }) } })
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
      const fh = await open(fsPath(snap.device), 'r')
      // Shadow copy devices are volume devices: sector-aligned reads, size given by the partition.
      return new HandleDevice(snap.device, fh, size, sectorSize)
    }
  }
}
