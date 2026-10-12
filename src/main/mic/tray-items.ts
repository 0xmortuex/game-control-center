/** The microphone entries of the tray menu: a status line, Start/Stop, and a preset submenu. Pure, so it is unit tested. */
import type { MenuItemConstructorOptions } from 'electron'
import { MIC_PRESET_NAMES, type MicPresetName, type MicStatus } from '../../shared/mic'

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
      return 'Microphone: starting'
    case 'restarting':
      return 'Microphone: restarting after a problem'
    case 'stopping':
      return 'Microphone: stopping'
    case 'failed':
      return 'Microphone: engine failed (open the app)'
    case 'idle':
    case 'ready':
      break
  }
  if (status.running) return `Microphone: processing (${s.preset})`
  if (status.conflict && status.conflict.processes.length > 0 && !status.safeMode) return 'Microphone: micboost.exe is running'
  if (status.engine.path === null) return 'Microphone: engine not found'
  return 'Microphone: off'
}

export function buildMicTrayItems(s: MicTrayState, a: MicTrayActions): MenuItemConstructorOptions[] {
  const { status } = s
  const busy = status.phase === 'starting' || status.phase === 'stopping' || status.phase === 'restarting'
  const blocked = (status.conflict?.processes.length ?? 0) > 0 && !status.safeMode
  const canStart = !busy && !status.running && !blocked && status.engine.path !== null
  const items: MenuItemConstructorOptions[] = [
    { label: micTrayLabel(s), enabled: false },
    status.running
      ? { label: 'Stop microphone processing', enabled: status.phase === 'ready', click: a.stop }
      : { label: 'Start microphone processing', enabled: canStart, click: a.start },
    {
      label: 'Microphone preset',
      submenu: MIC_PRESET_NAMES.map<MenuItemConstructorOptions>((name) => ({
        label: name,
        type: 'radio',
        checked: s.preset === name,
        enabled: !busy,
        click: () => a.setPreset(name)
      }))
    }
  ]
  return items
}
