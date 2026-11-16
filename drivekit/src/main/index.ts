import { app, BrowserWindow, dialog, ipcMain, shell, session as electronSession, type IpcMainInvokeEvent } from 'electron'
import { mkdir, writeFile } from 'node:fs/promises'
import { crc32, deflateSync } from 'node:zlib'
import { join, resolve } from 'node:path'
import { BACKUP_FLAG, runBackupHeadless, SET_ID_RE, type BackupSetConfig } from '../engine/backup'
import { openDevice } from '../engine/device'
import { runHelperProcess } from './helper-entry'
import { assertTrustedSender } from './trusted'
import { filterParam } from './filters'
import { PickedPaths } from './picked'
import { launchHelper } from './launcher'
import { openImageSource, windowsSourceDeps } from './modules/backup/image-source'
import { runCloneWorker } from './modules/clone/worker'
import { MOVE_WORKER_FLAG, runMoveWorker } from './modules/partitions/mover'
import type { RunResult } from './modules/repair/protocol'
import { startJob } from './modules/repair/runner'
import { registerModules } from './modules/registry'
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
} else if (process.argv.includes(MOVE_WORKER_FLAG)) {
  // Partition mover, started by the Partition Manager's elevated script: one job file, then exit.
  app.disableHardwareAcceleration()
  runMoveWorker(process.argv, (code) => app.exit(code))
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
    // Disk image sets read the disk through the elevated scan helper, so a scheduled image run
    // shows a UAC prompt (the task itself always runs without administrator rights).
    const launch = { exe: process.execPath, baseArgs: app.isPackaged ? [] : [app.getAppPath()] }
    const openImage = async (cfg: BackupSetConfig) => openImageSource(cfg, windowsSourceDeps({ elevated: await isElevated(), launch }))
    app.exit(await runBackupHeadless(setId, join(app.getPath('userData'), 'backup'), { openImageSource: openImage }))
  })
} else {
  startApp()
}

function int(v: unknown, name: string): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw new Error(`${name} must be a non-negative integer`)
  return v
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
  // Recovered files may only be written to a folder the user chose in the dialog.
  const pickedOutput = new PickedPaths()
  const handle = (ch: string, fn: (e: IpcMainInvokeEvent, ...args: unknown[]) => unknown) =>
    ipcMain.handle(ch, (e, ...args: unknown[]) => {
      assertTrustedSender(e)
      return fn(e, ...args)
    })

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
    const dir = r.canceled ? null : (r.filePaths[0] ?? null)
    if (dir) pickedOutput.add(dir)
    return dir
  })
  handle('recover:start', async (e, scanId, pick, dir) => {
    const outDir = pickedOutput.assert(dir, 'folder for recovered files')
    const p = (pick ?? {}) as { ids?: unknown; filter?: unknown }
    if (p.ids !== undefined && (!Array.isArray(p.ids) || p.ids.length > 10_000_000)) throw new Error('ids must be an array')
    const ids = p.ids === undefined ? undefined : (p.ids as unknown[]).map((x) => int(x, 'file id'))
    const res = await s.recover(int(scanId, 'scanId'), { ids, filter: ids ? undefined : filterParam(p.filter) }, outDir, (done, total, bytes) =>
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

/** A 2x2 RGB PNG whose IDAT checksum is wrong: File Repair should recompute it. */
function smokeBrokenPng(): Buffer {
  const chunk = (type: string, data: Buffer, badCrc = false) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data])
    const c = Buffer.alloc(4)
    c.writeUInt32BE((crc32(td) ^ (badCrc ? 1 : 0)) >>> 0)
    return Buffer.concat([len, td, c])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(2, 0)
  ihdr.writeUInt32BE(2, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const raw = Buffer.from([0, 255, 0, 0, 0, 255, 0, 0, 0, 0, 255, 255, 255, 255])
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw), true), chunk('IEND', Buffer.alloc(0))])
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
    // File Repair runs in a worker thread; prove the bundled worker loads (also from a packaged app).
    const broken = join(outDir!, '..', 'broken.png')
    await writeFile(broken, smokeBrokenPng())
    const repairOut = join(outDir!, '..', 'repaired')
    await mkdir(repairOut, { recursive: true })
    const repair = await startJob<RunResult[]>({ op: 'run', files: [broken], reference: null, outDir: repairOut }, () => {}).result
    // Raw device paths must reach Windows unchanged in this Electron's Node (it used to append "\").
    // Disk 999 doesn't exist, so this can only fail; the error shows the exact path that was opened.
    const rawProbe = await openDevice('\\\\.\\PhysicalDrive999', { size: 512 }).then(
      async (d) => {
        await d.close()
        return 'opened'
      },
      (e: NodeJS.ErrnoException) => String(e.path ?? e.message)
    )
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
    report = { repair, rawProbe, layout: src.layout, done, files: page.rows.map((r) => ({ name: r.name, status: r.status, ext: r.ext, dir: r.dir })), recovered, ui, modules, consoleErrors }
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
