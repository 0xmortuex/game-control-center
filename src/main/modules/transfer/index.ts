// PC Transfer, main-process side: wires the engine to IPC. The receiver listens only while the
// user is on the Receive screen (the UI stops it when they leave, cancel or finish), and it stops
// accepting connections as soon as one sender has paired.
// The window is untrusted: folders it names (custom folders to send, the destination to receive
// into) must come from this module's folder dialog, and only the folder of the last completed
// receive can be opened.
// Apps: the old PC sends a winget app list; the new PC installs only the apps the user ticks, and
// only IDs from the list it actually received (the window just names which ones).

import { app, dialog, shell } from 'electron'
import { stat } from 'node:fs/promises'
import { hostname } from 'node:os'
import { listInstalledApps } from '../../../engine/transfer/apps'
import { freeBytes } from '../../../engine/transfer/dest'
import { appListItem, appsItem, bookmarksItem, findBookmarkFiles, folderLabel, KNOWN_FOLDERS, scanFolder, uniqueLabel, type KnownFolderId } from '../../../engine/transfer/items'
import { lanAddresses, parseAddress } from '../../../engine/transfer/net'
import { DEFAULT_PORT, MAX_FAILED_ATTEMPTS, type Offer, type Progress, type ReceiveResult, type SendResult } from '../../../engine/transfer/protocol'
import { Receiver } from '../../../engine/transfer/receiver'
import { sendTransfer, type SendItem } from '../../../engine/transfer/sender'
import { chosenApps, defaultSelection, installApps, installedIds, parseAppList, readAppList, type AppList, type InstallProgress, type InstallResult } from '../../../engine/transfer/winget'
import { PickedPaths } from '../../picked'
import type { ModuleContext } from '../types'

const ELECTRON_PATH: Record<KnownFolderId, 'desktop' | 'documents' | 'pictures' | 'music' | 'videos' | 'downloads'> = {
  desktop: 'desktop',
  documents: 'documents',
  pictures: 'pictures',
  music: 'music',
  videos: 'videos',
  downloads: 'downloads'
}

export interface ReceiveInfo {
  port: number
  code: string
  addresses: string[]
  failures: number
  maxAttempts: number
  locked: boolean
}

export interface ScanSelection {
  folders: string[]
  custom: string[]
  bookmarks: boolean
  apps: boolean
  winget: boolean
}

export interface ScannedItem {
  kind: SendItem['kind']
  label: string
  files: number
  bytes: number
  problems: string[]
}

function str(v: unknown, what: string): string {
  if (typeof v !== 'string' || !v) throw new Error(`Missing ${what}`)
  return v
}

function env(name: string): string {
  const v = process.env[name]
  if (!v) throw new Error(`The ${name} folder is not set, so browser bookmarks can't be found`)
  return v
}

