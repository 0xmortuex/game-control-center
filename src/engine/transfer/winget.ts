// Moving installed apps by reinstalling them. Copying Program Files and registry keys rarely gives a
// working app, so instead the old PC lists its apps as winget package IDs and the new PC reinstalls
// the ones the user ticks, from the same official sources (winget community repository, Microsoft
// Store). Apps winget does not know are listed to install by hand.
//
// Old PC: `winget export --include-versions` gives the exact package IDs (and their source);
// `winget list` adds the display names and the registry-installed programs no source knows.
// New PC: `winget export` again tells which IDs are already installed (those start unticked), then
// `winget install --id <id> -e ...` runs once per ticked app, one after another.
//
// winget always runs through execFile with an argument array (never a shell) and a timeout. DriveKit
// never elevates: an installer that needs administrator rights either shows Windows' own UAC prompt
// or fails, and that is reported per app.

import { execFile, type ExecFileException } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Where the app list travels inside the transfer (an "apps" item), and is saved on the new PC. */
export const APP_LIST_PATH = 'Installed apps/DriveKit app list.json'
export const APP_LIST_FORMAT = 'drivekit-app-list'
export const MAX_APP_LIST_BYTES = 4 * 1024 * 1024
const MAX_APPS = 5000

/** Sources whose packages can be installed on another PC by ID. Other sources are user-added. */
export const INSTALL_SOURCES = ['winget', 'msstore'] as const
export type InstallSource = (typeof INSTALL_SOURCES)[number]

/** winget and Store IDs: "7zip.7zip", "Notepad++.Notepad++", "XP99VR1BPSBQJ2". Never starts with "-". */
const PACKAGE_ID = /^[A-Za-z0-9][A-Za-z0-9.+_-]{0,127}$/

export const WINGET_MISSING =
  'winget was not found on this PC. It comes with "App Installer" from the Microsoft Store (built into Windows 10 1809+ and Windows 11); install or update App Installer and try again.'

export const EXPORT_TIMEOUT = 5 * 60_000
export const LIST_TIMEOUT = 5 * 60_000
export const INSTALL_TIMEOUT = 30 * 60_000

export interface ExportedPackage {
  id: string
  version: string
  source: string
}

export interface ListRow {
  name: string
  id: string
  source: string
  /** winget shortened the Id to fit ("…"), so it can't be matched. */
  idTruncated: boolean
}

export interface ListedApp {
  id: string
  name: string
  version: string
  source: InstallSource
}

export interface ManualApp {
  name: string
  version: string
}

export interface AppList {
  from: string
  created: string
  apps: ListedApp[]
  manual: ManualApp[]
}

export interface WingetRun {
  /** Exit code as an unsigned 32-bit number (winget's errors look like 0x8A150019). */
  code: number
  stdout: string
  stderr: string
}

/** Runs winget with these arguments. Resolves for any exit code; rejects only if it could not run or timed out. */
export type WingetExec = (args: string[], timeoutMs: number) => Promise<WingetRun>

export const execWinget: WingetExec = (args, timeoutMs) =>
  new Promise((resolve, reject) => {
    execFile('winget', args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' }, (e, stdout, stderr) => {
      if (!e) return resolve({ code: 0, stdout, stderr })
      const err = e as ExecFileException
      if (err.code === 'ENOENT') return reject(new Error(WINGET_MISSING))
      if (err.killed || err.signal) return reject(new Error(`winget ${args[0]} did not finish within ${Math.round(timeoutMs / 60_000)} minutes and was stopped`))
      if (typeof err.code === 'number') return resolve({ code: err.code >>> 0, stdout, stderr })
      reject(new Error(`Running winget failed: ${err.message}`))
    })
  })

export const hex = (code: number): string => `0x${(code >>> 0).toString(16).toUpperCase().padStart(8, '0')}`

/** Output lines as they look on screen: colours removed, progress redraws (\r) collapsed. */
function screenLines(out: string): string[] {
  return out
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .split('\n')
    .map((l) => {
      const s = l.replace(/\r+$/, '')
      const i = s.lastIndexOf('\r')
      return i >= 0 ? s.slice(i + 1) : s
    })
}

/** The last line of output that says something (not a spinner or progress bar), for error messages. */
export function lastMessage(r: WingetRun): string {
  const lines = screenLines(`${r.stdout}\n${r.stderr}`)
    .map((l) => l.trim())
    .filter((l) => l && !/^[-\\|/]$/.test(l) && !/[█▒]/.test(l))
  return (lines[lines.length - 1] ?? '').slice(0, 300)
}

// ------------------------------------------------------------------ parsing

