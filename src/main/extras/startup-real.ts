/**
 * The real and the in-memory implementations of StartupRegistry.
 *
 * Real: reads the Run keys and the StartupApproved keys with one fixed PowerShell script (nothing
 * from outside goes into it), lists the Startup folders with fs, and writes ONLY the current
 * user's StartupApproved values through reg.exe with an argument list (never a shell).
 * Fake: a small in-memory set used in safe mode and by the tests; it never touches the PC.
 */
import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { runFile, runPowerShell } from '../exec'
import { hasControlChar, type StartupSource } from '../../shared/extras'
import type { ApprovedArea, FolderFile, RegistryRunValue, StartupRegistry, StartupScan } from './startup'
import { fromHex } from './startup'
import { t } from '../i18n'

const RUN = 'Software\\Microsoft\\Windows\\CurrentVersion\\Run'
const RUN32 = 'SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Run'
const APPROVED = 'Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved'

// A fixed script. Missing keys are normal (a fresh account has no StartupApproved key yet).
const SCAN_SCRIPT = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
$skip = @('PSPath','PSParentPath','PSChildName','PSDrive','PSProvider')
function Read-Values([string]$p) {
  if (-not (Test-Path -LiteralPath $p)) { return }
  $o = Get-ItemProperty -LiteralPath $p
  foreach ($pr in $o.PSObject.Properties) {
    if ($skip -contains $pr.Name) { continue }
    $v = $pr.Value
    if ($v -is [byte[]]) { @{ n = $pr.Name; h = (($v | ForEach-Object { $_.ToString('x2') }) -join '') } }
    else { @{ n = $pr.Name; s = [string]$v } }
  }
}
$r = [ordered]@{
  hkcuRun = @(Read-Values 'HKCU:\\${RUN}')
  hklmRun = @(Read-Values 'HKLM:\\${RUN}')
  hklmRun32 = @(Read-Values 'HKLM:\\${RUN32}')
  aHkcuRun = @(Read-Values 'HKCU:\\${APPROVED}\\Run')
  aHkcuFolder = @(Read-Values 'HKCU:\\${APPROVED}\\StartupFolder')
  aHklmRun = @(Read-Values 'HKLM:\\${APPROVED}\\Run')
  aHklmRun32 = @(Read-Values 'HKLM:\\${APPROVED}\\Run32')
  aHklmFolder = @(Read-Values 'HKLM:\\${APPROVED}\\StartupFolder')
}
ConvertTo-Json -InputObject $r -Depth 4 -Compress
`

const valueSchema = z.object({ n: z.string(), s: z.string().optional(), h: z.string().optional() })
const listSchema = z.preprocess((v) => (v === null || v === undefined ? [] : Array.isArray(v) ? v : [v]), z.array(valueSchema))
const scanSchema = z.object({
  hkcuRun: listSchema,
  hklmRun: listSchema,
  hklmRun32: listSchema,
  aHkcuRun: listSchema,
  aHkcuFolder: listSchema,
  aHklmRun: listSchema,
  aHklmRun32: listSchema,
  aHklmFolder: listSchema
})

type Values = z.infer<typeof valueSchema>[]

function runValues(v: Values): RegistryRunValue[] {
  return v.filter((x) => x.s !== undefined && x.s.trim() !== '').map((x) => ({ name: x.n, command: x.s as string }))
}

function approvedMap(v: Values): Record<string, Uint8Array> {
  const out: Record<string, Uint8Array> = {}
  for (const x of v) {
    if (x.h !== undefined && x.h.length > 0) out[x.n] = fromHex(x.h)
  }
  return out
}

export interface RealStartupOptions {
  /** Electron's shell.readShortcutLink target reader; null when the file is not a readable shortcut. */
  readShortcut: (lnk: string) => string | null
  env: NodeJS.ProcessEnv
}

function listFolder(dir: string | undefined, readShortcut: RealStartupOptions['readShortcut'], problems: string[], label: string): FolderFile[] {
  if (!dir) {
    problems.push(t('assist.startup.folderUnknown', { label }))
    return []
  }
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    problems.push(`${label}: ${(err as Error).message}`)
    return []
  }
  const out: FolderFile[] = []
  for (const name of names) {
    if (name.toLowerCase() === 'desktop.ini') continue
    const full = path.join(dir, name)
    let target: string | null = null
    if (name.toLowerCase().endsWith('.lnk')) target = readShortcut(full)
    else if (/\.(exe|bat|cmd|com)$/i.test(name)) target = full
    out.push({ name, target })
  }
  return out
}

/** A value name that can be handed to reg.exe: no control characters, not empty, not absurdly long. */
export function assertWritableName(name: string): void {
  if (name === '' || name.length > 260 || hasControlChar(name)) throw new Error(t('assist.startup.badName'))
}

export function createRealStartupRegistry(o: RealStartupOptions): StartupRegistry {
  return {
    async scan(): Promise<StartupScan> {
      const text = (await runPowerShell(SCAN_SCRIPT, 30000)).trim()
      const parsed = scanSchema.parse(JSON.parse(text))
      const problems: string[] = []
      const user = o.env['APPDATA'] ? path.join(o.env['APPDATA'], 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup') : undefined
      const common = o.env['ProgramData'] ? path.join(o.env['ProgramData'], 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'StartUp') : undefined
      return {
        run: { 'hkcu-run': runValues(parsed.hkcuRun), 'hklm-run': runValues(parsed.hklmRun), 'hklm-run32': runValues(parsed.hklmRun32) },
        folders: {
          'user-folder': listFolder(user, o.readShortcut, problems, t('assist.startup.source.user-folder')),
          'common-folder': listFolder(common, o.readShortcut, problems, t('assist.startup.source.common-folder'))

        },
        approved: {
          'hkcu-run': approvedMap(parsed.aHkcuRun),
          'hklm-run': approvedMap(parsed.aHklmRun),
          'hklm-run32': approvedMap(parsed.aHklmRun32),
          'user-folder': approvedMap(parsed.aHkcuFolder),
          'common-folder': approvedMap(parsed.aHklmFolder)
        },
        problems
      }
    },

    async publishers(paths: readonly string[]): Promise<Record<string, string | null>> {
      const out: Record<string, string | null> = {}
      for (let i = 0; i < paths.length; i += 40) {
        const chunk = paths.slice(i, i + 40)
        // JSON inside a single-quoted PowerShell string: the only character to double is the quote itself.
        const literal = JSON.stringify(chunk).replace(/'/g, "''")
        const script = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$paths = '${literal}' | ConvertFrom-Json
$r = [ordered]@{}
foreach ($p in @($paths)) {
  $c = $null
  try { if (Test-Path -LiteralPath $p -PathType Leaf) { $c = (Get-Item -LiteralPath $p).VersionInfo.CompanyName } } catch { $c = $null }
  $r[$p] = if ($c) { [string]$c } else { $null }
}
ConvertTo-Json -InputObject $r -Compress
`
        const raw: unknown = JSON.parse((await runPowerShell(script, 30000)).trim() || '{}')
        const map = z.record(z.string(), z.string().nullable()).parse(raw)
        for (const p of chunk) out[p] = map[p] ?? null
      }
      return out
    },

    async writeApproved(area: ApprovedArea, name: string, bytes: Uint8Array): Promise<void> {
      assertWritableName(name)
      if (bytes.length !== 12) throw new Error('a StartupApproved value is exactly 12 bytes')
      const key = `HKCU\\${APPROVED}\\${area === 'hkcu-run' ? 'Run' : 'StartupFolder'}`
      const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
      await runFile('reg.exe', ['add', key, '/v', name, '/t', 'REG_BINARY', '/d', hex, '/f'], 10000)
    }
  }
}

