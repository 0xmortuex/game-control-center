/**
 * Hardware health: the read-only PowerShell scripts and the parsers for their output.
 *
 * Every script prints ONE line "GCCHEALTH1 <json>" and nothing localized goes into the JSON: the
 * event queries use provider names and event ids (never message text) and the disk status is the
 * enum name or number, so a Windows in another language gives the same answer. A parser is a pure
 * function of the text: anything it cannot read raises HealthParseError with a plain sentence, and
 * nothing is guessed.
 */
import { z } from 'zod'
import { HEALTH_EVENT_WINDOW_DAYS } from '../../shared/health'

export class HealthParseError extends Error {
  override name = 'HealthParseError'
}

export const HEALTH_MARKER = 'GCCHEALTH1 '

// ---- the scripts (read-only: Get-* only, no writes, no admin) ------------------------

/** Physical disks and their reliability counters. The counters are often empty without administrator rights. */
export const STORAGE_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$out = @()',
  'foreach ($d in Get-PhysicalDisk) {',
  '  $r = $null',
  '  try { $r = $d | Get-StorageReliabilityCounter -ErrorAction Stop } catch { }',
  '  $out += [pscustomobject]@{ id = "$($d.DeviceId)"; name = "$($d.FriendlyName)"; media = "$($d.MediaType)"; health = "$($d.HealthStatus)"; op = "$($d.OperationalStatus)"; wear = $r.Wear; temp = $r.Temperature; re = $r.ReadErrorsTotal; we = $r.WriteErrorsTotal; poh = $r.PowerOnHours }',
  '}',
  `'${HEALTH_MARKER}' + (ConvertTo-Json -Compress -InputObject @($out))`
].join('\n')

/** Event counts over the last 30 days of the System log: provider names and ids only. */
export const EVENTS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  `$since = (Get-Date).AddDays(-${HEALTH_EVENT_WINDOW_DAYS})`,
  'function Cnt($f) {',
  '  try { return @{ n = @(Get-WinEvent -FilterHashtable $f -MaxEvents 500 -ErrorAction Stop).Count; err = $null } }',
  '  catch {',
  `    if ("$($_.FullyQualifiedErrorId)" -like 'NoMatchingEventsFound*') { return @{ n = 0; err = $null } }`,
  '    return @{ n = $null; err = "$($_.FullyQualifiedErrorId)" }',
  '  }',
  '}',
  "$w = Cnt @{ LogName = 'System'; ProviderName = 'Microsoft-Windows-WHEA-Logger'; StartTime = $since }",
  "$k = Cnt @{ LogName = 'System'; ProviderName = 'Microsoft-Windows-Kernel-Power'; Id = 41; StartTime = $since }",
  "$s = Cnt @{ LogName = 'System'; ProviderName = 'disk', 'Ntfs', 'stornvme', 'storahci'; Level = 1, 2; StartTime = $since }",
  "$g = Cnt @{ LogName = 'System'; ProviderName = 'Display'; Id = 4101; StartTime = $since }",
  `'${HEALTH_MARKER}' + (ConvertTo-Json -Compress -InputObject @{ whea = $w; shutdowns = $k; storage = $s; gpuResets = $g })`
].join('\n')

