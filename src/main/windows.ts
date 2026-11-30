/** Main window and overlay window. Both sandboxed, no Node in the page. */
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { BrowserWindow, screen, shell, type WebPreferences } from 'electron'
import { APP_NAME } from '../shared/app'
import { installContextMenu } from './edit'
import { t } from './i18n'
import type { Rect } from '../shared/crosshair-geometry'
import type { OverlayPosition } from '../shared/schemas'

export interface RendererLocation {
  devServerUrl: string | null
  rendererDir: string
}

export function pageUrl(loc: RendererLocation, page: 'index' | 'overlay' | 'crosshair' | 'taskbar'): string {
  if (loc.devServerUrl) return page === 'index' ? `${loc.devServerUrl}/` : `${loc.devServerUrl}/${page}.html`
  return pathToFileURL(path.join(loc.rendererDir, `${page}.html`)).href
}

function securePrefs(preload: string): WebPreferences {
  return {
    preload,
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    webSecurity: true,
    spellcheck: false,
    devTools: true
  }
}

function lockDown(win: BrowserWindow, allowedUrl: string): void {
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (e, url) => {
    if (url.split('#')[0] !== allowedUrl.split('#')[0]) e.preventDefault()
  })
}

export function createMainWindow(opts: { preload: string; loc: RendererLocation; icon: string; show: boolean; dark: boolean }): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 980,
    minHeight: 640,
    frame: false,
    show: false,
    title: APP_NAME,
    icon: opts.icon,
    backgroundColor: opts.dark ? '#0a0c12' : '#eef1f7',
    webPreferences: securePrefs(opts.preload)
  })
  const url = pageUrl(opts.loc, 'index')
  lockDown(win, url)
  installContextMenu(win.webContents, win)
  if (opts.show) win.once('ready-to-show', () => win.show())
  void win.loadURL(url)
  return win
}

export const OVERLAY_SIZE = { width: 250, height: 280 }

/** Top-left corner of the overlay in the work area of a display (the primary one when none is given). */
export function overlayBounds(position: OverlayPosition, workArea?: { x: number; y: number; width: number; height: number }): { x: number; y: number } {
  const area = workArea ?? screen.getPrimaryDisplay().workArea
  const margin = 16
  const left = area.x + margin
  const right = area.x + area.width - OVERLAY_SIZE.width - margin
  const top = area.y + margin
  const bottom = area.y + area.height - OVERLAY_SIZE.height - margin
  switch (position) {
    case 'top-left':
      return { x: left, y: top }
    case 'top-right':
      return { x: right, y: top }
    case 'bottom-left':
      return { x: left, y: bottom }
    case 'bottom-right':
      return { x: right, y: bottom }
  }
}

/**
 * Transparent, click-through, always-on-top and NOT focusable: it never takes
 * focus or input from the game. It is a normal window on the desktop; nothing
 * is drawn inside the game. Exclusive-fullscreen games hide it (use
 * borderless/windowed fullscreen).
 */
export function createOverlayWindow(opts: {
  preload: string
  loc: RendererLocation
  position: OverlayPosition
  opacity: number
  workArea?: { x: number; y: number; width: number; height: number }
}): BrowserWindow {
  const { x, y } = overlayBounds(opts.position, opts.workArea)
  const win = new BrowserWindow({
    ...OVERLAY_SIZE,
    x,
    y,
    transparent: true,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    show: false,
    title: `${APP_NAME} overlay`,
    backgroundColor: '#00000000',
    // A covered window is not throttled: it must draw again the moment it is on top again.
    webPreferences: { ...securePrefs(opts.preload), backgroundThrottling: false }
  })
  win.setAlwaysOnTop(true, 'screen-saver')
  win.setIgnoreMouseEvents(true)
  win.setOpacity(opts.opacity)
  const url = pageUrl(opts.loc, 'overlay')
  lockDown(win, url)
  void win.loadURL(url)
  return win
}

// battery: begin
/**
 * The battery bar on the Windows taskbar: transparent, frameless, always on top, never focused, not in the taskbar's
 * own list, and click-through (a click goes to the taskbar underneath). It is created hidden; taskbar-bar.ts places
 * and shows it. Nothing is put inside Explorer.
 */
export function createTaskbarBarWindow(opts: { preload: string; loc: RendererLocation }): BrowserWindow {
  const win = new BrowserWindow({
    width: 72,
    height: 48,
    minWidth: 1,
    minHeight: 1,
    transparent: true,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    show: false,
    title: t('main.windows.batteryBar', { app: APP_NAME }),
    backgroundColor: '#00000000',
    // It sits over the taskbar and is sometimes covered for a moment: it must draw again at once.
    webPreferences: { ...securePrefs(opts.preload), backgroundThrottling: false }
  })
  win.setAlwaysOnTop(true, 'screen-saver')
  win.setIgnoreMouseEvents(true, { forward: false })
  const url = pageUrl(opts.loc, 'taskbar')
  lockDown(win, url)
  void win.loadURL(url)
  return win
}
// battery: end

/**
 * The crosshair window: transparent, frameless, always on top at the screen-saver level,
 * click-through (mouse events are not even forwarded), not focusable, not in the taskbar.
 * It only draws a few pixels at the display centre; it is created hidden at `bounds` (DIP).
 * Nothing is injected into any game.
 */
export function createCrosshairWindow(opts: { preload: string; loc: RendererLocation; bounds: Rect }): BrowserWindow {
  const win = new BrowserWindow({
    ...opts.bounds,
    transparent: true,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    show: false,
    title: `${APP_NAME} crosshair`,
    backgroundColor: '#00000000',
    webPreferences: { ...securePrefs(opts.preload), backgroundThrottling: false }
  })
  win.setAlwaysOnTop(true, 'screen-saver')
  win.setIgnoreMouseEvents(true, { forward: false })
  const url = pageUrl(opts.loc, 'crosshair')
  lockDown(win, url)
  void win.loadURL(url)
  return win
}
