/**
 * The gate in front of PresentMon. The admin helper runs it elevated, and Game Control Center
 * may itself live in a folder an ordinary user can write to (a dev build, a portable copy), so
 * the helper never runs the shipped file in place:
 *
 *   1. the shipped file is COPIED into a directory only SYSTEM and Administrators can write;
 *   2. the copy's SHA-256 must equal the value pinned here AND its Authenticode signature must
 *      be Valid and made by Intel Corporation;
 *   3. only that verified copy is run.
 *
 * Everything touching the disk or Windows is injected, so a wrong hash, a bad signature or a
 * broken copy is unit tested with fakes (the real parts live in src/helper/presentmon-deps.ts).
 */
import path from 'node:path'

export const PRESENTMON_VERSION = '2.6.0'
/** SHA-256 of PresentMon-2.6.0-x64.exe from github.com/GameTechDev/PresentMon release v2.6.0. */
export const PRESENTMON_SHA256 = 'b2a706bc6ad475749e3b7e3409263aa1e6906d45bdcf993f6dbc0f660188f1af'
export const PRESENTMON_SIGNER = 'Intel Corporation'
/** File name of the shipped copy (resources\presentmon\PresentMon.exe). */
export const PRESENTMON_SHIPPED_NAME = 'PresentMon.exe'

export class PresentMonRefusedError extends Error {
  override name = 'PresentMonRefusedError'
}

export interface SignatureInfo {
  /** Get-AuthenticodeSignature .Status: "Valid", "NotSigned", "HashMismatch", ... */
  status: string
  /** The signer certificate's subject, null when there is none. */
  subject: string | null
}

/** Throws unless the signature is Valid and the signer is Intel Corporation. */
export function checkSignature(info: SignatureInfo): void {
  if (info.status !== 'Valid') {
    throw new PresentMonRefusedError(`PresentMon's signature is not valid (Windows says "${info.status}"), so the helper will not run it.`)
  }
  const orgIsIntel = info.subject !== null && /(^|,\s*)O=Intel Corporation(,|$)/.test(info.subject)
  if (!orgIsIntel) {
    throw new PresentMonRefusedError(`PresentMon is signed by "${info.subject ?? 'nobody'}", not by ${PRESENTMON_SIGNER}, so the helper will not run it.`)
  }
}

/**
 * The signature TOOL could not give an answer (PowerShell failed, timed out or printed nonsense).
 * That is different from a bad signature: the file's SHA-256 pin is the strong authority, so a
 * tool failure does not by itself refuse the capture (see signatureNote).
 */
export class SignatureToolError extends Error {
  override name = 'SignatureToolError'
}

/**
 * Runs the signature check. A bad signature raises PresentMonRefusedError. When the check
 * itself cannot run, returns the visible note "signature not re-verified: <reason>" (the caller
 * has already matched the pinned hash); returns null when the signature was verified.
 */
export async function signatureNote(read: () => Promise<SignatureInfo>): Promise<string | null> {
  let info: SignatureInfo
  try {
    info = await read()
  } catch (err) {
    if (err instanceof SignatureToolError) return `signature not re-verified: ${err.message}`
    throw err
  }
  checkSignature(info)
  return null
}

/** Reads the one-line JSON the signature script prints. */
export function parseSignatureJson(text: string): SignatureInfo {
  let raw: unknown
  try {
    raw = JSON.parse(text.trim())
  } catch {
    throw new SignatureToolError(`the signature check printed something unreadable: ${text.trim().slice(0, 200)}`)
  }
  if (typeof raw !== 'object' || raw === null) throw new SignatureToolError('the signature check printed no object')
  const o = raw as { status?: unknown; subject?: unknown }
  if (typeof o.status !== 'string') throw new SignatureToolError('the signature check printed no status')
  return { status: o.status, subject: typeof o.subject === 'string' ? o.subject : null }
}

