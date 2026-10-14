/**
 * Game-readiness rows for the Doctor: Windows "Background apps", the graphics driver's version and
 * age, the display refresh rate against what the display offers, and the Settings > Graphics
 * preference of each of the person's games. Rows only: nothing is changed and nothing is
 * downloaded.
 *
 * The rows are pure functions of facts read by an injected reader (the real one reads the registry
 * and Windows' video controller record through one fixed PowerShell script). A reader that fails
 * becomes a row that says what failed.
 */
import { z } from 'zod'
import type { CheckStatus, DoctorCheck } from '../../shared/doctor'
import type { DisplayModeInfo } from '../../shared/extras'
import { runPowerShell } from '../exec'

export interface GpuDriverFact {
  name: string
  vendor: string
  /** Windows' driver version string, e.g. "32.0.15.6094". */
  version: string
  /** ISO date of the driver, or null when Windows does not say. */
  date: string | null
}

export interface GameReadyFacts {
  /** HKCU ... BackgroundAccessApplications GlobalUserDisabled: 1 = background apps off, 0 or null = on (the default). */
  backgroundAppsDisabled: number | null
  gpus: GpuDriverFact[]
  display: { current: DisplayModeInfo; supportedHz: number[] } | null
  /** Why `display` is null. */
  displayError: string | null
  /** Settings > Graphics entries: the program's full path and the raw preference (0 = Windows decides, 1 = power saving, 2 = high performance). */
  gpuPreferences: { path: string; preference: number }[]
}

export interface GameReadySnapshot {
  facts: { ok: true; value: GameReadyFacts } | { ok: false; error: string }
  /** File names of the games on the Games page. */
  gameExes: string[]
  now: Date
}

const GROUP = 'game-ready' as const
export const DRIVER_OLD_MONTHS = 12

function row(id: string, title: string, status: CheckStatus, detail: string, todo: string | null = null): DoctorCheck {
  return { id, group: GROUP, title, status, detail, todo: status === 'pass' ? null : todo }
}

/** Months between two dates, counting whole months. */
export function monthsBetween(from: Date, to: Date): number {
  let m = (to.getFullYear() - from.getFullYear()) * 12 + (to.getMonth() - from.getMonth())
  if (to.getDate() < from.getDate()) m -= 1
  return m
}

/** NVIDIA's own number from Windows' version: 32.0.15.6094 -> 560.94. Null for any other vendor's string. */
export function nvidiaVersion(windowsVersion: string): string | null {
  const m = /^\d+\.\d+\.(\d+)\.(\d+)$/.exec(windowsVersion)
  if (!m) return null
  const digits = `${m[1]}${m[2]}`
  if (digits.length < 5) return null
  const last5 = digits.slice(-5)
  return `${Number(last5.slice(0, 3))}.${last5.slice(3)}`
}

const DISCRETE = /nvidia|geforce|radeon rx|radeon pro|\barc\b/i

