// Installs the Windows ADK (Deployment Tools only) and its WinPE add-on with winget, when the
// user asks for it. This downloads several GB from Microsoft, so it only runs on an explicit click.
//
// Package IDs come from the official winget source (checked with `winget show`):
//   Microsoft.WindowsADK             (burn installer, adksetup.exe)
//   Microsoft.WindowsADK.WinPEAddon  (burn installer, adkwinpesetup.exe)
// The add-on must match the ADK's version. The newest add-on in winget is older than the newest
// ADK, so both are pinned to the same version, and --skip-dependencies stops winget pulling a
// different ADK in as the add-on's dependency. --override replaces winget's default silent
// switches, so it repeats /quiet /norestart and adds /features to install only what DriveKit uses.
// The installers ask for administrator rights themselves (UAC); DriveKit does not elevate winget.

import { execFile } from 'node:child_process'
import type { AdkStatus } from './adk'

export const ADK_WINGET_VERSION = '10.1.26100.9457'

export interface AdkPackage {
  id: string
  label: string
  feature: string
}

export const ADK_PACKAGE: AdkPackage = { id: 'Microsoft.WindowsADK', label: 'Windows ADK (Deployment Tools)', feature: 'OptionId.DeploymentTools' }
export const WINPE_PACKAGE: AdkPackage = { id: 'Microsoft.WindowsADK.WinPEAddon', label: 'Windows PE add-on', feature: 'OptionId.WindowsPreinstallationEnvironment' }

/** Which packages are needed for this detection result, in install order (ADK first). */
export function packagesToInstall(adk: Pick<AdkStatus, 'kitsRoot' | 'deploymentTools' | 'winpe'>): AdkPackage[] {
  const out: AdkPackage[] = []
  if (!adk.deploymentTools) out.push(ADK_PACKAGE)
  if (!adk.winpe) out.push(WINPE_PACKAGE)
  return out
}

export function wingetArgs(pkg: AdkPackage): string[] {
  return [
    'install',
    '--id',
    pkg.id,
    '--exact',
    '--source',
    'winget',
    '--version',
    ADK_WINGET_VERSION,
    '--skip-dependencies',
    '--accept-package-agreements',
    '--accept-source-agreements',
    '--disable-interactivity',
    '--override',
    `/quiet /norestart /ceip off /features ${pkg.feature}`
  ]
}

// winget's own result codes (HRESULTs, seen as unsigned 32-bit exit codes).
const WINGET_NO_PACKAGE = 0x8a150014
const WINGET_INSTALL_FAILED = 0x8a150011
const WINGET_CANCELLED_BY_USER = 0x8a15010c
// What an installer returns when the UAC prompt is declined: ERROR_CANCELLED, plain or as an HRESULT.
const UAC_DECLINED = [1223, 0x800704c7]

const u32 = (n: number) => n >>> 0
const hex = (n: number) => `0x${u32(n).toString(16).toUpperCase()}`

/** Turns winget's exit code and output into nothing (success) or an explicit error. */
export function checkWingetResult(pkg: AdkPackage, code: number, output: string): void {
  if (code === 0) return
  const c = u32(code)
  const installerCode = /Installer failed with exit code:\s*(-?\d+|0x[0-9a-f]+)/i.exec(output)?.[1]
  const inst = installerCode === undefined ? null : u32(Number(installerCode))
  if (c === WINGET_CANCELLED_BY_USER || (inst !== null && UAC_DECLINED.includes(inst)) || UAC_DECLINED.includes(c)) {
    throw new Error(`Installing the ${pkg.label} was cancelled: administrator permission was declined.`)
  }
  if (c === WINGET_NO_PACKAGE) throw new Error(`winget could not find ${pkg.id} version ${ADK_WINGET_VERSION} in the winget source.`)
  const tail = output.trim().split(/\r?\n/).slice(-8).join('\n')
  const what = inst !== null ? `the installer exited with code ${inst} (${hex(inst)})` : c === WINGET_INSTALL_FAILED ? 'the installer failed' : `winget exited with code ${hex(c)}`
  throw new Error(`Installing the ${pkg.label} failed: ${what}.${tail ? `\n\nLast output:\n${tail}` : ''}`)
}

export interface WingetRun {
  code: number
  output: string
}

export interface InstallDeps {
  /** Runs winget with these arguments, calling onLine for each output line. Rejects only if it could not be started. */
  run(args: string[], onLine: (line: string) => void): Promise<WingetRun>
}

export interface InstallProgress {
  step: number
  total: number
  label: string
  line?: string
}

/** Installs each package in turn; stops at the first failure with an explicit error. */
export async function installAdk(packages: AdkPackage[], onProgress: (p: InstallProgress) => void, deps: InstallDeps = defaultInstallDeps): Promise<void> {
  if (!packages.length) throw new Error('The ADK and the WinPE add-on are already installed.')
  for (const [i, pkg] of packages.entries()) {
    const base = { step: i + 1, total: packages.length, label: pkg.label }
    onProgress(base)
    let r: WingetRun
    try {
      r = await deps.run(wingetArgs(pkg), (line) => onProgress({ ...base, line }))
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error('winget was not found. Install "App Installer" from the Microsoft Store, or install the ADK and WinPE add-on from Microsoft\'s download page.')
      }
      throw new Error(`Couldn't start winget: ${(e as Error).message}`)
    }
    checkWingetResult(pkg, r.code, r.output)
  }
}

export const defaultInstallDeps: InstallDeps = {
  run: (args, onLine) =>
    new Promise((resolve, reject) => {
      let output = ''
      let pending = ''
      // No timeout: the download is several GB.
      const child = execFile('winget.exe', args, { windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (err) => {
        if (pending.trim()) onLine(pending.trim())
        if (err && typeof (err as NodeJS.ErrnoException).code === 'string') return reject(err)
        resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, output })
      })
      child.stdout?.setEncoding('utf8')
      child.stdout?.on('data', (chunk: string) => {
        output += chunk
        // winget redraws its progress bar with \r, so both \r and \n end a line.
        const parts = (pending + chunk).split(/[\r\n]+/)
        pending = parts.pop() ?? ''
        for (const p of parts) if (p.trim()) onLine(p.trim())
      })
      child.stderr?.on('data', (chunk: Buffer | string) => (output += String(chunk)))
    })
}
