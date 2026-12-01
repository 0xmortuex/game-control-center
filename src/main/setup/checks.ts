/**
 * Setup checks: the read-only PowerShell script, the parser for its output, and the rows. Every
 * function here is pure (facts in, rows out) so it can be tested with fake output; the real reads
 * are in readers.ts.
 *
 * A fact that could not be read arrives as { ok: false, error } and becomes an "unknown" row that
 * shows the real error. It is never shown as "ok".
 */
import { z } from 'zod'
import type { SetupCheck, SetupVerdict } from '../../shared/setup-checks'
import type { DiskFact } from '../health/parse'
import type { RegRead } from '../boost2/logic'
import { fmt, t } from '../i18n'

export type Fact<T> = { ok: true; value: T } | { ok: false; error: string }

export class SetupParseError extends Error {
  override name = 'SetupParseError'
}

// ---- the script (read-only: Get-* only, no writes, no admin) ----------------------------

export const SETUP_MARKER = 'GCCSETUP1 '

/** Memory modules, Windows Security's Device Guard state and the drive letter -> disk number map. Each part fails on its own. */
export const SETUP_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$ram = @{ rows = $null; err = $null }',
  'try { $ram.rows = @(Get-CimInstance -ClassName Win32_PhysicalMemory -ErrorAction Stop | ForEach-Object { [pscustomobject]@{ slot = "$($_.DeviceLocator)"; speed = $_.Speed; configured = $_.ConfiguredClockSpeed } }) } catch { $ram.err = "$($_.Exception.Message)" }',
  '$guard = @{ running = $null; err = $null }',
  "try { $g = @(Get-CimInstance -Namespace 'root/Microsoft/Windows/DeviceGuard' -ClassName Win32_DeviceGuard -ErrorAction Stop); if ($g.Count -gt 0) { $guard.running = @($g[0].SecurityServicesRunning | ForEach-Object { [int]$_ }) } else { $guard.err = 'Win32_DeviceGuard returned nothing' } } catch { $guard.err = \"$($_.Exception.Message)\" }",
  '$parts = @{ rows = $null; err = $null }',
  "try { $parts.rows = @(Get-Partition -ErrorAction Stop | Where-Object { \"$($_.DriveLetter)\" -match '^[A-Za-z]$' } | ForEach-Object { [pscustomobject]@{ letter = \"$($_.DriveLetter)\"; disk = $_.DiskNumber } }) } catch { $parts.err = \"$($_.Exception.Message)\" }",
  `'${SETUP_MARKER}' + (ConvertTo-Json -Compress -Depth 4 -InputObject @{ ram = $ram; guard = $guard; parts = $parts })`
].join('\n')

// ---- facts ----------------------------------------------------------------------------------

export interface RamModule {
  slot: string
  /** Win32_PhysicalMemory.Speed (MT/s). Often the standard JEDEC speed, not the XMP/EXPO speed. null = not reported. */
  speed: number | null
  /** Win32_PhysicalMemory.ConfiguredClockSpeed (MT/s): what it runs at now. null = not reported. */
  configured: number | null
}

export interface SetupFacts {
  ram: Fact<RamModule[]>
  /** Win32_DeviceGuard.SecurityServicesRunning (2 = memory integrity / HVCI). */
  guardRunning: Fact<number[]>
  /** Drive letter (upper case) -> disk number. */
  partitions: Fact<{ letter: string; disk: number }[]>
}

const numOrNull = z.preprocess((v) => (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : v), z.number().finite().nullable().catch(null))
const errText = z.preprocess((v) => (v === null || v === undefined ? null : String(v)), z.string().nullable())
/** ConvertTo-Json gives an object for a one-element list in some PowerShell versions, and null for none. */
const list = <T extends z.ZodType>(item: T) => z.preprocess((v) => (v === null || v === undefined ? null : Array.isArray(v) ? v : [v]), z.array(item).nullable())

const shape = z.object({
  ram: z.object({ rows: list(z.object({ slot: z.preprocess((v) => (v === null || v === undefined ? '' : String(v)), z.string()), speed: numOrNull, configured: numOrNull })), err: errText }),
  guard: z.object({ running: list(z.number().int()), err: errText }),
  parts: z.object({ rows: list(z.object({ letter: z.string().regex(/^[A-Za-z]$/), disk: z.number().int().min(0) })), err: errText })
})

