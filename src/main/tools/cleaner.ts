/**
 * The disk cleaner: a FIXED list of known junk locations, a read-only scan,
 * and a deletion that only ever touches files the scan found, re-checked one
 * by one against the allow-list right before each delete.
 *
 * Never touched, by construction: the registry, system folders outside the
 * list, Program Files, documents, downloads, desktop, cookies, history and
 * logins of any browser (only the cache folders are listed).
 */
import fs from 'node:fs'
import path from 'node:path'
import type { CleanCategory, CleanCategoryId, CleanFileList, CleanFileRow, CleanMode, CleanResult, CleanSkipped } from '../../shared/tools'
import { AllowList, PathRefusedError, foldAscii, type AllowedRoot, type RealPathFn } from './allowlist'
import { isSkippable, mapLimit, realIo, throwIfAborted, type WalkIo } from './walk'

const win = path.win32
const DAY_MS = 24 * 60 * 60 * 1000
/** Files of this size or more are deleted for good instead of going through the Recycle Bin. */
export const TRASH_LIMIT_BYTES = 2 * 1024 * 1024 * 1024
/** How many files a delete-for-good run removes at the same time. */
export const DELETE_CONCURRENCY = 16
/** Recycle Bin moves go through the shell one at a time per worker; more at once only queues in Explorer. */
export const RECYCLE_CONCURRENCY = 4
/** One category lists at most this many files; the rest are counted as "not listed" and never deleted. */
export const MAX_FILES_PER_CATEGORY = 250_000
const SKIPPED_REPORT_LIMIT = 200

export interface CleanerEnv {
  tempDir: string
  localAppData: string
  appData: string
  programData: string
  systemRoot: string
}

type RootSpec =
  | { kind: 'dir'; dir: string; namePattern?: RegExp }
  | { kind: 'profiles'; base: string; profilePattern: RegExp; subdirs: readonly string[] }

interface CategorySpec {
  id: CleanCategoryId
  label: string
  description: string
  note: string | null
  access: 'user' | 'needs-admin'
  selectedByDefault: boolean
  /**
   * What the confirmation preselects. Regenerable junk (temp files, caches, crash dumps, shader caches) is
   * deleted for good: the Recycle Bin would be slow and fill up with files nobody wants back. Something that
   * is not clearly regenerable junk recommends the Recycle Bin.
   */
  recommendedMode: CleanMode
  roots: RootSpec[]
  /** Splits one folder between two categories by age. */
  age?: 'old' | 'recent'
}

export const TEMP_OLD_DAYS = 7

