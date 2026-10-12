/** Reads the Windows Uninstall registry keys (read-only) for the launcher cards. */
import { z } from 'zod'
import { runPowerShell } from '../exec'
import type { UninstallEntry } from './launchers'

const rowSchema = z.object({
  DisplayName: z.string(),
  InstallLocation: z.string().nullable().optional(),
  DisplayIcon: z.string().nullable().optional()
})

/** `[]` for empty output; any other shape that does not parse is an error, never an empty list. */
export function parseUninstallJson(text: string): UninstallEntry[] {
  const t = text.trim()
  if (t === '') return []
  const raw: unknown = JSON.parse(t)
  const rows = z.array(rowSchema).parse(Array.isArray(raw) ? raw : [raw])
  return rows.map((r) => ({
    displayName: r.DisplayName,
    installLocation: r.InstallLocation ? r.InstallLocation : null,
    displayIcon: r.DisplayIcon ? r.DisplayIcon : null
  }))
}

// A fixed script; nothing from outside is put into it. Missing keys are normal (no HKCU entry etc.).
const SCRIPT = `
$keys = 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'
@(Get-ItemProperty -Path $keys -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match '^(Wise |WizTree)' } | Select-Object DisplayName, InstallLocation, DisplayIcon) | ConvertTo-Json -Compress
`

export async function readUninstallEntries(): Promise<UninstallEntry[]> {
  return parseUninstallJson(await runPowerShell(SCRIPT, 30000))
}