/** Parses the file `winget export` writes. Throws if it is not winget's export format. */
export function parseWingetExport(text: string): ExportedPackage[] {
  let doc: unknown
  try {
    doc = JSON.parse(text.replace(/^﻿/, ''))
  } catch (e) {
    throw new Error(`winget export wrote a file that is not valid JSON: ${(e as Error).message}`)
  }
  const sources = (doc as { Sources?: unknown } | null)?.Sources
  if (!Array.isArray(sources)) throw new Error('winget export wrote a file without a "Sources" list')
  const out: ExportedPackage[] = []
  for (const s of sources as Record<string, unknown>[]) {
    const source = (s?.SourceDetails as Record<string, unknown> | undefined)?.Name
    if (typeof source !== 'string' || !Array.isArray(s.Packages)) throw new Error('winget export wrote a source without a name or package list')
    for (const p of s.Packages as Record<string, unknown>[]) {
      if (typeof p?.PackageIdentifier !== 'string' || !p.PackageIdentifier) throw new Error('winget export wrote a package without an identifier')
      out.push({ id: p.PackageIdentifier, version: typeof p.Version === 'string' ? p.Version : '', source })
    }
  }
  return out
}

/** Columns a character takes in the console: East Asian wide characters and most emoji take 2. */
function charWidth(cp: number): number {
  if ((cp >= 0x300 && cp <= 0x36f) || cp === 0x200b || (cp >= 0xfe00 && cp <= 0xfe0f)) return 0
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa000 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  )
    return 2
  return 1
}

/** Each character with the console column it starts at. */
function cells(line: string): { ch: string; col: number }[] {
  const out: { ch: string; col: number }[] = []
  let col = 0
  for (const ch of line) {
    out.push({ ch, col })
    col += charWidth(ch.codePointAt(0)!)
  }
  return out
}

function slice(line: { ch: string; col: number }[], from: number, to: number): string {
  return line
    .filter((c) => c.col >= from && c.col < to)
    .map((c) => c.ch)
    .join('')
    .trim()
}

/**
 * Parses the `winget list` table. Column titles are translated and widths depend on the content, so
 * columns are found from the title row's positions (in console columns: winget pads Chinese or
 * Japanese names by their on-screen width). Only Name (first), Id (second) and Source (last) are
 * used; Version and Available may be missing or titled in several words.
 */
export function parseWingetList(out: string): ListRow[] {
  const lines = screenLines(out)
  const sep = lines.findIndex((l) => /^-{10,}\s*$/.test(l))
  if (sep < 1) throw new Error('winget list did not print its table of installed apps')
  const header = cells(lines[sep - 1]!)
  const starts: number[] = []
  header.forEach((c, i) => {
    if (c.ch !== ' ' && (i === 0 || header[i - 1]!.ch === ' ')) starts.push(c.col)
  })
  if (starts.length < 3 || starts[0] !== 0) throw new Error(`winget list printed a table header DriveKit can't read: "${lines[sep - 1]!.trim().slice(0, 120)}"`)
  const idStart = starts[1]!
  const idEnd = starts[2]!
  const sourceStart = starts[starts.length - 1]!
  const rows: ListRow[] = []
  for (const line of lines.slice(sep + 1)) {
    if (!line.trim()) break // the table ends at the first blank line; notes may follow
    const c = cells(line)
    const name = slice(c, 0, idStart)
    const id = slice(c, idStart, idEnd)
    const source = slice(c, sourceStart, Infinity)
    if (!name || !id) continue
    // A row whose last column isn't a source name means the columns didn't line up: don't guess.
    if (source && !/^[\w.-]+$/.test(source)) throw new Error(`winget list printed a row DriveKit can't read: "${line.trim().slice(0, 120)}"`)
    rows.push({ name, id: id.replace(/…$/, ''), source, idTruncated: id.endsWith('…') })
  }
  return rows
}

/**
 * Joins the export (exact IDs) with the list (names). Packages from the winget repository or the
 * Store become installable entries; programs installed outside any source (registry "ARP\" rows)
 * and packages from other sources are listed for installing by hand. Store system packages and
 * frameworks ("MSIX\" rows) are left out.
 */
export function buildAppList(exported: ExportedPackage[], rows: ListRow[], from: string, when: Date): AppList {
  const names = new Map<string, string>()
  for (const r of rows) if (!r.idTruncated && !names.has(r.id.toLowerCase())) names.set(r.id.toLowerCase(), r.name)
  const apps: ListedApp[] = []
  const manual: ManualApp[] = []
  const seen = new Set<string>()
  for (const p of exported) {
    const key = p.id.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const name = names.get(key) ?? p.id
    if ((INSTALL_SOURCES as readonly string[]).includes(p.source) && PACKAGE_ID.test(p.id)) apps.push({ id: p.id, name, version: p.version, source: p.source as InstallSource })
    else manual.push({ name, version: p.version })
  }
  const manualSeen = new Set<string>()
  for (const r of rows) {
    if (r.source || !/^ARP\\/i.test(r.id)) continue
    const key = r.name.toLowerCase()
    if (manualSeen.has(key)) continue
    manualSeen.add(key)
    manual.push({ name: r.name, version: '' })
  }
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
  return { from, created: when.toISOString(), apps: apps.sort(byName), manual: manual.sort(byName) }
}

