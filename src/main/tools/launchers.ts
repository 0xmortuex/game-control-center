/**
 * Launcher cards for the owner's installed cleaning tools. An exe is launched
 * only when its base name is on a fixed allow-list of those exact file names,
 * its path is an absolute drive path, and it exists as a file. It is started
 * with shell:false, detached, with no arguments. The renderer only ever sends
 * a tool id; the path is always found again here.
 */
import path from 'node:path'
import type { ChildProcess, spawn as spawnType } from 'node:child_process'
import type { LauncherId, LauncherInfo } from '../../shared/tools'
import { PathRefusedError, foldAscii, strictNormalize } from './allowlist'

const win = path.win32

export interface LauncherDef {
  id: LauncherId
  name: string
  vendor: string
  what: string
  /** The only file names that may ever be started for this tool (compared case-insensitively). */
  exeNames: readonly string[]
  fixedPaths: readonly string[]
  uninstallPattern: RegExp
  shortcutPattern: RegExp
}

export const LAUNCHERS: readonly LauncherDef[] = [
  {
    id: 'wise-disk-cleaner',
    name: 'Wise Disk Cleaner',
    vendor: 'WiseCleaner',
    what: 'A deeper junk-file cleaner with its own scan rules.',
    exeNames: ['WiseDiskCleaner.exe'],
    fixedPaths: [
      'C:\\Program Files (x86)\\Wise\\Wise Disk Cleaner\\WiseDiskCleaner.exe',
      'C:\\Program Files\\Wise\\Wise Disk Cleaner\\WiseDiskCleaner.exe'
    ],
    uninstallPattern: /^Wise Disk Cleaner\b/i,
    shortcutPattern: /^Wise Disk Cleaner\b/i
  },
  {
    id: 'wiztree',
    name: 'WizTree',
    vendor: 'Antibody Software',
    what: 'The fastest disk space viewer: it reads the NTFS master file table directly (needs administrator rights), which this page cannot do.',
    exeNames: ['WizTree64.exe', 'WizTree.exe'],
    fixedPaths: ['C:\\Program Files\\WizTree\\WizTree64.exe', 'C:\\Program Files\\WizTree\\WizTree.exe'],
    uninstallPattern: /^WizTree\b/i,
    shortcutPattern: /^WizTree\b/i
  },
  {
    id: 'wise-memory-optimizer',
    name: 'Wise Memory Optimizer',
    vendor: 'WiseCleaner',
    what: 'A memory optimizer that frees RAM on demand or on a schedule.',
    // The vendor's file really is spelled "Optimzer"; the correct spelling is accepted too.
    exeNames: ['WiseMemoryOptimzer.exe', 'WiseMemoryOptimizer.exe'],
    fixedPaths: [
      'C:\\Program Files\\Wise\\Wise Memory Optimizer\\WiseMemoryOptimzer.exe',
      'C:\\Program Files (x86)\\Wise\\Wise Memory Optimizer\\WiseMemoryOptimzer.exe',
      'C:\\Program Files\\Wise\\Wise Memory Optimizer\\WiseMemoryOptimizer.exe'
    ],
    uninstallPattern: /^Wise Memory Optimizer\b/i,
    shortcutPattern: /^Wise Memory Optimi[sz]er\b/i
  }
]

export function launcherDef(id: string): LauncherDef {
  const d = LAUNCHERS.find((l) => l.id === id)
  if (!d) throw new Error(`unknown tool "${id}"`)
  return d
}

export interface UninstallEntry {
  displayName: string
  installLocation: string | null
  displayIcon: string | null
}

export interface DetectDeps {
  /** True only for an existing regular file. */
  isFile: (p: string) => boolean
  readUninstallEntries: () => Promise<UninstallEntry[]>
  listShortcuts: () => Promise<string[]>
  /** The target of a .lnk file, or null. */
  resolveShortcut: (lnk: string) => string | null
  env: { programFiles: string | null; programFilesX86: string | null }
}

export type FoundSource = 'fixed-path' | 'registry' | 'start-menu'
export interface Found {
  path: string
  source: FoundSource
}

