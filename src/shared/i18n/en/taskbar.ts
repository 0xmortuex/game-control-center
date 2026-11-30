/** English texts of the "taskbar" area: the battery bar on the Windows taskbar (taskbar.tsx, taskbar.html). */
import type { AreaCatalog } from '../types'

export const taskbar = {
  title: 'Battery on the taskbar',
  headset: 'Headset',
  mouse: 'Mouse',
  charging: 'charging'
} as const satisfies AreaCatalog