export function register(ctx: ModuleContext): void {
  let receiver: Receiver | null = null
  let scanned: SendItem[] = []
  let sending: AbortController | null = null
  /** Folders the user chose in transfer:pick-folder. */
  const picked = new PickedPaths()
  /** Destination of the last receive that saved at least one file. */
  let receivedFolder: string | null = null
  /** The winget app list of the last receive, if it brought one. */
  let receivedApps: AppList | null = null
  let installing: AbortController | null = null

  const info = (r: Receiver): ReceiveInfo => ({
    port: r.port,
    code: r.code,
    addresses: lanAddresses(),
    failures: r.failures,
    maxAttempts: MAX_FAILED_ATTEMPTS,
    locked: r.locked
  })

  ctx.handle('transfer:status', () => ({
    receiving: receiver ? { state: receiver.state, offer: receiver.offer, ...info(receiver) } : null,
    sending: sending !== null,
    host: hostname()
  }))

  // ---------------------------------------------------------------- receive (new PC)

  ctx.handle('transfer:receive-start', async () => {
    if (receiver && receiver.state !== 'finished') return info(receiver)
    const r: Receiver = new Receiver({
      host: '0.0.0.0',
      port: DEFAULT_PORT,
      onOffer: (offer: Offer) => ctx.send('transfer-offer', offer),
      onProgress: (p: Progress) => ctx.send('transfer-progress', { role: 'receive', ...p }),
      onAttempt: (a) => ctx.send('transfer-attempt', a),
      onDone: (full: ReceiveResult) => {
        const { appList, ...res } = full
        if (res.folder && res.received > 0) receivedFolder = res.folder
        receivedApps = null
        let apps: { count: number; manual: number } | { error: string } | null = null
        if (appList !== undefined) {
          try {
            receivedApps = parseAppList(appList)
            apps = { count: receivedApps.apps.length, manual: receivedApps.manual.length }
          } catch (e) {
            apps = { error: (e as Error).message }
          }
        }
        ctx.send('transfer-done', { role: 'receive', result: res, apps })
        if (receiver === r) receiver = null
      }
    })
    await r.start()
    receiver = r
    return info(r)
  })

  ctx.handle('transfer:receive-stop', async () => {
    const r = receiver
    receiver = null
    if (r) await r.stop()
  })

  ctx.handle('transfer:new-code', () => {
    if (!receiver) throw new Error('Not receiving')
    receiver.newCode()
    return info(receiver)
  })

  ctx.handle('transfer:pick-folder', async (title) => {
    const win = ctx.window()
    const opts = { title: typeof title === 'string' ? title : 'Choose a folder', properties: ['openDirectory', 'createDirectory'] as ('openDirectory' | 'createDirectory')[] }
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    const dir = r.canceled ? null : (r.filePaths[0] ?? null)
    if (dir) picked.add(dir)
    return dir
  })

  ctx.handle('transfer:free-space', (dir) => freeBytes(picked.assert(dir, 'destination folder')))

  ctx.handle('transfer:accept', async (dest) => {
    if (!receiver) throw new Error('Not receiving')
    await receiver.accept(picked.assert(dest, 'destination folder'))
  })

  ctx.handle('transfer:open-folder', async () => {
    const dir = receivedFolder
    if (!dir) throw new Error('Nothing has been received yet')
    if (!(await stat(dir)).isDirectory()) throw new Error(`${dir} is not a folder`)
    const err = await shell.openPath(dir)
    if (err) throw new Error(err)
  })

  ctx.handle('transfer:app-list', () => {
    if (!receivedApps) throw new Error('No app list has been received')
    return { ...receivedApps, elevated: ctx.elevated }
  })

  ctx.handle('transfer:apps-installed', async () => {
    if (!receivedApps) throw new Error('No app list has been received')
    const installed = await installedIds()
    return { installed: receivedApps.apps.filter((a) => installed.has(a.id.toLowerCase())).map((a) => a.id), selected: defaultSelection(receivedApps.apps, installed) }
  })

  ctx.handle('transfer:apps-install', async (ids): Promise<InstallResult[]> => {
    if (installing) throw new Error('Apps are already being installed')
    if (!receivedApps) throw new Error('No app list has been received')
    const apps = chosenApps(receivedApps, ids)
    installing = new AbortController()
    try {
      return await installApps(apps, { signal: installing.signal, onProgress: (p: InstallProgress) => ctx.send('transfer-app-progress', p) })
    } finally {
      installing = null
    }
  })

  ctx.handle('transfer:apps-stop', () => {
    if (!installing) throw new Error('No apps are being installed')
    installing.abort()
  })

  ctx.handle('transfer:reject', () => {
    if (!receiver) throw new Error('Not receiving')
    receiver.reject()
  })

  // ---------------------------------------------------------------- send (old PC)

  ctx.handle('transfer:sources', async () => {
    const folders = KNOWN_FOLDERS.map((f) => ({ id: f.id, label: f.label, path: app.getPath(ELECTRON_PATH[f.id]) }))
    const bookmarks = await findBookmarkFiles(env('LOCALAPPDATA'), env('APPDATA'))
    return { folders, bookmarks: bookmarks.map((b) => b.rel.replace(/^Browser bookmarks\//, '')), host: hostname() }
  })

  ctx.handle('transfer:scan', async (selRaw) => {
    const sel = selRaw as ScanSelection
    if (!sel || !Array.isArray(sel.folders) || !Array.isArray(sel.custom)) throw new Error('Nothing selected')
    const items: SendItem[] = []
    const taken = new Set<string>()
    for (const f of KNOWN_FOLDERS) {
      if (!sel.folders.includes(f.id)) continue
      items.push(await scanFolder(app.getPath(ELECTRON_PATH[f.id]), uniqueLabel(f.label, taken)))
    }
    for (const p of sel.custom) {
      const dir = picked.assert(p, 'folder to send')
      items.push(await scanFolder(dir, uniqueLabel(folderLabel(dir), taken)))
    }
    if (sel.bookmarks) {
      const files = await findBookmarkFiles(env('LOCALAPPDATA'), env('APPDATA'))
      if (files.length) items.push(bookmarksItem(files))
    }
    if (sel.apps) items.push(appsItem(await listInstalledApps(), hostname()))
    if (sel.winget) items.push(appListItem(await readAppList(hostname())))
    scanned = items
    return items.map((i): ScannedItem => ({ kind: i.kind, label: i.label, files: i.files.length, bytes: i.bytes, problems: i.problems }))
  })

  ctx.handle('transfer:send', async (address, code): Promise<SendResult> => {
    if (sending) throw new Error('A transfer is already running')
    if (!scanned.length) throw new Error('Choose what to send first')
    const { host, port } = parseAddress(str(address, 'address'), DEFAULT_PORT)
    sending = new AbortController()
    try {
      const res = await sendTransfer({
        host,
        port,
        code: str(code, 'pairing code'),
        from: hostname(),
        items: scanned,
        signal: sending.signal,
        onStage: (stage) => ctx.send('transfer-stage', { stage }),
        onProgress: (p) => ctx.send('transfer-progress', { role: 'send', ...p })
      })
      ctx.send('transfer-done', { role: 'send', result: res })
      return res
    } finally {
      sending = null
    }
  })

  ctx.handle('transfer:cancel', async () => {
    if (sending) sending.abort()
    else if (receiver) await receiver.stop()
  })
}