export function serializeAppList(list: AppList): string {
  return JSON.stringify({ format: APP_LIST_FORMAT, version: 1, ...list }, null, 2) + '\n'
}

function text(v: unknown, what: string, max: number): string {
  if (typeof v !== 'string') throw new Error(`The app list has an entry without a ${what}`)
  return v.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max)
}

/** Validates an app list received from the old PC (authenticated, but checked before anything runs). */
export function parseAppList(raw: string): AppList {
  let doc: Record<string, unknown>
  try {
    doc = JSON.parse(raw) as Record<string, unknown>
  } catch {
    throw new Error('The app list from the old PC is not valid JSON')
  }
  if (typeof doc !== 'object' || doc === null || doc.format !== APP_LIST_FORMAT) throw new Error('The app list from the old PC is not a DriveKit app list')
  if (doc.version !== 1) throw new Error(`The app list from the old PC has version ${String(doc.version)}, which this DriveKit can't read. Update DriveKit on this PC.`)
  if (!Array.isArray(doc.apps) || !Array.isArray(doc.manual) || doc.apps.length > MAX_APPS || doc.manual.length > MAX_APPS) throw new Error('The app list from the old PC is malformed')
  const ids = new Set<string>()
  const apps = (doc.apps as Record<string, unknown>[]).map((a): ListedApp => {
    if (typeof a !== 'object' || a === null) throw new Error('The app list from the old PC is malformed')
    if (typeof a.id !== 'string' || !PACKAGE_ID.test(a.id)) throw new Error(`The app list has an invalid package ID: "${String(a.id).slice(0, 60)}"`)
    if (!(INSTALL_SOURCES as readonly unknown[]).includes(a.source)) throw new Error(`The app list names an unknown source for ${a.id}`)
    if (ids.has(a.id.toLowerCase())) throw new Error(`The app list names ${a.id} twice`)
    ids.add(a.id.toLowerCase())
    return { id: a.id, name: text(a.name, 'name', 200), version: text(a.version, 'version', 64), source: a.source as InstallSource }
  })
  const manual = (doc.manual as Record<string, unknown>[]).map((m): ManualApp => {
    if (typeof m !== 'object' || m === null) throw new Error('The app list from the old PC is malformed')
    return { name: text(m.name, 'name', 200), version: text(m.version, 'version', 64) }
  })
  return { from: text(doc.from, 'PC name', 120), created: text(doc.created, 'date', 40), apps, manual }
}

// ------------------------------------------------------------------ running winget

