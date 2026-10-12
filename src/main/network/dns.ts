/**
 * DNS servers per network adapter. Reading is done here as the normal user;
 * changing them is done by the elevated helper with commands built by
 * buildSetDnsScript / buildResetDnsScript from validated values only.
 */
import { z } from 'zod'
import { ipv4Schema } from '../../shared/schemas'
import type { DnsPresetId } from '../../shared/types'
import { runPowerShell } from '../exec'

export const dnsPresetIds = ['cloudflare', 'google', 'quad9', 'isp'] as const satisfies readonly DnsPresetId[]
export type { DnsPresetId }

export const DNS_PRESETS: Record<DnsPresetId, { label: string; servers: string[] }> = {
  cloudflare: { label: 'Cloudflare', servers: ['1.1.1.1', '1.0.0.1'] },
  google: { label: 'Google', servers: ['8.8.8.8', '8.8.4.4'] },
  quad9: { label: 'Quad9', servers: ['9.9.9.9', '149.112.112.112'] },
  // Empty = automatic (DHCP): the ISP / router hands out DNS.
  isp: { label: 'ISP default (automatic)', servers: [] }
}

export const adapterDnsSchema = z.object({
  interfaceIndex: z.number().int().positive(),
  alias: z.string(),
  description: z.string(),
  servers: z.array(z.string()),
  /** True when the servers were typed in by hand (not from DHCP). */
  isStatic: z.boolean()
})
export type AdapterDns = z.infer<typeof adapterDnsSchema>

const READ_SCRIPT = `
$ErrorActionPreference = 'Stop'
$rows = foreach ($a in Get-NetAdapter | Where-Object Status -eq 'Up') {
  $dns = Get-DnsClientServerAddress -InterfaceIndex $a.ifIndex -AddressFamily IPv4
  $key = "HKLM:\\SYSTEM\\CurrentControlSet\\Services\\Tcpip\\Parameters\\Interfaces\\$($a.InterfaceGuid)"
  $static = (Get-ItemProperty -Path $key -Name NameServer -ErrorAction SilentlyContinue).NameServer
  [pscustomobject]@{
    interfaceIndex = [int]$a.ifIndex
    alias = [string]$a.Name
    description = [string]$a.InterfaceDescription
    servers = @($dns.ServerAddresses | ForEach-Object { [string]$_ })
    isStatic = -not [string]::IsNullOrWhiteSpace($static)
  }
}
ConvertTo-Json -InputObject @($rows) -Depth 4 -Compress
`

export function parseDnsJson(text: string): AdapterDns[] {
  const trimmed = text.trim()
  if (trimmed === '') return []
  return z.array(adapterDnsSchema).parse(JSON.parse(trimmed))
}

export async function readDns(): Promise<AdapterDns[]> {
  return parseDnsJson(await runPowerShell(READ_SCRIPT))
}

function checkIndex(interfaceIndex: number): number {
  return z.number().int().positive().max(100000).parse(interfaceIndex)
}

export function buildSetDnsScript(interfaceIndex: number, servers: readonly string[]): string {
  const idx = checkIndex(interfaceIndex)
  const list = z.array(ipv4Schema).min(1).max(4).parse(servers)
  return `$ErrorActionPreference = 'Stop'; Set-DnsClientServerAddress -InterfaceIndex ${idx} -ServerAddresses ${list.map((s) => `'${s}'`).join(',')}`
}

export function buildResetDnsScript(interfaceIndex: number): string {
  const idx = checkIndex(interfaceIndex)
  return `$ErrorActionPreference = 'Stop'; Set-DnsClientServerAddress -InterfaceIndex ${idx} -ResetServerAddresses`
}

export const dnsSnapshotSchema = z.object({
  takenAt: z.string(),
  adapters: z.array(adapterDnsSchema)
})
export type DnsSnapshot = z.infer<typeof dnsSnapshotSchema>

export type DnsAction = { kind: 'set'; interfaceIndex: number; servers: string[] } | { kind: 'reset'; interfaceIndex: number }

/** Action that applies a preset to one adapter. */
export function presetAction(interfaceIndex: number, preset: DnsPresetId): DnsAction {
  const servers = DNS_PRESETS[preset].servers
  return servers.length === 0 ? { kind: 'reset', interfaceIndex } : { kind: 'set', interfaceIndex, servers: [...servers] }
}

/** Actions that put the adapters in a snapshot back the way they were. */
export function restoreActions(snapshot: DnsSnapshot): DnsAction[] {
  return snapshot.adapters.map((a): DnsAction => {
    const servers = a.servers.filter((s) => ipv4Schema.safeParse(s).success).slice(0, 4)
    return a.isStatic && servers.length > 0
      ? { kind: 'set', interfaceIndex: a.interfaceIndex, servers }
      : { kind: 'reset', interfaceIndex: a.interfaceIndex }
  })
}