function fact<T>(value: T | null, err: string | null, what: string): Fact<T> {
  if (err !== null) return { ok: false, error: err }
  if (value === null) return { ok: false, error: t('boost.setup.noAnswer', { what }) }
  return { ok: true, value }
}

/** The JSON after the last marker line; noise before it (a BOM, warnings) is ignored. Raises when there is none or it is garbled. */
export function parseSetupFacts(text: string): SetupFacts {
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const lines = body.split(/\r?\n/)
  let raw: unknown = undefined
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = (lines[i] ?? '').trim()
    const at = line.indexOf(SETUP_MARKER.trim())
    if (at < 0) continue
    try {
      raw = JSON.parse(line.slice(at + SETUP_MARKER.trim().length).trim())
    } catch (err) {
      throw new SetupParseError(t('boost.setup.garbled', { error: (err as Error).message }))
    }
    break
  }
  if (raw === undefined) throw new SetupParseError(t('boost.setup.noScriptAnswer'))
  const p = shape.safeParse(raw)
  if (!p.success) throw new SetupParseError(t('boost.setup.badShape', { error: p.error.issues[0]?.message ?? '' }))
  const d = p.data
  return {
    ram: fact(d.ram.rows, d.ram.err, 'Win32_PhysicalMemory'),
    guardRunning: fact(d.guard.running, d.guard.err, 'Win32_DeviceGuard'),
    partitions: fact(
      d.parts.rows === null ? null : d.parts.rows.map((r) => ({ letter: r.letter.toUpperCase(), disk: r.disk })),
      d.parts.err,
      'Get-Partition'
    )
  }
}

// ---- the rows ---------------------------------------------------------------------------------

const GROUP = 'system' as const

function row(id: string, title: string, verdict: SetupVerdict, detail: string, todo: string | null = null, settingsUri: string | null = null): SetupCheck {
  return {
    id,
    group: GROUP,
    title,
    // The Doctor's shape: an unread fact is a warning there too, never a pass.
    status: verdict === 'ok' ? 'pass' : 'warn',
    detail,
    todo: verdict === 'problem' ? todo : null,
    verdict,
    settingsUri: verdict === 'problem' ? settingsUri : null
  }
}

// 1. Refresh rate --------------------------------------------------------------------------------

export interface DisplayMode {
  width: number
  height: number
  bitsPerPixel: number
  refreshHz: number
}

export interface DisplayFact {
  /** Windows' device name, e.g. "\\.\DISPLAY1". */
  device: string
  primary: boolean
  current: DisplayMode
  /** Every mode the display driver lists for this display. */
  modes: DisplayMode[]
}

/** A rate this many Hz above the current one is not a mistake (59 vs 60, 119 vs 120 are the same panel timing). */
export const HZ_TOLERANCE = 1

/** The highest rate offered at the current resolution and colour depth (Win32 rates 0 and 1 mean "default", not Hz). */
export function maxHzAtCurrent(d: DisplayFact): number | null {
  const c = d.current
  const rates = d.modes.filter((m) => m.width === c.width && m.height === c.height && m.bitsPerPixel === c.bitsPerPixel && m.refreshHz >= 24).map((m) => m.refreshHz)
  return rates.length > 0 ? Math.max(...rates) : null
}

function displayName(d: DisplayFact): string {
  const short = d.device.replace(/^\\\\\.\\/, '')
  return d.primary ? t('boost.setup.hz.namePrimary', { name: short }) : short
}