/** Battery design and full-charge capacity, and the ACPI thermal zone (the latter needs administrator rights). */
export const POWER_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$bat = @{ present = $false; designMWh = $null; fullMWh = $null; err = $null }',
  'try {',
  '  $d = @(Get-CimInstance -Namespace root/wmi -ClassName BatteryStaticData -ErrorAction Stop)',
  '  $f = @(Get-CimInstance -Namespace root/wmi -ClassName BatteryFullChargedCapacity -ErrorAction Stop)',
  '  if ($d.Count -gt 0 -and $f.Count -gt 0) { $bat.present = $true; $bat.designMWh = [double]$d[0].DesignedCapacity; $bat.fullMWh = [double]$f[0].FullChargedCapacity }',
  '} catch { $bat.err = "$($_.FullyQualifiedErrorId)" }',
  '$zone = @{ tempC = $null; err = $null }',
  'try {',
  '  $z = @(Get-CimInstance -Namespace root/wmi -ClassName MSAcpi_ThermalZoneTemperature -ErrorAction Stop)',
  '  if ($z.Count -gt 0) { $zone.tempC = [math]::Round((($z | ForEach-Object { [double]$_.CurrentTemperature } | Measure-Object -Maximum).Maximum / 10) - 273.15, 1) }',
  '} catch { $zone.err = "$($_.FullyQualifiedErrorId)" }',
  `'${HEALTH_MARKER}' + (ConvertTo-Json -Compress -InputObject @{ battery = $bat; zone = $zone })`
].join('\n')

// ---- facts ---------------------------------------------------------------------------

export type DiskStatus = 'healthy' | 'warning' | 'unhealthy' | 'unknown'

export interface DiskFact {
  id: string
  name: string
  /** "SSD", "HDD", "Unspecified" ... exactly what Windows said. */
  media: string
  status: DiskStatus
  /** What Windows said when it is not one of the three known names. */
  statusRaw: string
  /** Percent of the rated life used (0 = new), or null when Windows did not say. */
  wearPct: number | null
  tempC: number | null
  readErrors: number | null
  writeErrors: number | null
  powerOnHours: number | null
  /** True when at least one of wear, temperature, errors and hours came back. */
  countersAvailable: boolean
}

/** One event count. `n` null = the query failed (`error` says why). */
export interface EventCount {
  n: number | null
  error: string | null
}

export interface EventFacts {
  whea: EventCount
  shutdowns: EventCount
  storage: EventCount
  gpuResets: EventCount
}

export interface BatteryFact {
  present: boolean
  designMWh: number | null
  fullMWh: number | null
  /** Windows' error code when the battery classes could not be read (an absent class on a desktop is `absent`). */
  error: string | null
  /** The battery classes do not exist on this PC (a desktop). */
  absent: boolean
}

export interface ZoneFact {
  tempC: number | null
  error: string | null
  /** The error was "access denied": the reading needs administrator rights. */
  needsAdmin: boolean
}

export interface PowerFacts {
  battery: BatteryFact
  zone: ZoneFact
}

// ---- parsing -------------------------------------------------------------------------

/** The JSON after the last marker line. Noise before it (banners, a BOM, warnings) is ignored. */
export function extractJson(text: string, what: string): unknown {
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const lines = body.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = (lines[i] ?? '').trim()
    const at = line.indexOf(HEALTH_MARKER.trim())
    if (at < 0) continue
    const body = line.slice(at + HEALTH_MARKER.length - 1).trim()
    try {
      return JSON.parse(body)
    } catch (err) {
      throw new HealthParseError(`The ${what} answer was cut off or garbled and could not be read (${(err as Error).message}).`)
    }
  }
  throw new HealthParseError(`Windows did not give a ${what} answer this app can read${text.trim() === '' ? ' (it printed nothing)' : ''}.`)
}

const numOrNull = z.preprocess((v) => (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : v), z.number().finite().nullable().catch(null))
const strOr = (d: string) => z.preprocess((v) => (v === null || v === undefined ? d : typeof v === 'string' ? v : String(v)), z.string())

function statusOf(raw: string): DiskStatus {
  switch (raw.trim().toLowerCase()) {
    case 'healthy':
    case '0':
      return 'healthy'
    case 'warning':
    case '1':
      return 'warning'
    case 'unhealthy':
    case '2':
      return 'unhealthy'
    default:
      return 'unknown'
  }
}

const diskRow = z.object({
  id: strOr(''),
  name: strOr(''),
  media: strOr(''),
  health: strOr(''),
  wear: numOrNull,
  temp: numOrNull,
  re: numOrNull,
  we: numOrNull,
  poh: numOrNull
})