async function exportPackages(exec: WingetExec): Promise<ExportedPackage[]> {
  const dir = await mkdtemp(join(tmpdir(), 'dk-winget-'))
  try {
    const file = join(dir, 'export.json')
    const r = await exec(['export', '-o', file, '--include-versions', '--accept-source-agreements', '--disable-interactivity'], EXPORT_TIMEOUT)
    if (r.code !== 0) throw new Error(`winget export failed (${hex(r.code)}): ${lastMessage(r) || 'no message'}`)
    return parseWingetExport(await readFile(file, 'utf8'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** Old PC: the app list to send. Throws if winget is missing or fails. */
export async function readAppList(from: string, exec: WingetExec = execWinget, when = new Date()): Promise<AppList> {
  if (process.platform !== 'win32') throw new Error('Moving apps with winget is only available on Windows')
  const exported = await exportPackages(exec)
  const l = await exec(['list', '--accept-source-agreements', '--disable-interactivity'], LIST_TIMEOUT)
  if (l.code !== 0) throw new Error(`winget list failed (${hex(l.code)}): ${lastMessage(l) || 'no message'}`)
  return buildAppList(exported, parseWingetList(l.stdout), from, when)
}

/** New PC: lower-cased IDs of the packages winget sees installed here. */
export async function installedIds(exec: WingetExec = execWinget): Promise<Set<string>> {
  if (process.platform !== 'win32') throw new Error('Installing apps with winget is only available on Windows')
  return new Set((await exportPackages(exec)).map((p) => p.id.toLowerCase()))
}

// ------------------------------------------------------------------ choosing and installing

/** IDs ticked at first: everything not already installed. */
export function defaultSelection(apps: ListedApp[], installed: Set<string>): string[] {
  return apps.filter((a) => !installed.has(a.id.toLowerCase())).map((a) => a.id)
}

/** The apps the user ticked (IDs from the untrusted window), in list order. Throws on an ID not in the list. */
export function chosenApps(list: AppList, ids: unknown): ListedApp[] {
  if (!Array.isArray(ids) || !ids.every((i) => typeof i === 'string')) throw new Error('No apps chosen')
  const wanted = new Set((ids as string[]).map((i) => i.toLowerCase()))
  const known = new Set(list.apps.map((a) => a.id.toLowerCase()))
  for (const id of wanted) if (!known.has(id)) throw new Error(`${id.slice(0, 60)} is not in the app list from the old PC`)
  if (!wanted.size) throw new Error('No apps chosen')
  return list.apps.filter((a) => wanted.has(a.id.toLowerCase()))
}

export type InstallState = 'installed' | 'already-installed' | 'needs-admin' | 'failed' | 'skipped'

export interface InstallResult {
  id: string
  name: string
  state: InstallState
  message: string
  code?: number
}

export interface InstallProgress {
  index: number
  total: number
  id: string
  name: string
  state: 'installing' | InstallState
  message: string
}

export const ADMIN_MESSAGE = 'Needs administrator rights, which were not given. DriveKit does not elevate on its own: install it yourself, or accept the Windows (UAC) prompt when it appears.'

/** Known winget and installer exit codes. Anything else is a failure with winget's last message. */
const OUTCOMES: Record<number, [InstallState, string]> = {
  0x8a150061: ['already-installed', 'Already installed'],
  0x8a15010d: ['already-installed', 'Already installed'],
  0x8a15002b: ['already-installed', 'Already installed, and there is no newer version'],
  0x8a150019: ['needs-admin', ADMIN_MESSAGE],
  1223: ['needs-admin', ADMIN_MESSAGE], // ERROR_CANCELLED: the UAC prompt was declined
  0x800704c7: ['needs-admin', ADMIN_MESSAGE],
  0x8a150109: ['installed', 'Installed. Restart Windows to finish.'],
  0x8a150014: ['failed', 'winget found no package with this ID'],
  0x8a150010: ['failed', 'There is no installer of this app for this PC (Windows version, processor or language)'],
  0x8a150101: ['failed', 'The app is running. Close it and try again.'],
  0x8a150102: ['failed', 'Another installation is in progress. Try again when it has finished.'],
  0x8a150103: ['failed', 'A file the installer needs is in use. Close the app and try again.'],
  0x8a150105: ['failed', 'Not enough disk space'],
  0x8a150107: ['failed', 'No network connection'],
  0x8a15010a: ['failed', 'Restart Windows, then try again'],
  0x8a15010c: ['failed', 'The installation was cancelled'],
  0x8a15010f: ['failed', 'Blocked by a policy on this PC']
}

export function installArgs(app: ListedApp): string[] {
  return ['install', '--id', app.id, '-e', '--source', app.source, '--accept-package-agreements', '--accept-source-agreements', '--silent', '--disable-interactivity']
}

export function classifyInstall(r: WingetRun): { state: InstallState; message: string } {
  if (r.code === 0) return { state: 'installed', message: 'Installed' }
  const known = OUTCOMES[r.code]
  if (known) return { state: known[0], message: known[1] }
  const last = lastMessage(r)
  return { state: 'failed', message: `winget stopped with code ${hex(r.code)}${last ? `: ${last}` : ''}` }
}

export interface InstallOptions {
  exec?: WingetExec
  onProgress?(p: InstallProgress): void
  /** Stops before the next app; the app installing now is left to finish. */
  signal?: AbortSignal
}

/** Installs the given apps one by one. Only these apps are installed; each gets a result. */
export async function installApps(apps: ListedApp[], o: InstallOptions = {}): Promise<InstallResult[]> {
  const exec = o.exec ?? execWinget
  const results: InstallResult[] = []
  for (const [i, app] of apps.entries()) {
    const report = (state: InstallProgress['state'], message: string) => o.onProgress?.({ index: i, total: apps.length, id: app.id, name: app.name, state, message })
    if (o.signal?.aborted) {
      results.push({ id: app.id, name: app.name, state: 'skipped', message: 'Not installed: you stopped the installs' })
      report('skipped', 'Not installed: you stopped the installs')
      continue
    }
    report('installing', `Installing ${app.name}…`)
    let res: InstallResult
    try {
      const r = await exec(installArgs(app), INSTALL_TIMEOUT)
      res = { id: app.id, name: app.name, ...classifyInstall(r), code: r.code }
    } catch (e) {
      res = { id: app.id, name: app.name, state: 'failed', message: (e as Error).message }
    }
    results.push(res)
    report(res.state, res.message)
  }
  return results
}
