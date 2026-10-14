/**
 * The risky-driver scan's reader: what is installed and running on this PC, read-only.
 *
 * One fixed PowerShell script lists the installed drivers (Windows' own service list), the running
 * program names and two registry values; `bcdedit /enum {current}` is read for test-signing.
 * Nothing is written, loaded, stopped or elevated. A reader step that cannot run becomes an
 * "unknown" with the reason, never a guess: on a PC without admin rights, bcdedit refuses, and
 * the row says exactly that.
 */
// acgate: begin
import { z } from 'zod'
import { parseTestSigning, type DriverFacts, type TriState } from '../../shared/acgate'
import { describeExecFailure, ExecError, runFile, runPowerShell } from '../exec'

// A fixed script; nothing from outside is put into it.
const SCRIPT = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
$drv = @(Get-CimInstance Win32_SystemDriver | ForEach-Object { [ordered]@{ name = [string]$_.Name; path = $(if ($_.PathName) { [string]$_.PathName } else { $null }); state = $(if ($_.State) { [string]$_.State } else { $null }) } })
$procs = @(Get-Process | ForEach-Object { $_.ProcessName + '.exe' } | Sort-Object -Unique)
$sb = $null
$k = 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\SecureBoot\\State'
if (Test-Path -LiteralPath $k) { $v = (Get-ItemProperty -LiteralPath $k).UEFISecureBootEnabled; if ($null -ne $v) { $sb = [int]$v } }
$bl = $null
$c = 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\CI\\Config'
if (Test-Path -LiteralPath $c) { $v = (Get-ItemProperty -LiteralPath $c).VulnerableDriverBlocklistEnable; if ($null -ne $v) { $bl = [int]$v } }
ConvertTo-Json -InputObject ([ordered]@{ drivers = $drv; processes = $procs; secureBoot = $sb; blocklist = $bl }) -Depth 4 -Compress
`

const listOf = <T extends z.ZodTypeAny>(item: T) => z.preprocess((v) => (v === null || v === undefined ? [] : Array.isArray(v) ? v : [v]), z.array(item))

const rawSchema = z.object({
  drivers: listOf(z.object({ name: z.string(), path: z.string().nullable(), state: z.string().nullable() })),
  processes: listOf(z.string()),
  secureBoot: z.number().int().nullable(),
  blocklist: z.number().int().nullable()
})

export function parsePowerShellFacts(text: string): z.infer<typeof rawSchema> {
  return rawSchema.parse(JSON.parse(text.trim()))
}

const tri = (v: number | null): TriState => (v === null ? 'unknown' : v === 1 ? 'on' : 'off')

export type BcdeditRunner = () => Promise<string>

/** The real bcdedit read. Raises ExecError when it refuses (no admin rights is the usual reason). */
export const realBcdedit: BcdeditRunner = async () => (await runFile('bcdedit.exe', ['/enum', '{current}'], 15000)).stdout

export async function readDriverFacts(deps: { script?: () => Promise<string>; bcdedit?: BcdeditRunner } = {}): Promise<DriverFacts> {
  const script = deps.script ?? (() => runPowerShell(SCRIPT, 30000))
  const bcdedit = deps.bcdedit ?? realBcdedit
  const raw = parsePowerShellFacts(await script())

  let testSigning: TriState
  let testSigningWhy: string | null = null
  try {
    testSigning = parseTestSigning(await bcdedit())
  } catch (err) {
    testSigning = 'unknown'
    testSigningWhy =
      err instanceof ExecError
        ? `Windows' boot settings can only be read from an admin session, and this app does not elevate for it (${describeExecFailure(err)}).`
        : (err as Error).message
  }
  return {
    drivers: raw.drivers,
    processes: raw.processes,
    testSigning,
    testSigningWhy,
    secureBoot: tri(raw.secureBoot),
    secureBootWhy: raw.secureBoot === null ? 'Windows does not report a Secure Boot state here (a PC that starts in legacy BIOS mode has none).' : null,
    blocklist: tri(raw.blocklist),
    blocklistWhy: raw.blocklist === null ? 'The setting is not present in the registry, which is how a default Windows install looks.' : null
  }
}
// acgate: end
