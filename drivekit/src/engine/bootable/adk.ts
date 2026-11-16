// Detects the Windows ADK, its WinPE add-on and a standalone node.exe (read-only, no admin).
//
// The ADK records its install root in HKLM\SOFTWARE\Microsoft\Windows Kits\Installed Roots,
// value KitsRoot10 (normally "C:\Program Files (x86)\Windows Kits\10\"). The key lives in the
// 32-bit registry view, so it is read with /reg:32 first and then the 64-bit view.
// Everything that touches the system (running reg.exe, checking files) is injected for tests.

import { execFile } from 'node:child_process'
import { access } from 'node:fs/promises'
import { win32 } from 'node:path'

export const ADK_DOWNLOAD_URL = 'https://learn.microsoft.com/windows-hardware/get-started/adk-install'

export interface ExecResult {
  code: number
  stdout: string
  stderr: string
}

export interface AdkDeps {
  /** Runs a program and resolves with its exit code; rejects only if it could not be started. */
  exec(file: string, args: string[]): Promise<ExecResult>
  exists(path: string): Promise<boolean>
}

export interface AdkPaths {
  kitsRoot: string
  dandISetEnv: string
  dism: string
  winpeRoot: string
  copype: string
  makeWinPEMedia: string
  winpeWim: string
  /** Folder with the WinPE optional components (WinPE-PowerShell.cab, ...). */
  optionalComponents: string
}

export interface AdkStatus {
  /** KitsRoot10 from the registry, or null when the ADK is not installed. */
  kitsRoot: string | null
  /** Deployment Tools (DandISetEnv.bat + DISM) present. */
  deploymentTools: boolean
  /** WinPE add-on (copype, MakeWinPEMedia, amd64 winpe.wim, optional components) present. */
  winpe: boolean
  paths: AdkPaths | null
  /** Files that were looked for and not found, for the UI's guidance. */
  missing: string[]
}

const REG_KEY = 'HKLM\\SOFTWARE\\Microsoft\\Windows Kits\\Installed Roots'

/** The standard ADK layout under KitsRoot10. */
export function adkPaths(kitsRoot: string): AdkPaths {
  const root = kitsRoot.replace(/[\\/]+$/, '') + '\\'
  const adk = win32.join(root, 'Assessment and Deployment Kit')
  const winpeRoot = win32.join(adk, 'Windows Preinstallation Environment')
  return {
    kitsRoot: root,
    dandISetEnv: win32.join(adk, 'Deployment Tools', 'DandISetEnv.bat'),
    dism: win32.join(adk, 'Deployment Tools', 'amd64', 'DISM', 'dism.exe'),
    winpeRoot,
    copype: win32.join(winpeRoot, 'copype.cmd'),
    makeWinPEMedia: win32.join(winpeRoot, 'MakeWinPEMedia.cmd'),
    winpeWim: win32.join(winpeRoot, 'amd64', 'en-us', 'winpe.wim'),
    optionalComponents: win32.join(winpeRoot, 'amd64', 'WinPE_OCs')
  }
}

/** Optional components added to boot.wim, in the order Microsoft documents (each needs its en-us pack). */
export const WINPE_COMPONENTS = ['WinPE-WMI', 'WinPE-NetFX', 'WinPE-Scripting', 'WinPE-PowerShell'] as const

export function componentCabs(p: AdkPaths): string[] {
  return WINPE_COMPONENTS.flatMap((c) => [win32.join(p.optionalComponents, `${c}.cab`), win32.join(p.optionalComponents, 'en-us', `${c}_en-us.cab`)])
}

/** Parses `reg query ... /v KitsRoot10` output. Returns null if the value line is absent. */
export function parseKitsRoot(stdout: string): string | null {
  const m = /^\s*KitsRoot10\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/m.exec(stdout)
  return m ? m[1]! : null
}

const NOT_FOUND = /unable to find/i

async function readKitsRoot(deps: AdkDeps): Promise<string | null> {
  for (const view of ['/reg:32', '/reg:64']) {
    const r = await deps.exec('reg.exe', ['query', REG_KEY, '/v', 'KitsRoot10', view])
    if (r.code === 0) {
      const root = parseKitsRoot(r.stdout)
      if (!root) throw new Error(`Unexpected answer from reg query: ${r.stdout.trim().slice(0, 200)}`)
      return root
    }
    // Exit code 1 with "unable to find" is reg.exe's normal "no such key/value" answer.
    if (r.code === 1 && NOT_FOUND.test(r.stderr + r.stdout)) continue
    throw new Error(`reg query failed (exit ${r.code}): ${(r.stderr || r.stdout).trim().slice(0, 200)}`)
  }
  return null
}

export async function detectAdk(deps: AdkDeps = defaultDeps): Promise<AdkStatus> {
  const kitsRoot = await readKitsRoot(deps)
  if (!kitsRoot) return { kitsRoot: null, deploymentTools: false, winpe: false, paths: null, missing: ['Windows ADK (registry value KitsRoot10)'] }
  const p = adkPaths(kitsRoot)
  const missing: string[] = []
  const check = async (files: string[]) => {
    let ok = true
    for (const f of files) {
      if (!(await deps.exists(f))) {
        missing.push(f)
        ok = false
      }
    }
    return ok
  }
  const deploymentTools = await check([p.dandISetEnv, p.dism])
  const winpe = await check([p.copype, p.makeWinPEMedia, p.winpeWim, ...componentCabs(p)])
  return { kitsRoot: p.kitsRoot, deploymentTools, winpe, paths: p, missing }
}

export interface NodeRuntime {
  path: string
  version: string
  /** Major version >= 18 (what the bundled CLI targets). */
  supported: boolean
}

/**
 * Finds a standalone node.exe on PATH. A real node.exe is what goes on the rescue media:
 * Electron's executable (even with ELECTRON_RUN_AS_NODE) needs its whole folder, ~200 MB of
 * DLLs and GPU/graphics components that WinPE does not ship, so it is not used.
 */
export async function findNode(pathEnv: string, deps: AdkDeps = defaultDeps): Promise<NodeRuntime | null> {
  for (const dir of pathEnv.split(';')) {
    const d = dir.trim().replace(/^"(.*)"$/, '$1')
    if (!d || !win32.isAbsolute(d)) continue
    const exe = win32.join(d, 'node.exe')
    if (!(await deps.exists(exe))) continue
    const r = await deps.exec(exe, ['--version'])
    const m = /^v(\d+)\.\d+\.\d+/.exec(r.stdout.trim())
    if (r.code !== 0 || !m) throw new Error(`${exe} --version did not answer as expected: ${(r.stderr || r.stdout).trim().slice(0, 200)}`)
    return { path: exe, version: r.stdout.trim(), supported: Number(m[1]) >= 18 }
  }
  return null
}

export const defaultDeps: AdkDeps = {
  exec: (file, args) =>
    new Promise((resolve, reject) => {
      execFile(file, args, { windowsHide: true, timeout: 20000 }, (err, stdout, stderr) => {
        // A string code (ENOENT, ...) means it never ran; `killed` means it timed out.
        if (err && (typeof (err as NodeJS.ErrnoException).code === 'string' || err.killed)) return reject(err)
        resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr })
      })
    }),
  exists: async (p) => {
    try {
      await access(p)
      return true
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw e
    }
  }
}
