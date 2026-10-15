/**
 * The deterministic "storage facts": every number the storage chat may ever quote comes from here,
 * computed from the Space viewer's scan tree and nothing else. No model, no disk access, no clock:
 * the caller passes the tree, the environment folders, the game folders and the cleaner's last scan.
 *
 * This file imports nothing that can write, delete or move (a test checks the imports).
 */
import { createHash } from 'node:crypto'
import {
  MAX_GAMES,
  MAX_ROWS,
  type CategoryId,
  type CategoryKind,
  type CleanerCandidate,
  type HistoryRecord,
  type StorageCategory,
  type StorageChange,
  type StorageChanges,
  type StorageFacts,
  type StorageFileItem,
  type StorageItem
} from '../../shared/storage-chat'
import { FILE_TYPE_IDS, type CleanScanResult, type FileTypeId, type LargestFile, type SpaceDrive, type SpaceSummary, type SpaceView } from '../../shared/tools'
import { foldAscii, strictNormalize } from '../tools/allowlist'

/** The part of the Space viewer's tree this file needs. SpaceTree satisfies it. */
export interface FactsTree {
  readonly rootPath: string
  summary(): SpaceSummary
  view(id: number): SpaceView
  largest(): LargestFile[]
  findByPath(p: string): number | null
}

export interface FactsEnv {
  userProfile: string | null
  systemRoot: string | null
  programFiles: string | null
  programFilesX86: string | null
  programData: string | null
  localAppData: string | null
  appData: string | null
}

export interface FactsInput {
  tree: FactsTree
  env: FactsEnv
  drive: SpaceDrive | null
  gameFolders: readonly string[]
  cleaner: CleanScanResult | null
  scannedAt: number
  /** Earlier scans of the same root, oldest first, NOT including this one. */
  previous: readonly HistoryRecord[]
}

const win32join = (a: string, ...rest: string[]): string => [a.replace(/[\\/]+$/, ''), ...rest].join('\\')
const baseName = (p: string): string => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? p

const CATEGORY_LABEL: Record<CategoryId, string> = {
  windows: 'Windows',
  'program-files': 'Program Files',
  'program-data': 'ProgramData',
  'user-profile': 'Your user folder',
  'system-files': 'Hibernation, page and swap files',
  other: 'Everything else',
  games: 'Games',
  winsxs: 'Windows component store (WinSxS)',
  documents: 'Documents',
  downloads: 'Downloads',
  pictures: 'Pictures',
  videos: 'Videos',
  music: 'Music',
  desktop: 'Desktop',
  'appdata-local': 'AppData\\Local',
  'appdata-roaming': 'AppData\\Roaming',
  'appdata-locallow': 'AppData\\LocalLow',
  caches: 'Caches and temporary files',
  'installers-archives': 'Archives and disc images',
  'recycle-bin': 'Recycle Bin'
}
export const categoryLabel = (id: CategoryId): string => CATEGORY_LABEL[id]

/** Where caches and temporary files live, relative to a base folder. */
const LOCAL_CACHES: readonly { rel: string; label: string }[] = [
  { rel: 'Temp', label: 'User temporary files' },
  { rel: 'D3DSCache', label: 'DirectX shader cache' },
  { rel: 'NVIDIA\\DXCache', label: 'NVIDIA DirectX shader cache' },
  { rel: 'NVIDIA\\GLCache', label: 'NVIDIA OpenGL shader cache' },
  { rel: 'AMD\\DxCache', label: 'AMD shader cache' },
  { rel: 'CrashDumps', label: 'Crash dumps' },
  { rel: 'Microsoft\\Windows\\INetCache', label: 'Internet cache' },
  { rel: 'Microsoft\\Windows\\Explorer', label: 'Thumbnail cache' },
  { rel: 'Google\\Chrome\\User Data\\Default\\Cache', label: 'Chrome cache' },
  { rel: 'Microsoft\\Edge\\User Data\\Default\\Cache', label: 'Edge cache' }
]
const WINDOWS_CACHES: readonly { rel: string; label: string }[] = [
  { rel: 'Temp', label: 'Windows temporary files' },
  { rel: 'SoftwareDistribution\\Download', label: 'Windows Update downloads' }
]
const SYSTEM_FILE_NAMES = ['hiberfil.sys', 'pagefile.sys', 'swapfile.sys']
/** Extensions that look like something that was downloaded to install from. */
const INSTALLER_EXT = new Set(['iso', 'img', 'zip', 'rar', '7z', 'msi', 'cab', 'vhd', 'vhdx', 'wim', 'esd', 'tgz', 'gz', 'exe'])

