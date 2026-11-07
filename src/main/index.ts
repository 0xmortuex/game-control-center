import { app, BrowserWindow, dialog, ipcMain, shell, session as electronSession, type IpcMainInvokeEvent } from 'electron'
import { writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { BACKUP_FLAG, runBackupHeadless, SET_ID_RE } from '../engine/backup'
import { runHelperProcess } from './helper-entry'
import { launchHelper } from './launcher'
import { runCloneWorker } from './modules/clone/worker'
import { registerModules } from './modules/registry'
import type { ResultFilter } from './results'
import { Session, type ScanDone, type ScanRequest } from './session'
import { isElevated, listDisks } from './windisks'

const backupAt = process.argv.indexOf(BACKUP_FLAG)

if (process.argv.includes('--drivekit-helper')) {
  // Scan helper mode: no window, no IPC, just the pipe.
  app.disableHardwareAcceleration()
  runHelperProcess(process.argv, (code) => app.exit(code))
} else if (process.argv.includes('--drivekit-clone-worker')) {
  // Elevated disk writer for Clone & Migrate: one job over an authenticated pipe, then exit.
  app.disableHardwareAcceleration()
  runCloneWorker(process.argv, (code) => app.exit(code))
} else if (backupAt !== -1) {
  // Scheduled backup (started by Windows Task Scheduler): run one set, log, exit. No window.
  app.disableHardwareAcceleration()
  const setId = process.argv[backupAt + 1] ?? ''
  void app.whenReady().then(async () => {
    if (!SET_ID_RE.test(setId)) {
      process.stderr.write(`Invalid backup set id: ${setId}\n`)
      app.exit(1)
      return
    }
    app.exit(await runBackupHeadless(setId, join(app.getPath('userData'), 'backup')))
  })
} else {
  startApp()
}

function int(v: unknown, name: string): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw new Error(`${name} must be a non-negative integer`)
  return v
}

function filterParam(v: unknown): ResultFilter {
  if (v === undefined || v === null) return {}
  if (typeof v !== 'object' || Array.isArray(v)) throw new Error('filter must be an object')
  return v as ResultFilter
}

/** Blocks every network request. DriveKit has no reason to go online. */
function lockDownNetwork(): void {
  const devUrl = process.env.ELECTRON_RENDERER_URL
  const devHost = devUrl ? new URL(devUrl).host : null
  electronSession.defaultSession.webRequest.onBeforeRequest((d, cb) => {
    const u = new URL(d.url)
    const local = ['file:', 'devtools:', 'blob:', 'data:'].includes(u.protocol)
    const dev = devHost !== null && u.host === devHost && ['http:', 'ws:'].includes(u.protocol)
    cb({ cancel: !(local || dev) })
  })
  electronSession.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false))
}

function createWindow(show = true): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 600,
    show,
    backgroundColor: '#0f1216',
    title: 'DriveKit',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false
    }
  })
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (e) => e.preventDefault())
  if (process.env.ELECTRON_RENDERER_URL) void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void win.loadFile(join(__dirname, '../renderer/index.html'))
  return win
}