export function categorySpecs(env: CleanerEnv): CategorySpec[] {
  const L = env.localAppData
  const chromiumProfiles = (base: string): RootSpec => ({
    kind: 'profiles',
    base,
    profilePattern: /^(Default|Profile \d{1,3})$/,
    subdirs: ['Cache', 'Code Cache', 'GPUCache']
  })
  return [
    {
      id: 'user-temp-old',
      label: 'Temp files older than 7 days',
      description: 'Files in your Temp folder that have not been changed for a week. Apps and installers leave these behind.',
      note: 'Files that are in use are skipped.',
      access: 'user',
      selectedByDefault: true,
      recommendedMode: 'delete',
      roots: [{ kind: 'dir', dir: env.tempDir }],
      age: 'old'
    },
    {
      id: 'user-temp-recent',
      label: 'Temp files from the last 7 days',
      description: 'Newer files in your Temp folder. Running apps may still need them.',
      note: 'Not selected by default: an app that is open may be using these.',
      access: 'user',
      selectedByDefault: false,
      recommendedMode: 'delete',
      roots: [{ kind: 'dir', dir: env.tempDir }],
      age: 'recent'
    },
    {
      id: 'windows-temp',
      label: 'Windows Temp',
      description: 'C:\\Windows\\Temp. Listed for size only.',
      note: 'Needs administrator rights: this page cannot clean it.',
      access: 'needs-admin',
      selectedByDefault: false,
      recommendedMode: 'delete',
      roots: [{ kind: 'dir', dir: win.join(env.systemRoot, 'Temp') }]
    },
    {
      id: 'inet-cache',
      label: 'Internet cache (Windows)',
      description: 'The Windows internet cache used by older apps and the system web components.',
      note: null,
      access: 'user',
      selectedByDefault: false,
      recommendedMode: 'delete',
      roots: [{ kind: 'dir', dir: win.join(L, 'Microsoft', 'Windows', 'INetCache') }]
    },
    {
      id: 'thumbnails',
      label: 'Explorer thumbnail cache',
      description: 'The thumbnail and icon cache files Explorer keeps (thumbcache_*.db). Windows rebuilds them when you open a folder.',
      note: 'Explorer keeps these open, so most are skipped while it runs.',
      access: 'user',
      selectedByDefault: false,
      recommendedMode: 'delete',
      roots: [{ kind: 'dir', dir: win.join(L, 'Microsoft', 'Windows', 'Explorer'), namePattern: /^(thumbcache|iconcache)_.+\.db$/i }]
    },
    {
      id: 'wer-user',
      label: 'Error reports (your account)',
      description: 'Windows Error Reporting reports of crashed apps, kept for your account.',
      note: null,
      access: 'user',
      selectedByDefault: false,
      recommendedMode: 'recycle',
      roots: [{ kind: 'dir', dir: win.join(L, 'Microsoft', 'Windows', 'WER') }]
    },
    {
      id: 'wer-system',
      label: 'Error reports (system)',
      description: 'Windows Error Reporting reports kept for the whole PC. Listed for size only.',
      note: 'Needs administrator rights: this page cannot clean it.',
      access: 'needs-admin',
      selectedByDefault: false,
      recommendedMode: 'delete',
      roots: [{ kind: 'dir', dir: win.join(env.programData, 'Microsoft', 'Windows', 'WER') }]
    },
    {
      id: 'crash-dumps',
      label: 'Crash dumps',
      description: 'Memory dumps written when an app of yours crashed (%LOCALAPPDATA%\\CrashDumps).',
      note: 'Keep them if you are sending a crash report to a developer.',
      access: 'user',
      selectedByDefault: false,
      recommendedMode: 'delete',
      roots: [{ kind: 'dir', dir: win.join(L, 'CrashDumps') }]
    },
    {
      id: 'shader-d3d',
      label: 'DirectX shader cache',
      description: 'Compiled shaders DirectX keeps so games load faster (D3DSCache).',
      note: 'Rebuilt when games start. The first launch of a game can stutter more while it rebuilds.',
      access: 'user',
      selectedByDefault: false,
      recommendedMode: 'delete',
      roots: [{ kind: 'dir', dir: win.join(L, 'D3DSCache') }]
    },
    {
      id: 'shader-nvidia',
      label: 'NVIDIA shader cache',
      description: 'Compiled shaders the NVIDIA driver keeps (DXCache, GLCache).',
      note: 'Rebuilt when games start. The first launch of a game can stutter more while it rebuilds.',
      access: 'user',
      selectedByDefault: false,
      recommendedMode: 'delete',
      roots: [
        { kind: 'dir', dir: win.join(L, 'NVIDIA', 'DXCache') },
        { kind: 'dir', dir: win.join(L, 'NVIDIA', 'GLCache') }
      ]
    },
    {
      id: 'shader-amd',
      label: 'AMD shader cache',
      description: 'Compiled shaders the AMD driver keeps (DxCache, DxcCache, GLCache, VkCache).',
      note: 'Rebuilt when games start. The first launch of a game can stutter more while it rebuilds.',
      access: 'user',
      selectedByDefault: false,
      recommendedMode: 'delete',
      roots: ['DxCache', 'DxcCache', 'GLCache', 'VkCache'].map((d): RootSpec => ({ kind: 'dir', dir: win.join(L, 'AMD', d) }))
    },
    {
      id: 'browser-chrome',
      label: 'Chrome cache',
      description: 'Only the Cache, Code Cache and GPUCache folders of each Chrome profile. Cookies, history and saved logins are never read.',
      note: 'Close Chrome first. Pages load slower once while the cache refills.',
      access: 'user',
      selectedByDefault: false,
      recommendedMode: 'delete',
      roots: [chromiumProfiles(win.join(L, 'Google', 'Chrome', 'User Data'))]
    },
    {
      id: 'browser-edge',
      label: 'Edge cache',
      description: 'Only the Cache, Code Cache and GPUCache folders of each Edge profile. Cookies, history and saved logins are never read.',
      note: 'Close Edge first. Pages load slower once while the cache refills.',
      access: 'user',
      selectedByDefault: false,
      recommendedMode: 'delete',
      roots: [chromiumProfiles(win.join(L, 'Microsoft', 'Edge', 'User Data'))]
    },
    {
      id: 'browser-firefox',
      label: 'Firefox cache',
      description: 'Only the cache2 folder of each Firefox profile. Cookies, history and saved logins are never read.',
      note: 'Close Firefox first. Pages load slower once while the cache refills.',
      access: 'user',
      selectedByDefault: false,
      recommendedMode: 'delete',
      roots: [{ kind: 'profiles', base: win.join(L, 'Mozilla', 'Firefox', 'Profiles'), profilePattern: /^[A-Za-z0-9._-]{1,80}$/, subdirs: ['cache2'] }]
    },
    {
      id: 'windows-update',
      label: 'Windows Update download cache',
      description: 'C:\\Windows\\SoftwareDistribution\\Download. Listed for size only.',
      note: 'Needs administrator rights: this page cannot clean it.',
      access: 'needs-admin',
      selectedByDefault: false,
      recommendedMode: 'delete',
      roots: [{ kind: 'dir', dir: win.join(env.systemRoot, 'SoftwareDistribution', 'Download') }]
    }
  ]
}

