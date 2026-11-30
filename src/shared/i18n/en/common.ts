/** English texts of the "common" area: words shared by every page (components/ui.tsx, components/status.tsx, state.tsx). */
import type { AreaCatalog } from '../types'

export const common = {
  working: 'Working',
  loading: 'Loading',
  details: 'Details',
  dismiss: 'Dismiss',
  save: 'Save',
  disabledInSafeMode: 'Disabled in safe mode.',
  hotkeyAria: '{label}: {keys}. Press Enter, then the new key combination.',
  hotkeyRecording: 'Press a combination with Ctrl, Alt or Shift... (Esc cancels)',
  loadFailed: 'Could not load the app state',
  'bypass.running': 'Running',
  'bypass.external': 'Running outside the app',
  'bypass.starting': 'Starting',
  'bypass.stopping': 'Stopping',
  'bypass.error': 'Error',
  'bypass.stopped': 'Off',
  'helper.safeMode': 'Safe mode',
  'helper.notInstalled': 'Not set up',
  'helper.installed': 'Ready (not running)',
  'helper.starting': 'Starting',
  'helper.connected': 'Connected',
  'helper.error': 'Error'
} as const satisfies AreaCatalog