export function refreshRateChecks(displays: Fact<DisplayFact[]>): SetupCheck[] {
  if (!displays.ok) return [row('refresh-rate', t('boost.setup.hz.title'), 'unknown', t('boost.setup.unreadable', { error: displays.error }))]
  if (displays.value.length === 0) return [row('refresh-rate', t('boost.setup.hz.title'), 'unknown', t('boost.setup.hz.none'))]
  return displays.value.map((d, i) => {
    const id = `refresh-rate-${i}`
    const title = t('boost.setup.hz.titleFor', { name: displayName(d) })
    const size = `${d.current.width}x${d.current.height}`
    const max = maxHzAtCurrent(d)
    if (d.current.refreshHz < 24 || max === null) {
      return row(id, title, 'unknown', t('boost.setup.hz.noRates', { size, hz: d.current.refreshHz }))
    }
    if (max > d.current.refreshHz + HZ_TOLERANCE) {
      return row(id, title, 'problem', t('boost.setup.hz.low', { hz: d.current.refreshHz, size, max }), t('boost.setup.hz.lowTodo', { max }), 'ms-settings:display-advanced')
    }
    return row(id, title, 'ok', t('boost.setup.hz.max', { hz: d.current.refreshHz, size }))
  })
}

// 2. RAM speed -----------------------------------------------------------------------------------

/** Configured below this share of the reported speed counts (2666 vs 2667 is rounding, not a mistake). */
export const RAM_SLACK = 0.97

export function ramSpeedCheck(ram: Fact<RamModule[]>): SetupCheck {
  const title = t('boost.setup.ram.title')
  if (!ram.ok) return row('ram-speed', title, 'unknown', t('boost.setup.unreadable', { error: ram.error }))
  if (ram.value.length === 0) return row('ram-speed', title, 'unknown', t('boost.setup.ram.noModules'))
  const usable = ram.value.filter((m) => m.speed !== null && m.speed > 0 && m.configured !== null && m.configured > 0)
  if (usable.length === 0) return row('ram-speed', title, 'unknown', t('boost.setup.ram.noSpeeds', { count: ram.value.length }))
  const configured = Math.min(...usable.map((m) => m.configured as number))
  const rated = Math.max(...usable.map((m) => m.speed as number))
  const slow = usable.some((m) => (m.configured as number) < (m.speed as number) * RAM_SLACK)
  if (slow) return row('ram-speed', title, 'problem', t('boost.setup.ram.low', { configured: fmt().number(configured), rated: fmt().number(rated) }), t('boost.setup.ram.lowTodo'))
  return row('ram-speed', title, 'ok', t('boost.setup.ram.match', { configured: fmt().number(configured) }))
}

// 3. Memory integrity (HVCI) ----------------------------------------------------------------------

/** Win32_DeviceGuard SecurityServicesRunning: 2 = hypervisor-enforced code integrity (memory integrity). */
export const HVCI_SERVICE = 2

export function memoryIntegrityCheck(guardRunning: Fact<number[]>, registry: Fact<RegRead>): SetupCheck {
  const id = 'memory-integrity'
  const title = t('boost.setup.hvci.title')
  const uri = 'ms-settings:windowsdefender'
  const regOn = registry.ok && registry.value.present && registry.value.data === 1
  if (guardRunning.ok) {
    if (guardRunning.value.includes(HVCI_SERVICE)) return row(id, title, 'problem', t('boost.setup.hvci.on'), t('boost.setup.hvci.todo'), uri)
    if (regOn) return row(id, title, 'problem', t('boost.setup.hvci.pending'), t('boost.setup.hvci.todo'), uri)
    return row(id, title, 'ok', t('boost.setup.hvci.off'))
  }
  // Windows Security's live state could not be read: the registry setting alone decides, and the row says so.
  if (!registry.ok) return row(id, title, 'unknown', t('boost.setup.hvci.unreadableBoth', { guard: guardRunning.error, registry: registry.error }))
  if (regOn) return row(id, title, 'problem', t('boost.setup.hvci.onRegistry', { error: guardRunning.error }), t('boost.setup.hvci.todo'), uri)
  return row(id, title, 'ok', t('boost.setup.hvci.offRegistry', { error: guardRunning.error }))
}

// 4. Games on a hard disk -------------------------------------------------------------------------

export interface GameLocation {
  id: string
  name: string
  /** The game's install folders as the app knows them (Library detection or a confirmed folder); empty = not known. */
  folders: string[]
}

export type MediaKind = 'hdd' | 'ssd' | 'unknown'

