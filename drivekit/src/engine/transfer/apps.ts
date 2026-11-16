// Installed-apps report. DriveKit does not copy programs: installed apps are spread over Program
// Files, the registry, services, drivers and licence stores, and copying their files rarely gives a
// working app. Instead the old PC's list (name, version, publisher) is sent as a text file so the
// user can reinstall what they need on the new PC.
//
// The list comes from the Uninstall registry keys (the same source as "Installed apps" in Settings),
// read with `reg query`, which needs no administrator rights.

import { execFile } from 'node:child_process'

export interface RegKey {
  key: string
  values: Record<string, { type: string; data: string }>
}

export interface InstalledApp {
  name: string
  version: string
  publisher: string
  installDate: string
  scope: 'All users' | 'This user'
}

export const UNINSTALL_KEYS: [string, InstalledApp['scope']][] = [
  [String.raw`HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall`, 'All users'],
  [String.raw`HKLM\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall`, 'All users'],
  [String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall`, 'This user']
]

/** Parses `reg query <key> /s` output into keys and their values. */
export function parseRegQuery(out: string): RegKey[] {
  const keys: RegKey[] = []
  let cur: RegKey | null = null
  for (const line of out.split(/\r?\n/)) {
    if (/^HKEY_/.test(line)) {
      cur = { key: line.trim(), values: {} }
      keys.push(cur)
      continue
    }
    // "    Name    REG_SZ    data" (data may be empty; names may contain single spaces)
    const m = /^ {4}(.*?) {4}(REG_[A-Z_]+)(?: {4}(.*))?$/.exec(line)
    if (m && cur) cur.values[m[1]!] = { type: m[2]!, data: (m[3] ?? '').trim() }
  }
  return keys
}

function formatDate(raw: string): string {
  const m = /^(\d{4})(\d{2})(\d{2})$/.exec(raw)
  return m ? `${m[1]}-${m[2]}-${m[3]}` : ''
}

/** Turns Uninstall entries into the apps a person would recognise (no updates, hotfixes or hidden parts). */
export function appsFromRegistry(keys: RegKey[], scope: InstalledApp['scope']): InstalledApp[] {
  const out: InstalledApp[] = []
  for (const k of keys) {
    const v = (n: string) => k.values[n]?.data ?? ''
    const name = v('DisplayName')
    if (!name) continue
    if (k.values.SystemComponent?.data === '0x1') continue
    if (v('ParentKeyName') || /update|hotfix/i.test(v('ReleaseType'))) continue
    if (/\\KB\d{6,}$/i.test(k.key)) continue
    out.push({ name, version: v('DisplayVersion'), publisher: v('Publisher'), installDate: formatDate(v('InstallDate')), scope })
  }
  return out
}

/** Sorted by name; the same app listed under both 32- and 64-bit keys appears once. */
export function mergeApps(lists: InstalledApp[][]): InstalledApp[] {
  const seen = new Map<string, InstalledApp>()
  for (const a of lists.flat()) {
    const id = `${a.name.toLowerCase()}|${a.version}`
    if (!seen.has(id)) seen.set(id, a)
  }
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
}

export function appsReport(apps: InstalledApp[], host: string, when: Date): string {
  const lines = [
    `Installed apps on ${host}`,
    `Made by DriveKit PC Transfer on ${when.toISOString().slice(0, 10)}.`,
    '',
    'DriveKit does not copy programs: an installed app is spread over Program Files, the registry,',
    'services and licence stores, and copied files rarely give a working app. Use this list to',
    'reinstall what you need on the new PC, from the publisher\'s site or the Microsoft Store.',
    'Sign in again where apps need an account or licence key.',
    '',
    `${apps.length} apps`,
    ''
  ]
  const w = Math.min(60, Math.max(4, ...apps.map((a) => a.name.length)))
  const vw = Math.min(24, Math.max(7, ...apps.map((a) => a.version.length)))
  lines.push(`${'Name'.padEnd(w)}  ${'Version'.padEnd(vw)}  ${'Installed'.padEnd(10)}  ${'For'.padEnd(9)}  Publisher`)
  lines.push('-'.repeat(w + vw + 10 + 9 + 18))
  for (const a of apps) lines.push(`${a.name.padEnd(w)}  ${a.version.padEnd(vw)}  ${(a.installDate || '').padEnd(10)}  ${a.scope.padEnd(9)}  ${a.publisher}`)
  return lines.join('\r\n') + '\r\n'
}

const MISSING_KEY = /unable to find the specified registry key/i

/** Runs `reg query <key> /s` with the console in UTF-8 so non-English app names survive. */
function regQuery(key: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'cmd.exe',
      ['/d', '/s', '/c', `"chcp 65001 >nul & reg query "${key}" /s"`],
      { windowsVerbatimArguments: true, windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
      (e, out, err) => {
        // A missing key (e.g. no WOW6432Node on 32-bit Windows) just means no apps there.
        if (e && MISSING_KEY.test(err)) return resolve('')
        if (e) return reject(new Error(`Reading installed apps failed: ${err.trim() || e.message}`))
        resolve(out)
      }
    )
  })
}

export async function listInstalledApps(): Promise<InstalledApp[]> {
  if (process.platform !== 'win32') throw new Error('The installed-apps list is only available on Windows')
  const lists = await Promise.all(UNINSTALL_KEYS.map(async ([key, scope]) => appsFromRegistry(parseRegQuery(await regQuery(key)), scope)))
  return mergeApps(lists)
}
