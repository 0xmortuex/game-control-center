/**
 * Wires the Sounds feature into the app: the player window, the service, the IPC handlers and
 * the tray hooks. app.ts calls `startSounds` once, inside one marked block.
 */
import fs from 'node:fs'
import path from 'node:path'
import { dialog, globalShortcut, type BrowserWindow, type Session } from 'electron'
import type { InvokeChannel } from '../../shared/ipc'
import { SOUND_EXTENSIONS, type SoundsSnapshot } from '../../shared/sounds'
import type { AppHotkey } from '../../shared/sound-hotkeys'
import { SOUNDPAD_PIPE } from '../../shared/soundpad'
import type { IpcHandlers } from '../ipc'
import type { RendererLocation } from '../windows'
import { EngineBridge } from './engine-bridge'
import { EngineWindow, installSoundsPermissions } from './engine-window'
import { SoundsService } from './service'
import { t } from '../i18n'
import { detectSoundpadExe, launchSoundpad, SoundpadBridge } from './soundpad'

export type SoundsChannel = Extract<InvokeChannel, `sounds:${string}`>
export type SoundsHandlers = Pick<IpcHandlers, SoundsChannel>

export interface StartSoundsOptions {
  dataDir: string
  safeMode: boolean
  preloadDir: string
  loc: RendererLocation
  session: Session
  mainWindow: () => BrowserWindow | null
  /** Sends an event to the main window. */
  sendSnapshot: (s: SoundsSnapshot) => void
  sendError: (message: string) => void
  reportError: (message: string) => void
  appHotkeys: () => AppHotkey[]
  isGameActive: () => boolean
  /** Is a process with this exact image name running? */
  isProcessRunning: (exeName: string) => Promise<boolean>
}

export interface SoundsRuntime {
  service: SoundsService
  handlers: SoundsHandlers
  shutdown: () => void
}

export function startSounds(o: StartSoundsOptions): SoundsRuntime {
  const windowTransport = new EngineWindow({ preload: path.join(o.preloadDir, 'sounds-engine.js'), loc: o.loc, session: o.session })
  installSoundsPermissions(o.session, () => windowTransport.webContentsId())
  const engine = new EngineBridge(windowTransport)

  // Safe mode never contacts the real Soundpad. A test pipe may be named for probes (safe mode only).
  const testPipe = o.safeMode ? (process.env['GCC_SOUNDPAD_PIPE'] ?? null) : null
  const findExe = (): string | null => detectSoundpadExe(process.env, (p) => fs.existsSync(p))
  const soundpad = new SoundpadBridge({
    pipePath: o.safeMode ? testPipe : SOUNDPAD_PIPE,
    safeMode: o.safeMode,
    isRunning: () => o.isProcessRunning('Soundpad.exe'),
    findExe
  })

  const service = new SoundsService({
    dataDir: o.dataDir,
    safeMode: o.safeMode,
    engine,
    registrar: {
      register: (accelerator, callback) => globalShortcut.register(accelerator, callback),
      unregister: (accelerator) => globalShortcut.unregister(accelerator)
    },
    appHotkeys: o.appHotkeys,
    isGameActive: o.isGameActive,
    pickFiles: async () => {
      const win = o.mainWindow()
      const options = {
        title: t('sounds.board.addSounds'),
        properties: ['openFile' as const, 'multiSelections' as const],
        filters: [
          { name: t('sounds.dlg.sounds'), extensions: [...SOUND_EXTENSIONS] },
          { name: t('sounds.dlg.allFiles'), extensions: ['*'] }
        ]
      }
      const r = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
      return r.canceled ? [] : r.filePaths
    },
    pickFolder: async () => {
      // Safe mode shows no dialog; a probe names the folder with GCC_SOUNDS_IMPORT_FOLDER.
      if (o.safeMode) {
        const forced = process.env['GCC_SOUNDS_IMPORT_FOLDER']
        if (forced) return forced
        throw new Error(t('sounds.err.safeDialogs'))
      }
      const win = o.mainWindow()
      const options = { title: t('sounds.dlg.addFolderTitle'), properties: ['openDirectory' as const] }
      const r = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
      return r.canceled || r.filePaths.length === 0 ? null : (r.filePaths[0] ?? null)
    },
    soundpad,
    openSoundpad: async () => {
      const exe = findExe()
      if (exe === null) throw new Error(t('sounds.sp.err.notFound'))
      await launchSoundpad(exe, { findExe })
    },
    emit: o.sendSnapshot,
    reportError: (message) => {
      o.sendError(message)
      o.reportError(message)
    }
  })

  const handlers: SoundsHandlers = {
    'sounds:get': () => service.snapshot(),
    'sounds:pickFiles': (opts) => service.pickFiles(opts),
    'sounds:addFiles': (paths, opts) => service.addFiles(paths, opts),
    'sounds:importFolder': (opts) => service.importFolder(opts),
    'sounds:categoryReorder': (ids) => service.reorderCategories(ids),
    'sounds:update': (id, patch) => service.updateSound(id, patch),
    'sounds:remove': (id) => service.removeSound(id),
    'sounds:reorder': (ids) => service.reorder(ids),
    'sounds:copyIn': (id) => service.copyIntoFolder(id),
    'sounds:categoryAdd': (name) => service.addCategory(name),
    'sounds:categoryUpdate': (id, patch) => service.updateCategory(id, patch),
    'sounds:categoryDelete': (id) => service.deleteCategory(id),
    'sounds:settings': (patch) => service.updateSettings(patch),
    'sounds:play': (id) => service.play(id),
    'sounds:playInCategory': (id, mode) => service.playInCategory(id, mode),
    'sounds:stop': (id) => service.stop(id),
    'sounds:outputs': () => service.outputs(),
    'sounds:peaks': (id) => service.peaks(id),
    'sounds:resetBroken': () => service.resetBroken(),
    'sounds:soundpad': (cmd) => service.soundpadRun(cmd),
    'sounds:soundpadOpen': () => service.openSoundpad()
  }

  service.start()
  return {
    service,
    handlers,
    shutdown: () => {
      service.shutdown()
      windowTransport.close()
    }
  }
}