/** The exe path when it is acceptable for this tool, else null. Never throws for a bad candidate. */
export function acceptableExe(def: LauncherDef, candidate: string, isFile: (p: string) => boolean): string | null {
  if (candidate.endsWith('\\') || candidate.endsWith('/')) return null // a folder, not a program
  let norm: string
  try {
    norm = strictNormalize(candidate)
  } catch (err) {
    if (err instanceof PathRefusedError) return null
    throw err
  }
  const base = foldAscii(win.basename(norm))
  if (!def.exeNames.some((n) => foldAscii(n) === base)) return null
  if (!isFile(norm)) return null
  return norm
}

function cleanIcon(icon: string | null): string | null {
  if (!icon) return null
  const m = /^\s*"?([^",]+?)"?\s*(?:,\s*-?\d+)?\s*$/.exec(icon)
  return m ? (m[1] ?? null) : null
}

export async function detectLauncher(def: LauncherDef, deps: DetectDeps): Promise<Found | null> {
  const fixed = [...def.fixedPaths]
  // The same folders under this PC's real Program Files locations (it may not be drive C:).
  for (const pf of [deps.env.programFiles, deps.env.programFilesX86]) {
    if (!pf) continue
    for (const f of def.fixedPaths) {
      const tail = f.replace(/^C:\\Program Files(?: \(x86\))?\\/i, '')
      fixed.push(win.join(pf, tail))
    }
  }
  for (const p of fixed) {
    const ok = acceptableExe(def, p, deps.isFile)
    if (ok) return { path: ok, source: 'fixed-path' }
  }
  for (const e of await deps.readUninstallEntries()) {
    if (!def.uninstallPattern.test(e.displayName)) continue
    const candidates: string[] = []
    if (e.installLocation) for (const n of def.exeNames) candidates.push(win.join(e.installLocation.replace(/^"|"$/g, ''), n))
    const icon = cleanIcon(e.displayIcon)
    if (icon) candidates.push(icon)
    for (const c of candidates) {
      const ok = acceptableExe(def, c, deps.isFile)
      if (ok) return { path: ok, source: 'registry' }
    }
  }
  for (const lnk of await deps.listShortcuts()) {
    if (!def.shortcutPattern.test(win.basename(lnk, '.lnk'))) continue
    const target = deps.resolveShortcut(lnk)
    if (!target) continue
    const ok = acceptableExe(def, target, deps.isFile)
    if (ok) return { path: ok, source: 'start-menu' }
  }
  return null
}

export async function detectAll(deps: DetectDeps): Promise<LauncherInfo[]> {
  const out: LauncherInfo[] = []
  for (const def of LAUNCHERS) {
    const found = await detectLauncher(def, deps)
    out.push({ id: def.id, name: def.name, vendor: def.vendor, what: def.what, installed: found !== null, path: found?.path ?? null, source: found?.source ?? null })
  }
  return out
}

export type SpawnFn = typeof spawnType

/** Start the tool: detached, no shell, no arguments. Rejects when it is not installed or will not start. */
export async function launchTool(id: string, deps: DetectDeps, spawn: SpawnFn): Promise<string> {
  const def = launcherDef(id)
  const found = await detectLauncher(def, deps)
  if (!found) throw new Error(`${def.name} (${def.vendor}) is not installed.`)
  // Re-check immediately before starting: absolute, allow-listed name, a real file.
  const exe = acceptableExe(def, found.path, deps.isFile)
  if (!exe) throw new Error(`Refused: ${found.path} is not an allowed ${def.name} program.`)
  await new Promise<void>((resolve, reject) => {
    let child: ChildProcess
    try {
      child = spawn(exe, [], { shell: false, detached: true, stdio: 'ignore', windowsHide: false, cwd: win.dirname(exe) })
    } catch (err) {
      reject(new Error(`${def.name} could not be started: ${(err as Error).message}`))
      return
    }
    child.once('error', (err: NodeJS.ErrnoException) => {
      const needsAdmin = err.code === 'UNKNOWN' || err.code === 'EACCES' || err.code === 'EPERM'
      reject(
        new Error(
          needsAdmin
            ? `${def.name} asks for administrator rights, which this app does not have. Start it from the Start menu instead. (${err.message})`
            : `${def.name} could not be started: ${err.message}`
        )
      )
    })
    child.once('spawn', () => {
      child.unref()
      resolve()
    })
  })
  return exe
}
