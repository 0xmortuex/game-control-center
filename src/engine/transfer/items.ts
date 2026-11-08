// What the old PC can send: user folders (and custom folders), browser bookmark files, the
// installed-apps report, and the winget app list the new PC can reinstall from (winget.ts).
// Scanning measures sizes so the receiver can check its free space.
//
// Not transferred, on purpose:
// - Wi-Fi profiles: exporting them includes the network passwords; join the networks again instead.
// - Programs: see apps.ts and winget.ts (lists for reinstalling are sent instead).
// - App settings folders: the receiver only ever writes into the folder the user chose, never into
//   another app's AppData, and that guarantee is worth more than copying settings.
// - Links and junctions inside folders are skipped, not followed: they can loop or point at other
//   drives, and Documents holds legacy junctions ("My Music"...) that Windows itself denies.

import { lstat, readdir, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { appsReport, type InstalledApp } from './apps'
import type { SendItem, SourceFile } from './sender'
import { APP_LIST_PATH, serializeAppList, type AppList } from './winget'

export const KNOWN_FOLDERS = [
  { id: 'desktop', label: 'Desktop' },
  { id: 'documents', label: 'Documents' },
  { id: 'pictures', label: 'Pictures' },
  { id: 'music', label: 'Music' },
  { id: 'videos', label: 'Videos' },
  { id: 'downloads', label: 'Downloads' }
] as const

export type KnownFolderId = (typeof KNOWN_FOLDERS)[number]['id']

const MAX_PROBLEMS = 200

export interface ScanOptions {
  signal?: AbortSignal
  onCount?(files: number, bytes: number): void
}

/** Lists every regular file under `abs`, with paths prefixed by `label`. */
export async function scanFolder(abs: string, label: string, o: ScanOptions = {}): Promise<SendItem> {
  const top = await stat(abs)
  if (!top.isDirectory()) throw new Error(`${abs} is not a folder`)
  const item: SendItem = { kind: 'folder', label, files: [], bytes: 0, problems: [] }
  let extra = 0
  const problem = (p: string) => (item.problems.length < MAX_PROBLEMS ? item.problems.push(p) : extra++)
  const walk = async (dir: string, rel: string): Promise<void> => {
    if (o.signal?.aborted) throw new Error('Scan cancelled')
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (e) {
      problem(`Can't read folder ${rel}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`)
      return
    }
    for (const d of entries) {
      const p = join(dir, d.name)
      const r = `${rel}/${d.name}`
      if (d.isSymbolicLink()) {
        problem(`Skipped link ${r}`)
      } else if (d.isDirectory()) {
        await walk(p, r)
      } else if (d.isFile()) {
        try {
          const st = await lstat(p)
          item.files.push({ rel: r, size: st.size, mtime: st.mtimeMs, abs: p })
          item.bytes += st.size
        } catch (e) {
          problem(`Can't read ${r}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`)
        }
        if (item.files.length % 500 === 0) o.onCount?.(item.files.length, item.bytes)
      }
    }
  }
  await walk(abs, label)
  if (extra) item.problems.push(`…and ${extra} more`)
  return item
}

async function isFile(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isFile()
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw e
  }
}

async function subdirs(p: string): Promise<string[]> {
  try {
    return (await readdir(p, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw e
  }
}

/**
 * Chrome/Edge "Bookmarks" JSON per profile and Firefox places.sqlite (+ its -wal journal, which may
 * hold the newest changes). They are copied as files into "Browser bookmarks"; they are not merged
 * into the new PC's browsers (import them from the browser, or copy into a profile yourself).
 */
export async function findBookmarkFiles(localAppData: string, appData: string): Promise<SourceFile[]> {
  const out: SourceFile[] = []
  const add = async (abs: string, rel: string) => {
    const st = await stat(abs)
    out.push({ abs, rel: `Browser bookmarks/${rel}`, size: st.size, mtime: st.mtimeMs })
  }
  for (const [browser, base] of [
    ['Chrome', join(localAppData, 'Google', 'Chrome', 'User Data')],
    ['Edge', join(localAppData, 'Microsoft', 'Edge', 'User Data')]
  ] as const) {
    for (const prof of await subdirs(base)) {
      const f = join(base, prof, 'Bookmarks')
      if (await isFile(f)) await add(f, `${browser}/${prof}/Bookmarks`)
    }
  }
  const ff = join(appData, 'Mozilla', 'Firefox', 'Profiles')
  for (const prof of await subdirs(ff)) {
    for (const name of ['places.sqlite', 'places.sqlite-wal']) {
      const f = join(ff, prof, name)
      if (await isFile(f)) await add(f, `Firefox/${prof}/${name}`)
    }
  }
  return out
}

export function bookmarksItem(files: SourceFile[]): SendItem {
  return { kind: 'bookmarks', label: 'Browser bookmarks', files, bytes: files.reduce((a, f) => a + f.size, 0), problems: [] }
}

export function appsItem(apps: InstalledApp[], host: string, when = new Date()): SendItem {
  const data = Buffer.from(appsReport(apps, host, when), 'utf8')
  return {
    kind: 'apps',
    label: 'Installed apps list',
    files: [{ rel: `Installed apps/Installed apps on ${host}.txt`, size: data.length, mtime: when.getTime(), data }],
    bytes: data.length,
    problems: []
  }
}

export function appListItem(list: AppList, when = new Date()): SendItem {
  const data = Buffer.from(serializeAppList(list), 'utf8')
  return {
    kind: 'apps',
    label: 'Apps to reinstall (winget)',
    files: [{ rel: APP_LIST_PATH, size: data.length, mtime: when.getTime(), data }],
    bytes: data.length,
    problems: []
  }
}

/** Gives each folder a distinct top-level name on the new PC (two custom "Photos" folders -> "Photos (2)"). */
export function uniqueLabel(wanted: string, taken: Set<string>): string {
  const base = wanted || 'Folder'
  let label = base
  for (let i = 2; taken.has(label.toLowerCase()); i++) label = `${base} (${i})`
  taken.add(label.toLowerCase())
  return label
}

export function folderLabel(path: string): string {
  return basename(path.replace(/[\\/]+$/, '')) || path.replace(/[:\\/]/g, '') || 'Folder'
}
