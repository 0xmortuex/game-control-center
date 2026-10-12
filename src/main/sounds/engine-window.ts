/**
 * The hidden player window. It never shows. It exists only to play audio (Web Audio, with a
 * separate sink per output device) and to decode files for the waveform.
 *
 * Why a window and not the main window: the main window is hidden to the tray and can be
 * closed and recreated; the player must keep running, and its page needs the "media"
 * permission (device names) that the main window must never get.
 */
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { BrowserWindow, ipcMain, shell, type Session } from 'electron'
import { ENGINE_EVENT, ENGINE_READY, ENGINE_REQUEST, ENGINE_RESPONSE, type EngineEvent, type EngineRequest, type EngineResponse } from '../../shared/sounds-engine'
import type { EngineTransport } from './engine-bridge'
import type { RendererLocation } from '../windows'

export interface EngineWindowOptions {
  preload: string
  loc: RendererLocation
  /** Session the window uses (the app's default session). */
  session: Session
}

function enginePageUrl(loc: RendererLocation): string {
  if (loc.devServerUrl) return `${loc.devServerUrl}/sounds-engine.html`
  return pathToFileURL(path.join(loc.rendererDir, 'sounds-engine.html')).href
}

export class EngineWindow implements EngineTransport {
  private win: BrowserWindow | null = null
  private starting: Promise<void> | null = null
  private state: 'off' | 'starting' | 'ready' | 'error' = 'off'
  private message: string | null = null
  private responseHandler: ((r: EngineResponse) => void) | null = null
  private eventHandler: ((e: EngineEvent) => void) | null = null
  private readyResolve: (() => void) | null = null

  constructor(private readonly o: EngineWindowOptions) {
    ipcMain.on(ENGINE_RESPONSE, (e, response: EngineResponse) => {
      if (this.fromEngine(e.sender.id)) this.responseHandler?.(response)
    })
    ipcMain.on(ENGINE_EVENT, (e, event: EngineEvent) => {
      if (this.fromEngine(e.sender.id)) this.eventHandler?.(event)
    })
    ipcMain.on(ENGINE_READY, (e) => {
      if (this.fromEngine(e.sender.id)) {
        this.state = 'ready'
        this.message = null
        this.readyResolve?.()
        this.readyResolve = null
      }
    })
  }

  /** webContents id of the player window, or null when it is not running (used by the permission handlers). */
  webContentsId(): number | null {
    return this.win && !this.win.isDestroyed() ? this.win.webContents.id : null
  }

  private fromEngine(senderId: number): boolean {
    return this.webContentsId() === senderId
  }

  status(): { state: 'off' | 'starting' | 'ready' | 'error'; message: string | null } {
    return { state: this.state, message: this.message }
  }

  onResponse(handler: (r: EngineResponse) => void): void {
    this.responseHandler = handler
  }

  onEvent(handler: (e: EngineEvent) => void): void {
    this.eventHandler = handler
  }

  ensureStarted(): Promise<void> {
    if (this.state === 'ready' && this.win && !this.win.isDestroyed()) return Promise.resolve()
    if (this.starting) return this.starting
    this.starting = this.start().finally(() => {
      this.starting = null
    })
    return this.starting
  }

  private start(): Promise<void> {
    this.state = 'starting'
    this.message = null
    const win = new BrowserWindow({
      show: false,
      width: 320,
      height: 200,
      skipTaskbar: true,
      title: 'Game Control Center sound player',
      webPreferences: {
        preload: this.o.preload,
        session: this.o.session,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        spellcheck: false,
        devTools: true,
        // Hotkeys must play on time while nothing is on screen.
        backgroundThrottling: false,
        // Sounds start from a global hotkey, not from a click in this window.
        autoplayPolicy: 'no-user-gesture-required'
      }
    })
    this.win = win
    const url = enginePageUrl(this.o.loc)
    win.webContents.setWindowOpenHandler(({ url: u }) => {
      if (/^https:\/\//.test(u)) void shell.openExternal(u)
      return { action: 'deny' }
    })
    win.webContents.on('will-navigate', (e, to) => {
      if (to.split('#')[0] !== url.split('#')[0]) e.preventDefault()
    })
    win.webContents.on('render-process-gone', (_e, details) => {
      this.state = 'error'
      this.message = `The sound player stopped (${details.reason}). It restarts on the next sound.`
      this.win = null
    })
    win.on('closed', () => {
      if (this.state !== 'error') this.state = 'off'
      this.win = null
    })
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.state = 'error'
        this.message = 'The sound player did not start within 15 seconds.'
        this.readyResolve = null
        reject(new Error(this.message))
      }, 15000)
      this.readyResolve = () => {
        clearTimeout(timer)
        resolve()
      }
      win.loadURL(url).catch((err: unknown) => {
        clearTimeout(timer)
        this.state = 'error'
        this.message = `The sound player page could not be loaded: ${err instanceof Error ? err.message : String(err)}`
        this.readyResolve = null
        reject(new Error(this.message))
      })
    })
  }

  send(reqId: number, request: EngineRequest): void {
    if (!this.win || this.win.isDestroyed()) throw new Error('The sound player window is not running.')
    this.win.webContents.send(ENGINE_REQUEST, reqId, request)
  }

  close(): void {
    if (this.win && !this.win.isDestroyed()) this.win.destroy()
    this.win = null
    this.state = 'off'
  }
}

/**
 * Permissions. The app denies every permission request; the player window alone may use the
 * "media" permission for audio, which is what lets it read output device names. It never
 * opens a microphone: the page only enumerates devices.
 */
export function installSoundsPermissions(session: Session, engineId: () => number | null): void {
  session.setPermissionRequestHandler((wc, permission, callback, details) => {
    const mediaTypes = (details as { mediaTypes?: string[] }).mediaTypes ?? []
    callback(permission === 'media' && wc.id === engineId() && !mediaTypes.includes('video'))
  })
  session.setPermissionCheckHandler((wc, permission, _origin, details) => {
    const mediaType = (details as { mediaType?: string }).mediaType
    return permission === 'media' && wc !== null && wc.id === engineId() && mediaType !== 'video'
  })
}