/** "C:\" for a whole drive, otherwise a short hash (a folder's path can hold a person's name). */
export function rootKeyFor(rootPath: string): { key: string; label: string } {
  const p = strictNormalize(rootPath)
  if (/^[A-Za-z]:\\$/.test(p)) return { key: p.toUpperCase(), label: p.toUpperCase() }
  const hash = createHash('sha256').update(foldAscii(p)).digest('hex').slice(0, 10)
  return { key: `h:${hash}`, label: 'A folder scan' }
}

function categoryKind(id: CategoryId): CategoryKind {
  if (['windows', 'program-files', 'program-data', 'user-profile', 'system-files', 'other'].includes(id)) return 'top'
  if (id === 'games' || id === 'caches' || id === 'installers-archives' || id === 'recycle-bin') return 'overlap'
  return 'inside'
}

interface Folder {
  id: number
  bytes: number
  files: number
}

export function buildStorageFacts(input: FactsInput): StorageFacts {
  const { tree, env } = input
  const summary = tree.summary()
  const rootView = tree.view(summary.rootId)
  const totalBytes = summary.root.size

  const folder = (p: string | null): Folder | null => {
    if (!p) return null
    let id: number | null
    try {
      id = tree.findByPath(p)
    } catch {
      return null // an environment value that is not a plain drive path is simply not in the scan
    }
    if (id === null) return null
    const n = tree.view(id).node
    return { id, bytes: n.size, files: n.files }
  }
  const dirItems = (id: number, n: number): StorageItem[] =>
    tree
      .view(id)
      .children.filter((c) => c.kind === 'dir' || c.kind === 'unreadable')
      .slice(0, n)
      .map((c) => ({ name: c.name, path: c.path, bytes: c.size, nodeId: c.id }))

  const categories: StorageCategory[] = []
  const put = (id: CategoryId, bytes: number, files: number | null, found: boolean, note: string | null = null): void => {
    categories.push({ id, label: CATEGORY_LABEL[id], kind: categoryKind(id), bytes, files, found, note })
  }
  const putFolder = (id: CategoryId, f: Folder | null, note: string | null = null): void => put(id, f?.bytes ?? 0, f?.files ?? null, f !== null, note)

  // top-level buckets
  const windows = folder(env.systemRoot)
  const pf = folder(env.programFiles)
  const pf86 = folder(env.programFilesX86)
  const pd = folder(env.programData)
  const profile = folder(env.userProfile)
  putFolder('windows', windows)
  put('program-files', (pf?.bytes ?? 0) + (pf86?.bytes ?? 0), pf || pf86 ? (pf?.files ?? 0) + (pf86?.files ?? 0) : null, pf !== null || pf86 !== null, 'Program Files and Program Files (x86) together.')
  putFolder('program-data', pd)
  putFolder('user-profile', profile)

  // root-level hibernation, page and swap files
  const systemFiles = rootView.children.filter((c) => c.kind === 'file' && SYSTEM_FILE_NAMES.includes(c.name.toLowerCase())).map((c) => ({ name: c.name, bytes: c.size }))
  const sysBytes = systemFiles.reduce((s, f) => s + f.bytes, 0)
  put('system-files', sysBytes, systemFiles.length, systemFiles.length > 0, systemFiles.length > 0 ? null : 'Not found in this scan (not on this drive, or Windows would not list them).')
  const topSum = categories.filter((c) => c.kind === 'top').reduce((s, c) => s + c.bytes, 0)
  put('other', Math.max(0, totalBytes - topSum), null, true, 'What is left of the scanned total after the buckets above.')

  // inside the buckets
  const winsxs = windows ? folder(win32join(env.systemRoot as string, 'WinSxS')) : null
  putFolder('winsxs', winsxs, winsxs ? 'Hard-linked files are counted once per name here, so this looks bigger than the space it really takes.' : 'Not readable in this scan (it normally needs administrator rights).')
  const userSub = (name: string): Folder | null => (env.userProfile ? folder(win32join(env.userProfile, name)) : null)
  putFolder('documents', userSub('Documents'))
  putFolder('downloads', userSub('Downloads'))
  putFolder('pictures', userSub('Pictures'))
  putFolder('videos', userSub('Videos'))
  putFolder('music', userSub('Music'))
  putFolder('desktop', userSub('Desktop'))
  const localBase = env.localAppData ?? (env.userProfile ? win32join(env.userProfile, 'AppData', 'Local') : null)
  const roamingBase = env.appData ?? (env.userProfile ? win32join(env.userProfile, 'AppData', 'Roaming') : null)
  const lowBase = env.userProfile ? win32join(env.userProfile, 'AppData', 'LocalLow') : null
  const local = folder(localBase)
  const roaming = folder(roamingBase)
  const low = folder(lowBase)
  putFolder('appdata-local', local)
  putFolder('appdata-roaming', roaming)
  putFolder('appdata-locallow', low)

  // caches
  const caches: StorageItem[] = []
  const addCache = (base: string | null, defs: readonly { rel: string; label: string }[]): void => {
    if (!base) return
    for (const d of defs) {
      const f = folder(win32join(base, d.rel))
      if (f && f.bytes > 0) caches.push({ name: d.label, path: win32join(base, d.rel), bytes: f.bytes, nodeId: f.id })
    }
  }
  addCache(localBase, LOCAL_CACHES)
  addCache(env.systemRoot, WINDOWS_CACHES)
  caches.sort((a, b) => b.bytes - a.bytes)
  put('caches', caches.reduce((s, c) => s + c.bytes, 0), null, caches.length > 0, 'The usual cache and temporary folders found in this scan; the Disk cleaner lists what it may clear.')

  // games
  const roots = [...new Set(input.gameFolders.filter((g) => g !== ''))]
  const games: StorageItem[] = []
  const seen: string[] = []
  for (const g of roots) {
    let norm: string
    try {
      norm = foldAscii(strictNormalize(g))
    } catch {
      continue // a game folder the app recorded in a form that is not a plain drive path
    }
    if (seen.some((s) => norm === s || norm.startsWith(s + '\\'))) continue
    const f = folder(g)
    if (!f) continue
    seen.push(norm)
    games.push({ name: baseName(g), path: g, bytes: f.bytes, nodeId: f.id })
  }
  games.sort((a, b) => b.bytes - a.bytes)
  const gamesKept = games.slice(0, MAX_GAMES)
  put('games', games.reduce((s, g) => s + g.bytes, 0), null, games.length > 0, games.length > 0 ? 'Game folders the app knows about that are inside this scan; they overlap Program Files or other folders.' : 'No known game folder is inside this scan.')

  // file types
  const types = {} as Record<FileTypeId, number>
  for (const t of FILE_TYPE_IDS) types[t] = rootView.typeBytes[t]
  put('installers-archives', types.archive + types.disc, null, true, 'All archive and disc-image files in the scan; some are game data packages, not installers.')
  const rb = input.cleaner?.recycleBin
  put('recycle-bin', rb && rb.ok ? rb.bytes : 0, rb && rb.ok ? rb.items : null, !!rb && rb.ok, rb && rb.ok ? 'Read by the Disk cleaner scan.' : 'Run a Disk cleaner scan to read it.')

  const largest = tree.largest()
  const toFile = (f: LargestFile): StorageFileItem => ({ name: f.name, path: f.path, bytes: f.size, type: f.type })
  const largestFiles = largest.slice(0, 10).map(toFile)
  const installerFiles = largest
    .filter((f) => INSTALLER_EXT.has((f.name.split('.').pop() ?? '').toLowerCase()) && (f.type === 'archive' || f.type === 'disc' || f.type === 'program'))
    .slice(0, 10)
    .map(toFile)

  const candidates: CleanerCandidate[] = input.cleaner
    ? input.cleaner.categories
        .filter((c) => c.bytes > 0)
        .map((c) => ({ id: c.id, label: c.label, bytes: c.bytes, files: c.fileCount, access: c.access, note: c.note }))
        .sort((a, b) => b.bytes - a.bytes)
    : []

  const facts: StorageFacts = {
    rootPath: tree.rootPath,
    scannedAt: input.scannedAt,
    totalBytes,
    scannedFiles: summary.scannedFiles,
    scannedDirs: summary.scannedDirs,
    unreadableDirs: summary.unreadableDirs,
    skippedLinks: summary.skippedLinks,
    drive: input.drive ? { path: input.drive.path, totalBytes: input.drive.totalBytes, freeBytes: input.drive.freeBytes } : null,
    categories,
    games: gamesKept,
    topFolders: dirItems(summary.rootId, MAX_ROWS),
    appData: {
      local: local ? dirItems(local.id, MAX_ROWS) : [],
      roaming: roaming ? dirItems(roaming.id, MAX_ROWS) : [],
      localLow: low ? dirItems(low.id, MAX_ROWS) : []
    },
    caches,
    systemFiles,
    types,
    largestFiles,
    installerFiles,
    cleaner: { scanned: input.cleaner !== null, candidates, recycleBin: rb && rb.ok ? { bytes: rb.bytes, items: rb.items } : null },
    changes: null
  }
  const prev = input.previous[input.previous.length - 1]
  if (prev) facts.changes = diffAgainst(prev, toHistoryRecord(facts))
  return facts
}