export function parseStorage(text: string): DiskFact[] {
  const raw = extractJson(text, 'drive')
  // ConvertTo-Json of a single object in older PowerShell gives an object, not an array.
  const rows = Array.isArray(raw) ? raw : raw !== null && typeof raw === 'object' ? [raw] : null
  if (rows === null) throw new HealthParseError('The drive answer was not a list of drives.')
  return rows.map((r, i) => {
    const p = diskRow.safeParse(r)
    if (!p.success) throw new HealthParseError(`Drive ${i + 1} in the answer could not be read.`)
    const d = p.data
    const wear = d.wear !== null && d.wear >= 0 && d.wear <= 100 ? d.wear : null
    const temp = d.temp !== null && d.temp > 0 && d.temp < 150 ? d.temp : null
    const re = d.re !== null && d.re >= 0 ? d.re : null
    const we = d.we !== null && d.we >= 0 ? d.we : null
    const poh = d.poh !== null && d.poh >= 0 ? d.poh : null
    return {
      id: d.id.trim() === '' ? String(i) : d.id.trim().slice(0, 16),
      name: d.name.trim() === '' ? `Drive ${i + 1}` : d.name.trim().slice(0, 80),
      media: d.media.trim(),
      status: statusOf(d.health),
      statusRaw: d.health.trim(),
      wearPct: wear,
      tempC: temp,
      readErrors: re,
      writeErrors: we,
      powerOnHours: poh,
      countersAvailable: wear !== null || temp !== null || re !== null || we !== null || poh !== null
    }
  })
}

const countCell = z
  .object({ n: numOrNull, err: z.preprocess((v) => (v === null || v === undefined ? null : String(v)), z.string().nullable()) })
  .strict()
  .transform((c): EventCount => ({ n: c.n !== null && c.n >= 0 ? Math.floor(c.n) : null, error: c.err }))

const eventsShape = z.object({ whea: countCell, shutdowns: countCell, storage: countCell, gpuResets: countCell })

export function parseEvents(text: string): EventFacts {
  const raw = extractJson(text, 'Windows log')
  const p = eventsShape.safeParse(raw)
  if (!p.success) throw new HealthParseError('The Windows log answer did not have the four counts this app expects.')
  return p.data
}

/** WBEM_E_ACCESS_DENIED. */
const ACCESS_DENIED = /0x80041003|AccessDenied|UnauthorizedAccess|Access is denied/i
/** WBEM_E_INVALID_CLASS / INVALID_NAMESPACE: the class does not exist on this PC. */
const NO_CLASS = /0x80041010|0x8004100E|InvalidClass|InvalidNamespace/i

const nullableText = z.preprocess((v) => (v === null || v === undefined ? null : String(v)), z.string().nullable())

const powerShape = z.object({
  battery: z.object({ present: z.boolean().catch(false), designMWh: numOrNull, fullMWh: numOrNull, err: nullableText }),
  zone: z.object({ tempC: numOrNull, err: nullableText })
})

export function parsePower(text: string): PowerFacts {
  const raw = extractJson(text, 'battery and temperature')
  const p = powerShape.safeParse(raw)
  if (!p.success) throw new HealthParseError('The battery and temperature answer did not have the parts this app expects.')
  const { battery: b, zone: z0 } = p.data
  const zoneTemp = z0.tempC !== null && z0.tempC > -30 && z0.tempC < 150 ? z0.tempC : null
  return {
    battery: {
      present: b.present,
      designMWh: b.designMWh !== null && b.designMWh > 0 ? b.designMWh : null,
      fullMWh: b.fullMWh !== null && b.fullMWh > 0 ? b.fullMWh : null,
      error: b.err !== null && !NO_CLASS.test(b.err) ? b.err : null,
      absent: !b.present && b.err !== null && NO_CLASS.test(b.err)
    },
    zone: { tempC: zoneTemp, error: z0.err, needsAdmin: z0.err !== null && ACCESS_DENIED.test(z0.err) }
  }
}
