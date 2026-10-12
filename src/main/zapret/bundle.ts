/**
 * Self-contained Zapret: copy winws.exe and what it needs from a Zapret
 * folder into the app's own folder, after the owner has seen and confirmed
 * every file's size and SHA-256.
 *
 * Rules:
 *  - the source folder is only ever READ;
 *  - the owner confirms the hashes shown by planImport; importBundle re-hashes
 *    the source and refuses when anything differs from what was confirmed;
 *  - files are copied into a staging folder, hashed again there, and only then
 *    swapped in as one folder rename. A failure at any point removes the
 *    staging folder and leaves the app's current copy exactly as it was;
 *  - importing the same thing again changes nothing (idempotent);
 *  - hostlists the owner edited are never overwritten by a re-import.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  REQUIRED_BUNDLE_FILES,
  type BundleFileRecord,
  type BundleFileRole,
  type BundleRecord,
  type ConfirmedFile,
  type ImportFilePlan,
  type ImportPlan,
  type ImportResult,
  type PlanFileState,
  type VerifyReport
} from '../../shared/zapret'
import { runPowerShell } from '../exec'
import { psQuote } from '../helper/setup'
import { ZAPRET_NOTICE } from './notice'

export class ImportRefusedError extends Error {
  override name = 'ImportRefusedError'
}

const BIN_SUBDIR = path.join('binaries', 'windows-x86_64')
const SAFE_NAME = /^[A-Za-z0-9._-]{1,100}$/
const MAX_LIST_BYTES = 2 * 1024 * 1024
const MAX_LISTS = 20
const MAX_BINARY_BYTES = 64 * 1024 * 1024

export interface BundleDeps {
  /** File version from the file's own metadata (null when it has none). Injected so tests need no PowerShell. */
  fileVersion: (file: string) => Promise<string | null>
  now: () => Date
  nonce: () => string
  /** Replaceable so tests can make a copy fail half way. */
  copyFile?: (from: string, to: string) => void
}

export function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

export function destBinDir(destRoot: string): string {
  return path.join(destRoot, BIN_SUBDIR)
}

/** The folder with winws.exe inside a folder the owner picked (the Zapret root, or the binaries folder itself). */
export function findSourceBinDir(sourceDir: string): string | null {
  const nested = path.join(sourceDir, BIN_SUBDIR)
  if (fs.existsSync(path.join(nested, 'winws.exe'))) return nested
  if (fs.existsSync(path.join(sourceDir, 'winws.exe'))) return sourceDir
  return null
}

/** "zapret-v72.10" -> "72.10". Looks at the folder name and its parents. */
export function zapretVersionFromPath(sourceDir: string): string | null {
  for (const part of path.resolve(sourceDir).split(path.sep).reverse()) {
    const m = /zapret[-_ ]?v?(\d+(?:\.\d+){0,3})/i.exec(part)
    if (m) return m[1] as string
  }
  return null
}

function roleOf(name: string): BundleFileRole {
  const ext = path.extname(name).toLowerCase()
  if (ext === '.exe') return 'program'
  if (ext === '.dll') return 'library'
  if (ext === '.sys') return 'driver'
  return 'hostlist'
}

function containsName(haystack: Buffer, name: string): boolean {
  return haystack.toString('latin1').toLowerCase().includes(name.toLowerCase())
}

interface Candidate {
  name: string
  role: BundleFileRole
  buf: Buffer
  sha256: string
  why: string
}

/**
 * Work out what to copy. Pure reading: nothing is written anywhere.
 * `previous` is the earlier import record, used to tell an unedited list
 * (safe to replace) from one the owner edited (kept).
 */