/** The compact totals kept between scans: category and file-type bytes, no names, no paths. */
export function toHistoryRecord(f: StorageFacts): HistoryRecord {
  const key = rootKeyFor(f.rootPath)
  const categories: Record<string, number> = {}
  for (const c of f.categories) if (c.found || c.bytes > 0) categories[c.id] = Math.max(0, Math.round(c.bytes))
  const types: Record<string, number> = {}
  for (const t of FILE_TYPE_IDS) types[t] = Math.max(0, Math.round(f.types[t]))
  return {
    at: f.scannedAt,
    rootKey: key.key,
    rootLabel: key.label,
    totalBytes: Math.max(0, Math.round(f.totalBytes)),
    scannedFiles: f.scannedFiles,
    driveTotalBytes: f.drive ? Math.round(f.drive.totalBytes) : null,
    driveFreeBytes: f.drive ? Math.round(f.drive.freeBytes) : null,
    categories,
    types
  }
}

/** Changes of at least 1 MB, biggest first, at most MAX_ROWS of them. */
export function diffAgainst(prev: HistoryRecord, cur: HistoryRecord): StorageChanges {
  const items: StorageChange[] = []
  const add = (id: string, label: string, before: number, after: number): void => {
    const delta = after - before
    if (Math.abs(delta) >= 1024 * 1024) items.push({ id, label, before, after, delta })
  }
  for (const [id, after] of Object.entries(cur.categories)) {
    if (id in prev.categories) add(id, CATEGORY_LABEL[id as CategoryId] ?? id, prev.categories[id] as number, after)
  }
  for (const t of FILE_TYPE_IDS) {
    if (t in prev.types && t in cur.types) add(`type:${t}`, `${t} files`, prev.types[t] as number, cur.types[t] as number)
  }
  items.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
  return {
    previousAt: prev.at,
    totalDelta: cur.totalBytes - prev.totalBytes,
    freeDelta: cur.driveFreeBytes !== null && prev.driveFreeBytes !== null ? cur.driveFreeBytes - prev.driveFreeBytes : null,
    items: items.slice(0, MAX_ROWS)
  }
}