export interface ScanFile {
  path: string
  size: number
  mtimeMs: number
}

export interface CleanScan {
  categories: CleanCategory[]
  files: Map<CleanCategoryId, ScanFile[]>
  allow: AllowList
}

export interface ScanOptions {
  env: CleanerEnv
  now: number
  /** Folders (e.g. this app's own data folder) that are never listed, even when they sit inside Temp. */
  excluded: readonly string[]
  io?: WalkIo
  realpath?: (p: string) => Promise<string>
  signal?: AbortSignal
  onProgress?: (done: number, bytes: number, label: string) => void
}

interface ResolvedSpec {
  spec: CategorySpec
  roots: AllowedRoot[]
  problem: string | null
}

const realRealpath = (p: string): Promise<string> => fs.promises.realpath(p)

async function resolveRoots(spec: CategorySpec, io: WalkIo, realpath: (p: string) => Promise<string>): Promise<ResolvedSpec> {
  const roots: AllowedRoot[] = []
  const problems: string[] = []
  const addDir = async (dir: string, namePattern?: RegExp): Promise<void> => {
    let real: string
    try {
      real = await realpath(dir)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return // not present on this PC
      if (isSkippable(err)) {
        problems.push(`${dir} could not be read (${(err as NodeJS.ErrnoException).code})`)
        return
      }
      throw err
    }
    roots.push(namePattern ? { id: spec.id, path: real, namePattern } : { id: spec.id, path: real })
  }
  for (const r of spec.roots) {
    if (r.kind === 'dir') {
      await addDir(r.dir, r.namePattern)
      continue
    }
    let entries
    try {
      entries = await io.readdir(r.base)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
      if (isSkippable(err)) {
        problems.push(`${r.base} could not be read (${(err as NodeJS.ErrnoException).code})`)
        continue
      }
      throw err
    }
    for (const e of entries) {
      if (!e.isDirectory || e.isLink || !r.profilePattern.test(e.name)) continue
      for (const sub of r.subdirs) await addDir(win.join(r.base, e.name, sub))
    }
  }
  // A root that fails the sanity check is dropped and reported; it is never scanned.
  const sane: AllowedRoot[] = []
  for (const root of roots) {
    try {
      new AllowList([root])
      sane.push(root)
    } catch (err) {
      if (!(err instanceof PathRefusedError)) throw err
      problems.push(err.message)
    }
  }
  return { spec, roots: sane, problem: problems.length > 0 ? problems.join('; ') : null }
}