/** In-memory registry for safe mode and tests. `writes` records every write in order. */
export class MemoryStartupRegistry implements StartupRegistry {
  readonly writes: { area: ApprovedArea; name: string; hex: string }[] = []
  scanError: Error | null = null
  failWrites: Error | null = null

  constructor(
    private readonly state: {
      run: StartupScan['run']
      folders: StartupScan['folders']
      approved: StartupScan['approved']
      publishers: Record<string, string | null>
    }
  ) {}

  scan(): Promise<StartupScan> {
    if (this.scanError) return Promise.reject(this.scanError)
    return Promise.resolve({ run: this.state.run, folders: this.state.folders, approved: structuredClone(this.state.approved), problems: [] })
  }

  publishers(paths: readonly string[]): Promise<Record<string, string | null>> {
    const out: Record<string, string | null> = {}
    for (const p of paths) out[p] = this.state.publishers[p] ?? null
    return Promise.resolve(out)
  }

  writeApproved(area: ApprovedArea, name: string, bytes: Uint8Array): Promise<void> {
    if (this.failWrites) return Promise.reject(this.failWrites)
    assertWritableName(name)
    const source: StartupSource = area
    this.state.approved[source][name] = Uint8Array.from(bytes)
    this.writes.push({ area, name, hex: Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('') })
    return Promise.resolve()
  }
}

/** A made-up set of entries so the page can be shown without reading this PC (safe mode). */
export function sampleStartupRegistry(): MemoryStartupRegistry {
  const disabled = Uint8Array.from([3, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8])
  return new MemoryStartupRegistry({
    run: {
      'hkcu-run': [
        { name: 'Steam', command: '"C:\\Program Files (x86)\\Steam\\steam.exe" -silent' },
        { name: 'Discord', command: 'C:\\Users\\Player\\AppData\\Local\\Discord\\Update.exe --processStart Discord.exe' },
        { name: 'Spotify', command: '"C:\\Users\\Player\\AppData\\Roaming\\Spotify\\Spotify.exe" --autostart --minimized' },
        { name: 'MyHelperTool', command: '"C:\\Tools\\helper\\helper.exe"' },
        { name: 'Game Control Center', command: '"C:\\Program Files\\Game Control Center\\Game Control Center.exe" --minimised' }
      ],
      'hklm-run': [
        { name: 'RtkAudUService', command: '"C:\\Windows\\System32\\DriverStore\\FileRepository\\realtek\\RtkAudUService64.exe" -background' },
        { name: 'SecurityHealth', command: '%windir%\\system32\\SecurityHealthSystray.exe' }
      ],
      'hklm-run32': []
    },
    folders: { 'user-folder': [{ name: 'OBS Studio.lnk', target: 'C:\\Program Files\\obs-studio\\bin\\64bit\\obs64.exe' }], 'common-folder': [] },
    approved: {
      'hkcu-run': { Spotify: disabled },
      'hklm-run': {},
      'hklm-run32': {},
      'user-folder': {},
      'common-folder': {}
    },
    publishers: {
      'C:\\Program Files (x86)\\Steam\\steam.exe': 'Valve Corporation',
      'C:\\Users\\Player\\AppData\\Local\\Discord\\Update.exe': 'Discord Inc.',
      'C:\\Users\\Player\\AppData\\Roaming\\Spotify\\Spotify.exe': 'Spotify AB',
      'C:\\Program Files\\Game Control Center\\Game Control Center.exe': 'Fadi Raad',
      'C:\\Program Files\\obs-studio\\bin\\64bit\\obs64.exe': 'OBS Project'
    }
  })
}