export async function planImport(sourceDir: string, destRoot: string, previous: BundleRecord | null, deps: BundleDeps): Promise<ImportPlan> {
  const problems: string[] = []
  const skipped: { name: string; reason: string }[] = []
  const versions: BundleRecord['versions'] = { zapretFromFolderName: zapretVersionFromPath(sourceDir), winws: null, windivert: null }
  const empty: ImportPlan = { sourceDir, destDir: destRoot, at: deps.now().toISOString(), files: [], skipped, problems, versions, upToDate: false }

  if (!path.isAbsolute(sourceDir)) return { ...empty, problems: ['The Zapret folder must be a full path.'] }
  if (!fs.existsSync(sourceDir) || !fs.statSync(sourceDir).isDirectory()) {
    return { ...empty, problems: [`${sourceDir} is not a folder.`] }
  }
  const binDir = findSourceBinDir(sourceDir)
  if (!binDir) {
    return { ...empty, problems: [`winws.exe was not found in ${path.join(sourceDir, BIN_SUBDIR)} (nor directly in ${sourceDir}).`] }
  }

  const entries = fs
    .readdirSync(binDir, { withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => e.name)
  const byLower = new Map(entries.map((n) => [n.toLowerCase(), n]))
  const chosen = new Map<string, Candidate>()

  const load = (name: string, why: string): void => {
    if (chosen.has(name.toLowerCase())) return
    if (!SAFE_NAME.test(name)) {
      skipped.push({ name, reason: 'the file name has characters the app does not copy' })
      return
    }
    const full = path.join(binDir, name)
    const size = fs.statSync(full).size
    const role = roleOf(name)
    const limit = role === 'hostlist' ? MAX_LIST_BYTES : MAX_BINARY_BYTES
    if (size > limit) {
      skipped.push({ name, reason: `larger than ${Math.round(limit / 1024 / 1024)} MB` })
      return
    }
    const buf = fs.readFileSync(full)
    chosen.set(name.toLowerCase(), { name, role, buf, sha256: sha256Buffer(buf), why })
  }

  // Required files first.
  for (const req of REQUIRED_BUNDLE_FILES) {
    const actual = byLower.get(req.toLowerCase())
    if (!actual) problems.push(`${req} is missing from ${binDir}. winws cannot run without it.`)
    else load(actual, req === 'winws.exe' ? 'the bypass program' : 'required by winws')
  }
  // Anything else a copied program/library names (its imports are plain text inside the file).
  let grew = true
  while (grew) {
    grew = false
    for (const c of [...chosen.values()]) {
      if (c.role === 'hostlist') continue
      for (const [lower, actual] of byLower) {
        if (chosen.has(lower) || !/\.(dll|sys)$/.test(lower)) continue
        if (containsName(c.buf, actual)) {
          load(actual, `named inside ${c.name}`)
          grew = true
        }
      }
    }
  }
  // Hostlists.
  const lists = entries.filter((n) => n.toLowerCase().endsWith('.txt')).sort((a, b) => a.localeCompare(b))
  for (const n of lists.slice(0, MAX_LISTS)) load(n, 'hostlist (domains winws applies the bypass to)')
  for (const n of lists.slice(MAX_LISTS)) skipped.push({ name: n, reason: `only ${MAX_LISTS} hostlists are copied` })
  // Say what is left out, once, so nothing is silent.
  for (const n of entries) {
    if (!chosen.has(n.toLowerCase()) && !skipped.some((s) => s.name === n)) {
      skipped.push({ name: n, reason: 'not needed by winws' })
    }
  }

  const destBin = destBinDir(destRoot)
  const prevByName = new Map((previous?.files ?? []).map((f) => [f.name.toLowerCase(), f]))
  const files: ImportFilePlan[] = []
  for (const c of [...chosen.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(binDir, c.name)
    const version = c.role === 'hostlist' ? null : await deps.fileVersion(full)
    let state: PlanFileState = 'new'
    const existing = path.join(destBin, c.name)
    if (fs.existsSync(existing)) {
      const existingSha = sha256Buffer(fs.readFileSync(existing))
      if (existingSha === c.sha256) state = 'same'
      else if (c.role === 'hostlist') {
        const prev = prevByName.get(c.name.toLowerCase())
        state = prev && prev.sha256 === existingSha ? 'different' : 'kept-edited'
      } else state = 'different'
    }
    files.push({ name: c.name, role: c.role, sizeBytes: c.buf.length, sha256: c.sha256, version, why: c.why, state })
    if (c.name.toLowerCase() === 'winws.exe') versions.winws = version
    if (c.name.toLowerCase() === 'windivert.dll') versions.windivert = version
  }

  const upToDate = problems.length === 0 && previous !== null && files.length > 0 && files.every((f) => f.state === 'same' || f.state === 'kept-edited')
  return { sourceDir, destDir: destRoot, at: empty.at, files, skipped, problems, versions, upToDate }
}

function removeTree(p: string): void {
  fs.rmSync(p, { recursive: true, force: true })
}

/**
 * Copy the confirmed files into the app's folder. `confirmed` is what the
 * owner saw; a file whose hash is different now is refused.
 */
export async function importBundle(
  args: { sourceDir: string; destRoot: string; confirmed: readonly ConfirmedFile[]; previous: BundleRecord | null },
  deps: BundleDeps
): Promise<ImportResult> {
  const plan = await planImport(args.sourceDir, args.destRoot, args.previous, deps)
  if (plan.problems.length > 0) throw new ImportRefusedError(plan.problems.join(' '))

  const confirmed = new Map(args.confirmed.map((c) => [c.name.toLowerCase(), c.sha256.toLowerCase()]))
  for (const f of plan.files) {
    const seen = confirmed.get(f.name.toLowerCase())
    if (seen === undefined) throw new ImportRefusedError(`${f.name} was not in the list you confirmed. Nothing was copied; review the list again.`)
    if (seen !== f.sha256) {
      throw new ImportRefusedError(
        `${f.name} is different now from the file you confirmed (confirmed ${seen.slice(0, 12)}..., now ${f.sha256.slice(0, 12)}...). Nothing was copied; review the list again.`
      )
    }
  }
  const planned = new Set(plan.files.map((f) => f.name.toLowerCase()))
  for (const name of confirmed.keys()) {
    if (!planned.has(name)) throw new ImportRefusedError(`${name} was confirmed but is no longer part of the import. Nothing was copied; review the list again.`)
  }

  const keptLists = plan.files.filter((f) => f.state === 'kept-edited').map((f) => f.name)
  if (plan.upToDate && args.previous) {
    return { changed: false, record: args.previous, keptLists, next: 'Everything is already identical to the app\'s copy. Nothing was changed.' }
  }

  const copy = deps.copyFile ?? ((from: string, to: string): void => fs.copyFileSync(from, to))
  const destBin = destBinDir(args.destRoot)
  const nonce = deps.nonce()
  const staging = path.join(args.destRoot, `.staging-${nonce}`)
  const stagingBin = path.join(staging, BIN_SUBDIR)
  const oldBin = path.join(args.destRoot, `.old-${nonce}`)
  const srcBin = findSourceBinDir(args.sourceDir) as string // planImport found it
  let swapped = false
  try {
    fs.mkdirSync(stagingBin, { recursive: true })
    for (const f of plan.files) {
      const from = f.state === 'kept-edited' ? path.join(destBin, f.name) : path.join(srcBin, f.name)
      const to = path.join(stagingBin, f.name)
      copy(from, to)
      const got = sha256Buffer(fs.readFileSync(to))
      const want = f.state === 'kept-edited' ? sha256Buffer(fs.readFileSync(from)) : f.sha256
      if (got !== want) throw new ImportRefusedError(`${f.name} was damaged while copying (hash after copy does not match). Nothing was changed.`)
    }
    fs.mkdirSync(args.destRoot, { recursive: true })
    fs.writeFileSync(path.join(args.destRoot, 'NOTICE.txt'), ZAPRET_NOTICE, 'utf8')
    fs.mkdirSync(path.dirname(destBin), { recursive: true })
    const hadOld = fs.existsSync(destBin)
    try {
      if (hadOld) fs.renameSync(destBin, oldBin)
      fs.renameSync(stagingBin, destBin)
    } catch (err) {
      if (hadOld && !fs.existsSync(destBin) && fs.existsSync(oldBin)) fs.renameSync(oldBin, destBin) // put the previous copy back
      throw new ImportRefusedError(
        `Could not put the new files in place (${(err as Error).message}). The previous copy was left as it was. If the bypass is running from the app's copy, stop it first.`
      )
    }
    swapped = true
  } finally {
    removeTree(staging)
    if (swapped) removeTree(oldBin)
  }

  const prevByName = new Map((args.previous?.files ?? []).map((f) => [f.name.toLowerCase(), f]))
  const files: BundleFileRecord[] = plan.files.map((f) => {
    if (f.state === 'kept-edited') {
      const prev = prevByName.get(f.name.toLowerCase())
      if (prev) return prev
    }
    return { name: f.name, role: f.role, sizeBytes: f.sizeBytes, sha256: f.sha256, version: f.version }
  })
  const record: BundleRecord = { importedAt: deps.now().toISOString(), sourceDir: args.sourceDir, destDir: args.destRoot, files, versions: plan.versions }
  return {
    changed: true,
    record,
    keptLists,
    next: 'The files are copied. Run "Set up admin helper" once more (Settings) so the helper pins the app\'s copy of winws.exe.'
  }
}

/** Re-hash the app's copy against what was recorded at import. Program, library and driver files must match; lists may be edited. */
export function verifyBundle(record: BundleRecord, destRoot: string, now: () => Date = () => new Date()): VerifyReport {
  const items = record.files.map((f) => {
    const full = path.join(destBinDir(destRoot), f.name)
    if (!fs.existsSync(full)) return { name: f.name, role: f.role, state: 'missing' as const, expectedSha256: f.sha256, actualSha256: null }
    const actual = sha256Buffer(fs.readFileSync(full))
    const state = f.role === 'hostlist' || actual === f.sha256 ? ('ok' as const) : ('changed' as const)
    return { name: f.name, role: f.role, state, expectedSha256: f.sha256, actualSha256: actual }
  })
  return { at: now().toISOString(), ok: items.every((i) => i.state === 'ok'), items }
}

/** Read a file's version with Windows' own metadata reader (read-only). */
export async function powershellFileVersion(file: string): Promise<string | null> {
  const script = `(Get-Item -LiteralPath ${psQuote(file)}).VersionInfo | Select-Object FileVersion,ProductVersion | ConvertTo-Json -Compress`
  const out = (await runPowerShell(script)).trim()
  if (out === '') return null
  const parsed = JSON.parse(out) as { FileVersion?: unknown; ProductVersion?: unknown }
  for (const v of [parsed.FileVersion, parsed.ProductVersion]) {
    if (typeof v === 'string' && v.trim() !== '' && v.length <= 100) return v.trim()
  }
  return null
}

export function winwsShaOf(record: BundleRecord | null): string | null {
  return record?.files.find((f) => f.name.toLowerCase() === 'winws.exe')?.sha256 ?? null
}