export async function scanCategories(opts: ScanOptions): Promise<CleanScan> {
  const io = opts.io ?? realIo
  const realpath = opts.realpath ?? realRealpath
  const specs = categorySpecs(opts.env)
  const resolved: ResolvedSpec[] = []
  for (const s of specs) resolved.push(await resolveRoots(s, io, realpath))

  const allowRoots = resolved.flatMap((r) => r.roots)
  const allow = new AllowList(allowRoots)
  const excluded = opts.excluded.map((e) => foldAscii(e.replace(/\//g, '\\').replace(/\\+$/, '')))
  const isExcluded = (p: string): boolean => {
    const f = foldAscii(p)
    return excluded.some((e) => f === e || f.startsWith(e + '\\'))
  }
  const cutoff = opts.now - TEMP_OLD_DAYS * DAY_MS

  const files = new Map<CleanCategoryId, ScanFile[]>()
  const unreadable = new Map<CleanCategoryId, number>()
  const notListed = new Map<CleanCategoryId, number>()
  for (const r of resolved) {
    files.set(r.spec.id, [])
    unreadable.set(r.spec.id, 0)
    notListed.set(r.spec.id, 0)
  }

  // Specs that cover the same folders are walked once (the two Temp age bins).
  const groups = new Map<string, ResolvedSpec[]>()
  for (const r of resolved) {
    const key = r.roots.map((x) => `${foldAscii(x.path)}|${x.namePattern?.source ?? ''}`).join('\n')
    if (key === '') continue
    groups.set(key, [...(groups.get(key) ?? []), r])
  }

  let done = 0
  let bytes = 0
  for (const members of groups.values()) {
    const first = members[0]
    if (!first) continue
    for (const root of first.roots) {
      const flat = root.namePattern !== undefined
      const stack: string[] = [root.path]
      while (stack.length > 0) {
        throwIfAborted(opts.signal)
        const dir = stack.pop() as string
        let entries
        try {
          entries = await io.readdir(dir)
        } catch (err) {
          if (!isSkippable(err)) throw err
          for (const m of members) unreadable.set(m.spec.id, (unreadable.get(m.spec.id) ?? 0) + 1)
          continue
        }
        const candidates: string[] = []
        for (const e of entries) {
          const full = win.join(dir, e.name)
          if (isExcluded(full) || e.isLink) continue
          if (e.isDirectory) {
            if (!flat) stack.push(full)
          } else if (e.isFile) {
            candidates.push(full)
          }
        }
        const stats = await mapLimit(candidates, 32, async (p) => {
          try {
            return await io.lstat(p)
          } catch (err) {
            if (isSkippable(err)) return null
            throw err
          }
        })
        candidates.forEach((p, i) => {
          const st = stats[i]
          if (!st || !st.isFile || st.isLink) return
          if (!allow.match(p)) return // defence in depth: only what the allow-list names
          for (const m of members) {
            if (m.spec.age === 'old' && !(st.mtimeMs < cutoff)) continue
            if (m.spec.age === 'recent' && st.mtimeMs < cutoff) continue
            const list = files.get(m.spec.id) as ScanFile[]
            if (list.length >= MAX_FILES_PER_CATEGORY) {
              notListed.set(m.spec.id, (notListed.get(m.spec.id) ?? 0) + 1)
            } else {
              list.push({ path: p, size: st.size, mtimeMs: st.mtimeMs })
            }
          }
          done++
          bytes += st.size
        })
        opts.onProgress?.(done, bytes, dir)
      }
    }
  }

  const categories: CleanCategory[] = resolved.map((r) => {
    const list = files.get(r.spec.id) as ScanFile[]
    return {
      id: r.spec.id,
      label: r.spec.label,
      description: r.spec.description,
      note: r.spec.note,
      access: r.spec.access,
      selectedByDefault: r.spec.selectedByDefault && r.spec.access === 'user',
      recommendedMode: r.spec.recommendedMode,
      fileCount: list.length,
      bytes: list.reduce((s, f) => s + f.size, 0),
      permanentCount: list.filter((f) => f.size >= TRASH_LIMIT_BYTES).length,
      permanentBytes: list.filter((f) => f.size >= TRASH_LIMIT_BYTES).reduce((s, f) => s + f.size, 0),
      unreadable:unreadable.get(r.spec.id) ?? 0,
      notListed: notListed.get(r.spec.id) ?? 0,
      roots: r.roots.map((x) => x.path),
      problem: r.problem
    }
  })
  return { categories, files, allow }
}

export function listFiles(scan: CleanScan, id: CleanCategoryId, limit: number): CleanFileList {
  const all = scan.files.get(id)
  if (!all) throw new Error(`unknown category ${id}`)
  const top: CleanFileRow[] = [...all].sort((a, b) => b.size - a.size).slice(0, limit)
  return { categoryId: id, total: all.length, files: top }
}

/** The exact count and size a confirmation dialog must state for these categories. */
export function selectionTotals(scan: CleanScan, ids: readonly CleanCategoryId[]): { count: number; bytes: number; permanentCount: number; permanentBytes: number } {
  let count = 0
  let bytes = 0
  let permanentCount = 0
  let permanentBytes = 0
  for (const id of ids) {
    const cat = scan.categories.find((c) => c.id === id)
    if (!cat) throw new Error(`unknown category ${id}`)
    if (cat.access !== 'user') throw new Error(`"${cat.label}" needs administrator rights and cannot be cleaned from here`)
    for (const f of scan.files.get(id) ?? []) {
      count++
      bytes += f.size
      if (f.size >= TRASH_LIMIT_BYTES) {
        permanentCount++
        permanentBytes += f.size
      }
    }
  }
  return { count, bytes, permanentCount, permanentBytes }
}

export interface RunDeps {
  /** How the files are removed: for good (unlink) or through the Recycle Bin (trash). */
  mode: CleanMode
  /** Move to the Recycle Bin. Rejects when Windows will not. Only used in 'recycle' mode. */
  trash: (p: string) => Promise<void>
  /** Permanent delete: every file in 'delete' mode, files of 2 GB or more and refused small files in 'recycle' mode. */
  unlink: (p: string) => Promise<void>
  lstat: (p: string) => Promise<{ size: number; isFile: boolean; isLink: boolean }>
  realpath: RealPathFn
  /** Aborting stops the run between files; what was removed so far is still reported. */
  signal?: AbortSignal
  /** Files removed at the same time; defaults to DELETE_CONCURRENCY or RECYCLE_CONCURRENCY by mode. */
  concurrency?: number
  /** Called once, before the first file, with how many files (after removing duplicates) and bytes the run covers. */
  onStart?: (total: number, totalBytes: number) => void
  /** done = files removed or skipped so far, bytes = bytes removed so far, label = the file just handled. */
  onProgress?: (done: number, bytes: number, label: string) => void
}

/**
 * Delete the listed files of the chosen categories. Each file is re-verified
 * (allow-list, real path, still a plain file) right before it is touched.
 * Failures never stop the run: they are collected and reported.
 * Cancelling (the abort signal) stops between files: no file is half-removed,
 * the files not reached are counted in leftCount and nothing throws.
 */
export async function runClean(scan: CleanScan, ids: readonly CleanCategoryId[], deps: RunDeps): Promise<CleanResult> {
  selectionTotals(scan, ids) // throws for unknown or admin-only categories
  const work: ScanFile[] = []
  const seen = new Set<string>()
  for (const id of ids) {
    for (const f of scan.files.get(id) ?? []) {
      const key = foldAscii(f.path)
      if (seen.has(key)) continue
      seen.add(key)
      work.push(f)
    }
  }
  const skipped: CleanSkipped[] = []
  let skippedCount = 0
  let removedCount = 0
  let removedBytes = 0
  let trashedCount = 0
  let permanentCount = 0
  let fallbackCount = 0
  const skip = (p: string, reason: string): void => {
    skippedCount++
    if (skipped.length < SKIPPED_REPORT_LIMIT) skipped.push({ path: p, reason })
    deps.onProgress?.(removedCount + skippedCount, removedBytes, p)
  }
  deps.onStart?.(work.length, work.reduce((s, f) => s + f.size, 0))

  const limit = deps.concurrency ?? (deps.mode === 'delete' ? DELETE_CONCURRENCY : RECYCLE_CONCURRENCY)
  await mapLimit(work, limit, async (f) => {
    // Checked before anything is done to the file: a file is either handled completely or not touched.
    if (deps.signal?.aborted) return
    let st
    try {
      st = await deps.lstat(f.path)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        skip(f.path, 'it was already gone')
        return
      }
      if (isSkippable(err)) {
        skip(f.path, `Windows would not let us look at it (${(err as NodeJS.ErrnoException).code})`)
        return
      }
      throw err
    }
    try {
      scan.allow.verify(f.path, deps.realpath)
    } catch (err) {
      if (err instanceof PathRefusedError) {
        skip(f.path, err.message)
        return
      }
      throw err
    }
    if (!st.isFile || st.isLink) {
      skip(f.path, 'it is no longer a plain file')
      return
    }
    let permanent = deps.mode === 'delete' || st.size >= TRASH_LIMIT_BYTES
    let fellBack = false
    try {
      if (permanent) await deps.unlink(f.path)
      else {
        try {
          await deps.trash(f.path)
        } catch (trashErr) {
          // Windows would not move a small file to the Recycle Bin: the owner chose a permanent delete for that case.
          // A file that is in use fails here too and is reported as skipped below.
          await deps.unlink(f.path)
          permanent = true
          fellBack = true
          void trashErr
        }
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      const why = code === 'EBUSY' || code === 'EPERM' || code === 'EACCES' ? 'in use or not permitted' : 'Windows would not remove it (it may be in use)'
      skip(f.path, `${why}: ${(err as Error).message}`)
      return
    }
    removedCount++
    removedBytes += st.size
    if (permanent) permanentCount++
    else trashedCount++
    if (fellBack) fallbackCount++
    deps.onProgress?.(removedCount + skippedCount, removedBytes, f.path)
  })
  const leftCount = work.length - removedCount - skippedCount
  return {
    at: Date.now(),
    mode: deps.mode,
    cancelled: leftCount > 0,
    leftCount,
    removedCount,
    removedBytes,
    trashedCount,
    permanentCount,
    fallbackCount,
    skippedCount,
    directInSafeMode: false,
    skipped
  }
}