function baseName(p: string): string {
  return p.slice(Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/')) + 1)
}

const PREF_TEXT: Record<number, string> = { 0: 'Windows decides', 1: 'power saving', 2: 'high performance' }

export function gameReadyChecks(s: GameReadySnapshot): DoctorCheck[] {
  if (!s.facts.ok) {
    return [row('game-ready', 'Game readiness', 'warn', `Could not be read: ${s.facts.error}`, 'Open Doctor again; if it keeps failing, create the diagnostics report from this page.')]
  }
  const f = s.facts.value
  const out: DoctorCheck[] = []

  // Background apps
  if (f.backgroundAppsDisabled === 1) {
    out.push(row('background-apps', 'Windows background apps', 'pass', 'Apps are not allowed to run in the background for your user.'))
  } else {
    out.push(
      row(
        'background-apps',
        'Windows background apps',
        'pass',
        'Apps are allowed to run in the background (the Windows default). That is fine; turn it off in Settings > Apps > Installed apps > the app > Advanced options if you want fewer things running while you play.'
      )
    )
  }

  // Graphics driver
  if (f.gpus.length === 0) {
    out.push(row('gpu-driver', 'Graphics driver', 'warn', 'Windows did not list a graphics adapter.', 'Open Device Manager > Display adapters to see what Windows knows.'))
  } else {
    for (const [gi, g] of f.gpus.entries()) {
      const date = g.date ? new Date(g.date) : null
      const shown = /nvidia/i.test(g.vendor + g.name) ? (nvidiaVersion(g.version) ?? g.version) : g.version
      if (date === null || Number.isNaN(date.getTime())) {
        out.push(row(`gpu-driver-${gi}`, `Graphics driver: ${g.name}`, 'pass', `Version ${shown}. Windows does not give a date for it, so its age is not known.`))
        continue
      }
      const months = monthsBetween(date, s.now)
      const day = date.toISOString().slice(0, 10)
      if (months > DRIVER_OLD_MONTHS) {
        out.push(
          row(
            `gpu-driver-${gi}`,
            `Graphics driver: ${g.name}`,
            'warn',
            `Version ${shown}, dated ${day} (about ${months} months old).`,
            'Consider updating it from the graphics maker\'s own site or app. This app does not download drivers.'
          )
        )
      } else {
        out.push(row(`gpu-driver-${gi}`, `Graphics driver: ${g.name}`, 'pass', `Version ${shown}, dated ${day}.`))
      }
    }
  }

  // Refresh rate against what the display offers
  if (f.display === null) {
    out.push(row('refresh-rate', 'Display refresh rate', 'warn', `The display modes could not be read: ${f.displayError ?? 'no reason given'}`, null))
  } else {
    const cur = f.display.current
    const max = f.display.supportedHz.length > 0 ? Math.max(...f.display.supportedHz) : cur.refreshHz
    if (cur.refreshHz < max) {
      out.push(
        row(
          'refresh-rate',
          'Display refresh rate',
          'warn',
          `Windows runs the main display at ${cur.refreshHz} Hz at ${cur.width}x${cur.height}, but it offers up to ${max} Hz.`,
          'Settings > System > Display > Advanced display > Choose a refresh rate. You can also set a rate per game on the Games page.'
        )
      )
    } else {
      out.push(row('refresh-rate', 'Display refresh rate', 'pass', `The main display runs at ${cur.refreshHz} Hz at ${cur.width}x${cur.height}, the highest it offers at that size.`))
    }
  }

  // Settings > Graphics per game
  if (s.gameExes.length === 0) {
    out.push(row('gpu-preference', 'Graphics preference per game', 'pass', 'No games on the Games page yet.'))
  } else {
    const hybrid = f.gpus.length > 1 && f.gpus.some((g) => DISCRETE.test(g.name)) && f.gpus.some((g) => !DISCRETE.test(g.name))
    const lines: string[] = []
    const weak: string[] = []
    for (const exe of s.gameExes) {
      const hit = f.gpuPreferences.find((p) => baseName(p.path).toLowerCase() === exe.toLowerCase())
      if (!hit) {
        lines.push(`${exe}: not set (Windows decides)`)
      } else {
        lines.push(`${exe}: ${PREF_TEXT[hit.preference] ?? `value ${hit.preference}`}`)
        if (hit.preference === 1) weak.push(exe)
      }
    }
    if (hybrid && weak.length > 0) {
      out.push(
        row(
          'gpu-preference',
          'Graphics preference per game',
          'warn',
          `This PC has two graphics adapters and ${weak.join(', ')} ${weak.length === 1 ? 'is' : 'are'} set to power saving. ${lines.join('; ')}.`,
          'Settings > System > Display > Graphics > the game > Options > High performance.'
        )
      )
    } else {
      out.push(row('gpu-preference', 'Graphics preference per game', 'pass', `${lines.join('; ')}.`))
    }
  }
  return out
}

// ---- the real reader ---------------------------------------------------------------------

// A fixed script; read-only.
const SCRIPT = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
$bg = $null
$k = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\BackgroundAccessApplications'
if (Test-Path -LiteralPath $k) { $v = (Get-ItemProperty -LiteralPath $k).GlobalUserDisabled; if ($null -ne $v) { $bg = [int]$v } }
$gpus = @(Get-CimInstance Win32_VideoController | ForEach-Object {
  [ordered]@{ name = [string]$_.Name; vendor = [string]$_.AdapterCompatibility; version = [string]$_.DriverVersion; date = $(if ($_.DriverDate) { $_.DriverDate.ToUniversalTime().ToString('yyyy-MM-dd') } else { $null }) }
})
$prefs = @()
$pk = 'HKCU:\\Software\\Microsoft\\DirectX\\UserGpuPreferences'
if (Test-Path -LiteralPath $pk) {
  $o = Get-ItemProperty -LiteralPath $pk
  foreach ($p in $o.PSObject.Properties) {
    if (@('PSPath','PSParentPath','PSChildName','PSDrive','PSProvider') -contains $p.Name) { continue }
    $m = [regex]::Match([string]$p.Value, 'GpuPreference=(\\d+)')
    if ($m.Success) { $prefs += [ordered]@{ path = $p.Name; preference = [int]$m.Groups[1].Value } }
  }
}
ConvertTo-Json -InputObject ([ordered]@{ bg = $bg; gpus = $gpus; prefs = @($prefs) }) -Depth 4 -Compress
`

const rawSchema = z.object({
  bg: z.number().int().nullable(),
  gpus: z.preprocess(
    (v) => (v === null ? [] : Array.isArray(v) ? v : [v]),
    z.array(z.object({ name: z.string(), vendor: z.string(), version: z.string(), date: z.string().nullable() }))
  ),
  prefs: z.preprocess(
    (v) => (v === null ? [] : Array.isArray(v) ? v : [v]),
    z.array(z.object({ path: z.string(), preference: z.number().int() }))
  )
})

export async function readGameReadyFacts(display: () => { current: DisplayModeInfo; supportedHz: number[] }): Promise<GameReadyFacts> {
  const raw = rawSchema.parse(JSON.parse((await runPowerShell(SCRIPT, 30000)).trim()))
  let d: GameReadyFacts['display'] = null
  let displayError: string | null = null
  try {
    d = display()
  } catch (err) {
    // The row says why; the rest of the facts are still useful.
    displayError = (err as Error).message
  }
  return {
    backgroundAppsDisabled: raw.bg,
    gpus: raw.gpus.map((g) => ({ name: g.name, vendor: g.vendor, version: g.version, date: g.date })),
    display: d,
    displayError,
    gpuPreferences: raw.prefs
  }
}
