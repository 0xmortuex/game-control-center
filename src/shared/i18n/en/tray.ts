/** English texts of the "tray" area: the tray icon's menu and tooltip (src/main/tray.ts). */
import type { AreaCatalog } from '../types'

export const tray = {
  open: 'Open {app}',
  'bypass.running': 'Bypass: {name} (PID {pid})',
  'bypass.runningName': 'running',
  'bypass.external': 'Bypass: running outside the app (PID {pids})',
  'bypass.starting': 'Bypass: starting',
  'bypass.stopping': 'Bypass: stopping',
  'bypass.error': 'Bypass: error (open the app)',
  'bypass.stopped': 'Bypass: off',
  startProfile: 'Start {name}',
  stopBypass: 'Stop bypass',
  overlay: 'Overlay',
  crosshair: 'Crosshair',
  gamma: 'Gamma light',
  restoreBoost: 'Restore boost now',
  audio: 'Audio: microphone and sounds',
  soundHotkeys: 'Sound hotkeys',
  stopSounds: 'Stop all sounds',
  quit: 'Quit (restores everything)'
} as const satisfies AreaCatalog