/** PowerShell that prints {"status":..., "subject":...} for one file (the path is a literal, never a pattern). */
export function signatureScript(file: string): string {
  const lit = `'${file.replace(/'/g, "''")}'`
  return (
    // The module is imported by name: a scheduled-task environment may lack the module auto-load path.
    "$ErrorActionPreference = 'Stop'; Import-Module Microsoft.PowerShell.Security; " +
    `$s = Get-AuthenticodeSignature -LiteralPath ${lit}; ` +
    '[pscustomobject]@{ status = [string]$s.Status; subject = $(if ($s.SignerCertificate) { $s.SignerCertificate.Subject } else { $null }) } | ConvertTo-Json -Compress'
  )
}

export interface GateDeps {
  /** The file shipped with the app. */
  sourceFile: string
  /** The admin-only directory the copy goes into. */
  targetDir: string
  exists(file: string): boolean
  mkdir(dir: string): void
  copy(from: string, to: string): void
  rename(from: string, to: string): void
  remove(file: string): void
  /** Make dir writable only by SYSTEM and Administrators (inheritance removed). Must raise on failure. */
  harden(dir: string): Promise<void>
  sha256(file: string): string
  signature(file: string): Promise<SignatureInfo>
}

/** The verified copy's path for the current pinned build. */
export function copyPath(targetDir: string): string {
  return path.join(targetDir, `PresentMon-${PRESENTMON_VERSION}-${PRESENTMON_SHA256.slice(0, 12)}.exe`)
}

function requireHash(deps: GateDeps, file: string, what: string): void {
  const actual = deps.sha256(file)
  if (actual !== PRESENTMON_SHA256) {
    throw new PresentMonRefusedError(
      `${what} is not the PresentMon ${PRESENTMON_VERSION} this app was built with (SHA-256 ${actual.slice(0, 12)}..., expected ${PRESENTMON_SHA256.slice(0, 12)}...), so the helper will not run it.`
    )
  }
}

/**
 * Put a verified copy of PresentMon in the admin-only directory and return its path.
 * Raises PresentMonRefusedError with the reason for every failed check; never returns an
 * unverified path.
 */
export async function preparePresentMon(deps: GateDeps, note: (line: string) => void = () => undefined): Promise<string> {
  if (!deps.exists(deps.sourceFile)) {
    throw new PresentMonRefusedError(`PresentMon.exe is missing from the app's files (${deps.sourceFile}). Reinstall Game Control Center.`)
  }
  // The shipped file is checked first so a damaged install is named as such, not as a bad copy.
  requireHash(deps, deps.sourceFile, 'The PresentMon.exe shipped with the app')
  deps.mkdir(deps.targetDir)
  await deps.harden(deps.targetDir)
  const target = copyPath(deps.targetDir)
  const needsCopy = !deps.exists(target) || deps.sha256(target) !== PRESENTMON_SHA256
  if (needsCopy) {
    const tmp = `${target}.tmp`
    if (deps.exists(tmp)) deps.remove(tmp)
    deps.copy(deps.sourceFile, tmp)
    if (deps.exists(target)) deps.remove(target)
    deps.rename(tmp, target)
  }
  // Checked on the file that will actually run, after the copy.
  requireHash(deps, target, 'The copy of PresentMon in the helper folder')
  // The hash above is the strong authority. A bad signature still refuses; a signature TOOL that
  // cannot run only leaves a visible note.
  const unverified = await signatureNote(() => deps.signature(target))
  if (unverified !== null) note(unverified)
  return target
}

/**
 * Where the shipped PresentMon.exe is: next to the installed app (resources\presentmon), or in
 * the repository's resources folder in development (the app folder is the helper's first
 * non-option argument).
 */
export function shippedPresentMonPath(opts: { defaultApp: boolean; resourcesPath: string; argv: readonly string[] }): string {
  if (!opts.defaultApp) return path.join(opts.resourcesPath, 'presentmon', PRESENTMON_SHIPPED_NAME)
  const appPath = opts.argv.slice(1).find((a) => !a.startsWith('--'))
  if (!appPath || !path.isAbsolute(appPath)) throw new Error('the helper was started without an app folder, so it cannot find the shipped PresentMon.exe')
  return path.join(appPath, 'resources', 'presentmon', PRESENTMON_SHIPPED_NAME)
}
