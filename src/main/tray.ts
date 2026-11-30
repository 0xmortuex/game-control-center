/** Tray icon with quick toggles. Rebuilt whenever status or data change. */
import { Menu, Tray, type MenuItemConstructorOptions } from 'electron'
import { APP_NAME } from '../shared/app'
import type { AppData } from '../shared/schemas'
import type { AppStatus } from '../shared/types'
import { t } from './i18n'

export interface TrayActions {
  show: () => void
  // audio: begin
  /** Open a page of the window by id ("audio", or "audio:soundboard" for a tab of it). Absent in tests of the older menu. */
  openPage?: (page: string) => void
  // audio: end
  startBypass: (profileId: string) => void
  stopBypass: () => void
  toggleOverlay: () => void
  toggleCrosshair: () => void
  toggleGamma: () => void
  restoreBoost: () => void
  // sounds: begin
  /** Sound hotkeys switch and Stop all (absent in tests of the older menu). */
  sounds?: { hotkeysEnabled: boolean; toggleHotkeys: () => void; stopAll: () => void }
  // sounds: end
  // quick: begin
  /** The global hotkeys of these items, shown next to them (display only: the app registers them, not the menu). */
  hotkeys?: Partial<Record<'bypass' | 'overlay' | 'crosshair' | 'gamma' | 'restoreBoost' | 'stopSounds', string | null>>
  // quick: end
  // battery: begin
  /** One line per wireless device that is on ("Arctis Nova 5: 98%"), shown in the tooltip and the menu. Absent in tests of the older menu. */
  batteryLines?: () => string[]
  // battery: end
  quit: () => void
}

export function bypassLabel(status: AppStatus, data: AppData): string {
  const b = status.bypass
  const name = data.bypassProfiles.find((p) => p.id === b.profileId)?.name
  switch (b.state) {
    case 'running':
      return t('tray.bypass.running', { name: name ?? t('tray.bypass.runningName'), pid: b.pid ?? '?' })
    case 'external':
      return t('tray.bypass.external', { pids: b.externalPids.join(', ') })
    case 'starting':
      return t('tray.bypass.starting')
    case 'stopping':
      return t('tray.bypass.stopping')
    case 'error':
      return t('tray.bypass.error')
    case 'stopped':
      return t('tray.bypass.stopped')
  }
}

// quick: begin
/** An accelerator shown beside a menu item without making the menu register it. */
function hint(accel: string | null | undefined): Pick<MenuItemConstructorOptions, 'accelerator' | 'registerAccelerator'> {
  return accel ? { accelerator: accel, registerAccelerator: false } : {}
}
// quick: end
/** Windows menus read "&" as a mnemonic marker ("Rock & Roll" would show "Rock _Roll"); a typed "&" must be doubled. */
export function menuText(text: string): string {
  return text.replace(/&/g, '&&')
}

export function buildTrayMenu(status: AppStatus, data: AppData, a: TrayActions, extra: MenuItemConstructorOptions[] = []): MenuItemConstructorOptions[] {
  const b = status.bypass
  const canStart = (b.state === 'stopped' || b.state === 'error') && !status.safeMode
  return [
    { label: t('tray.open', { app: APP_NAME }), click: a.show },
    { type: 'separator' },
    { label: menuText(bypassLabel(status, data)), enabled: false },
    ...data.bypassProfiles.map<MenuItemConstructorOptions>((p) => ({ label: menuText(t('tray.startProfile', { name: p.name })), enabled: canStart, click: () => a.startBypass(p.id) })),
    { label: t('tray.stopBypass'), enabled: b.state === 'running', click: a.stopBypass, ...hint(a.hotkeys?.bypass) },
    { type: 'separator' },
    { label: t('tray.overlay'), type: 'checkbox', checked: status.overlay.visible, click: a.toggleOverlay, ...hint(a.hotkeys?.overlay) },
    { label: t('tray.crosshair'), type: 'checkbox', checked: status.crosshair.visible, click: a.toggleCrosshair, ...hint(a.hotkeys?.crosshair) },
    { label: t('tray.gamma'), type: 'checkbox', checked: status.gamma.active !== 'off', click: a.toggleGamma, ...hint(a.hotkeys?.gamma) },
    { label: t('tray.restoreBoost'), enabled: status.boost.active !== null, click: a.restoreBoost, ...hint(a.hotkeys?.restoreBoost) },
    // audio: begin
    ...(a.openPage ? ([{ label: t('tray.audio'), click: () => a.openPage?.('audio') }] satisfies MenuItemConstructorOptions[]) : []),
    // audio: end
    // sounds: begin
    ...(a.sounds
      ? ([
          { label: t('tray.soundHotkeys'), type: 'checkbox', checked: a.sounds.hotkeysEnabled, click: a.sounds.toggleHotkeys },
          { label: t('tray.stopSounds'), click: a.sounds.stopAll, ...hint(a.hotkeys?.stopSounds) }
        ] satisfies MenuItemConstructorOptions[])
      : []),
    // sounds: end
    // battery: begin (one item per wireless device that is on; a click opens the Battery page)
    ...(a.batteryLines?.() ?? []).map<MenuItemConstructorOptions>((line) => ({ label: menuText(line), click: () => a.openPage?.('battery') })),
    // battery: end
    { type: 'separator' },
    // mic: begin (entries come from src/main/mic/tray-items.ts; empty when the feature has none)
    ...(extra.length > 0 ? [...extra, { type: 'separator' } as MenuItemConstructorOptions] : []),
    // mic: end
    { label: t('tray.quit'), click: a.quit }
  ]
}

export function createTray(iconPath: string, onClick: () => void): Tray {
  const tray = new Tray(iconPath)
  tray.setToolTip(APP_NAME)
  tray.on('click', onClick)
  return tray
}

export function updateTray(tray: Tray, status: AppStatus, data: AppData, a: TrayActions, extra: MenuItemConstructorOptions[] = []): void {
  tray.setContextMenu(Menu.buildFromTemplate(buildTrayMenu(status, data, a, extra)))
  tray.setToolTip([APP_NAME, bypassLabel(status, data), ...(a.batteryLines?.() ?? [])].join('\n')) // battery: its lines come last
}