function registerIpc(s: Session, elevated: boolean): void {
  const recoveredFolders = new Set<string>()
  const handle = (ch: string, fn: (e: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => ipcMain.handle(ch, fn)

  handle('app:info', () => ({ elevated, version: app.getVersion() }))
  handle('disks:list', () => listDisks())
  handle('source:open-image', async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender)
    const r = await dialog.showOpenDialog(win!, {
      title: 'Open a disk image',
      properties: ['openFile'],
      filters: [
        { name: 'Disk images', extensions: ['img', 'dd', 'raw', 'bin', 'iso', '001', 'ima'] },
        { name: 'All files', extensions: ['*'] }
      ]
    })
    if (r.canceled || !r.filePaths[0]) return null
    return s.openImage(r.filePaths[0])
  })
  handle('source:open-disk', (_e, n) => s.openDisk(int(n, 'disk number')))
  handle('scan:start', (_e, req) => {
    const r = req as ScanRequest
    return s.startScan({
      sourceId: int(r?.sourceId, 'sourceId'),
      offset: int(r?.offset, 'offset'),
      size: int(r?.size, 'size'),
      quick: r?.quick === true,
      deep: r?.deep === true,
      includeExisting: r?.includeExisting === true
    })
  })
  handle('scan:cancel', (_e, id) => s.cancelScan(int(id, 'scanId')))
  handle('scan:query', (_e, id, filter, offset, limit) => s.query(int(id, 'scanId'), filterParam(filter), int(offset, 'offset'), int(limit, 'limit')))
  handle('file:preview', async (_e, scanId, fileId) => {
    const p = await s.preview(int(scanId, 'scanId'), int(fileId, 'fileId'))
    return { file: p.file, data: new Uint8Array(p.data), truncated: p.truncated }
  })
  handle('recover:pick-folder', async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender)
    const r = await dialog.showOpenDialog(win!, { title: 'Choose where to save recovered files', properties: ['openDirectory', 'createDirectory'] })
    return r.canceled ? null : (r.filePaths[0] ?? null)
  })
  handle('recover:start', async (e, scanId, pick, dir) => {
    if (typeof dir !== 'string' || !dir) throw new Error('Choose a folder first')
    const p = (pick ?? {}) as { ids?: unknown; filter?: unknown }
    const ids = p.ids === undefined ? undefined : (p.ids as unknown[]).map((x) => int(x, 'file id'))
    const res = await s.recover(int(scanId, 'scanId'), { ids, filter: ids ? undefined : filterParam(p.filter) }, dir, (done, total, bytes) =>
      e.sender.send('recover-progress', { done, total, bytes })
    )
    if (res.recovered > 0) recoveredFolders.add(resolve(res.folder))
    return res
  })
  handle('shell:open-folder', async (_e, dir) => {
    // Only folders DriveKit just saved into can be opened.
    if (typeof dir !== 'string' || !recoveredFolders.has(resolve(dir))) throw new Error('Not a recovery folder')
    const err = await shell.openPath(dir)
    if (err) throw new Error(err)
  })

  const broadcast = (ch: string, data: unknown) => BrowserWindow.getAllWindows().forEach((w) => w.webContents.send(ch, data))
  s.on('scan-progress', (d) => broadcast('scan-progress', d))
  s.on('scan-done', (d) => broadcast('scan-done', d))
}

/** `--drivekit-smoke <image> <outDir> <report.json>`: scans and recovers an image end to end, checks the UI loads, then exits. */
async function runSmoke(s: Session, args: string[]): Promise<void> {
  const [image, outDir, reportPath] = args
  let report: Record<string, unknown>
  try {
    const src = await s.openImage(image!)
    const id = s.startScan({ sourceId: src.id, offset: 0, size: src.size, quick: true, deep: true })
    const done = await new Promise<ScanDone>((res) => s.on('scan-done', (d: ScanDone) => d.scanId === id && res(d)))
    const page = s.query(id, {}, 0, 1000)
    const recovered = await s.recover(id, {}, outDir!)
    const win = createWindow(false)
    const consoleErrors: string[] = []
    win.webContents.on('console-message', (_e, level, message) => {
      if (level >= 3) consoleErrors.push(message)
    })
    await new Promise<void>((res) => win.webContents.once('did-finish-load', () => res()))
    const ui = await win.webContents.executeJavaScript(
      `new Promise(r => { const t = Date.now(); (function poll() { const ok = !!document.querySelector('[data-module="recovery"].active') && !!window.drivekit; if (ok || Date.now() - t > 10000) r(ok); else setTimeout(poll, 100) })() })`
    )
    // Open every module page and record what it rendered.
    const modules = await win.webContents.executeJavaScript(`(async () => {
      const out = {}
      for (const b of document.querySelectorAll('#modules [data-module]')) {
        b.click()
        await new Promise(r => setTimeout(r, 400))
        const c = document.getElementById('content')
        out[b.dataset.module] = { text: c.innerText.slice(0, 120), buttons: c.querySelectorAll('button').length, planned: !!c.querySelector('.planned') }
      }
      return out
    })()`)
    await new Promise((r) => setTimeout(r, 1500))
    report = { layout: src.layout, done, files: page.rows.map((r) => ({ name: r.name, status: r.status, ext: r.ext, dir: r.dir })), recovered, ui, modules, consoleErrors }
  } catch (e) {
    report = { error: (e as Error).message }
  }
  await writeFile(reportPath!, JSON.stringify(report, null, 2))
  s.shutdown()
  app.exit(0)
}

function startApp(): void {
  const smokeAt = process.argv.indexOf('--drivekit-smoke')
  app.on('window-all-closed', () => app.quit())
  void app.whenReady().then(async () => {
    lockDownNetwork()
    const elevated = await isElevated()
    const s = new Session({
      elevated,
      listDisks,
      launch: (admin) => launchHelper({ exe: process.execPath, baseArgs: app.isPackaged ? [] : [app.getAppPath()], elevated: admin })
    })
    registerIpc(s, elevated)
    registerModules(elevated)
    app.on('before-quit', () => s.shutdown())
    if (smokeAt !== -1) await runSmoke(s, process.argv.slice(smokeAt + 1, smokeAt + 4))
    else createWindow()
  })
}
