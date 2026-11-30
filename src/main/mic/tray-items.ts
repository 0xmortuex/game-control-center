/** The microphone entries of the tray menu: a status line, Start/Stop, and a preset submenu. Pure, so it is unit tested. */
import type { MenuItemConstructorOptions } from 'electron'
import { MIC_PRESET_NAMES, micPresetLabel, type MicPresetName, type MicStatus } from '../../shared/mic'
import { t } from '../i18n'

export interface MicTrayState {
  status: Pick<MicStatus, 'phase' | 'running' | 'conflict' | 'safeMode' | 'engine' | 'error'>
  preset: string
}

export interface MicTrayActions {
  start: () => void
  stop: () => void
  setPreset: (name: MicPresetName) => void
}

export function micTrayLabel(s: MicTrayState): string {
  const { status } = s
  switch (status.phase) {
    case 'starting':
      return t('mic.tray.starting')
    case 'restarting':
      return t('mic.tray.restarting')
    case 'stopping':
      return t('mic.tray.stopping')
    case 'failed':
      return t('mic.tray.failed')
    case 'idle':
    case 'ready':
      break
  }
  if (status.running) return t('mic.tray.processing', { preset: micPresetLabel(s.preset, t) })
  if (status.conflict && status.conflict.processes.length > 0 && !status.safeMode) return t('mic.tray.conflict')
  if (status.engine.path === null) return t('mic.tray.noEngine')
  return t('mic.tray.off')
}

export function buildMicTrayItems(s: MicTrayState, a: MicTrayActions): MenuItemConstructorOptions[] {
  const { status } = s
  const busy = status.phase === 'starting' || status.phase === 'stopping' || status.phase === 'restarting'
  const blocked = (status.conflict?.processes.length ?? 0) > 0 && !status.safeMode
  const canStart = !busy && !status.running && !blocked && status.engine.path !== null
  const items: MenuItemConstructorOptions[] = [
    { label: micTrayLabel(s), enabled: false },
    status.running
      ? { label: t('mic.tray.stop'), enabled: status.phase === 'ready', click: a.stop }
      : { label: t('mic.tray.start'), enabled: canStart, click: a.start },
    {
      label: t('mic.tray.preset'),
      submenu: MIC_PRESET_NAMES.map<MenuItemConstructorOptions>((name) => ({
        label: micPresetLabel(name, t),
        type: 'radio',
        checked: s.preset === name,
        enabled: !busy,
        click: () => a.setPreset(name)
      }))
    }
  ]
  return items
}