/** Get-PhysicalDisk MediaType, as the name or the number. Unspecified (0) and anything else is unknown, never HDD. */
export function mediaKind(media: string): MediaKind {
  const m = media.trim().toLowerCase()
  if (m === 'hdd' || m === '3') return 'hdd'
  if (m === 'ssd' || m === '4' || m === 'scm' || m === '5') return 'ssd'
  return 'unknown'
}

type FolderDisk = { folder: string; kind: MediaKind; why: string | null; disk: string | null }

function folderDisk(folder: string, partitions: { letter: string; disk: number }[], disks: DiskFact[]): FolderDisk {
  const m = /^([A-Za-z]):[\\/]/.exec(folder)
  if (!m) return { folder, kind: 'unknown', why: t('boost.setup.disk.noLetter', { folder }), disk: null }
  const letter = (m[1] as string).toUpperCase()
  const part = partitions.find((p) => p.letter === letter)
  if (!part) return { folder, kind: 'unknown', why: t('boost.setup.disk.noPartition', { letter }), disk: null }
  const disk = disks.find((d) => d.id === String(part.disk))
  if (!disk) return { folder, kind: 'unknown', why: t('boost.setup.disk.noPhysical', { letter, n: part.disk }), disk: null }
  const kind = mediaKind(disk.media)
  return { folder, kind, why: kind === 'unknown' ? t('boost.setup.disk.mediaUnknown', { name: disk.name, media: disk.media === '' ? '?' : disk.media }) : null, disk: disk.name }
}

export function gameDiskChecks(games: Fact<GameLocation[]>, partitions: Fact<{ letter: string; disk: number }[]>, disks: Fact<DiskFact[]>): SetupCheck[] {
  const title0 = t('boost.setup.disk.title')
  if (!games.ok) return [row('game-disk', title0, 'unknown', t('boost.setup.unreadable', { error: games.error }))]
  if (games.value.length === 0) return [row('game-disk', title0, 'ok', t('boost.setup.disk.noGames'))]
  return games.value.map((g) => {
    const id = `game-disk-${g.id}`
    const title = t('boost.setup.disk.titleFor', { game: g.name })
    if (g.folders.length === 0) return row(id, title, 'unknown', t('boost.setup.disk.noFolder'))
    if (!partitions.ok) return row(id, title, 'unknown', t('boost.setup.unreadable', { error: partitions.error }))
    if (!disks.ok) return row(id, title, 'unknown', t('boost.setup.unreadable', { error: disks.error }))
    const found = g.folders.map((f) => folderDisk(f, partitions.value, disks.value))
    const hdd = found.find((f) => f.kind === 'hdd')
    if (hdd) return row(id, title, 'problem', t('boost.setup.disk.onHdd', { folder: hdd.folder, disk: hdd.disk ?? '?' }), t('boost.setup.disk.onHddTodo'))
    const unknown = found.find((f) => f.kind === 'unknown')
    if (unknown) return row(id, title, 'unknown', unknown.why ?? t('boost.setup.disk.noFolder'))
    const first = found[0] as FolderDisk
    return row(id, title, 'ok', t('boost.setup.disk.onSsd', { folder: first.folder, disk: first.disk ?? '?' }))
  })
}

// ---- all of them --------------------------------------------------------------------------------

export interface SetupSnapshot {
  displays: Fact<DisplayFact[]>
  /** The script's facts, or why the script failed as a whole. */
  facts: Fact<SetupFacts>
  hvciRegistry: Fact<RegRead>
  disks: Fact<DiskFact[]>
  games: Fact<GameLocation[]>
}

export function setupChecks(s: SetupSnapshot): SetupCheck[] {
  const fromScript = <T>(pick: (f: SetupFacts) => Fact<T>): Fact<T> => (s.facts.ok ? pick(s.facts.value) : { ok: false, error: s.facts.error })
  return [
    ...refreshRateChecks(s.displays),
    ramSpeedCheck(fromScript((f) => f.ram)),
    memoryIntegrityCheck(fromScript((f) => f.guardRunning), s.hvciRegistry),
    ...gameDiskChecks(s.games, fromScript((f) => f.partitions), s.disks)
  ]
}
