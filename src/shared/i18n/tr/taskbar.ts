/** Turkish texts of the "taskbar" area: exactly the keys of ../en/taskbar.ts. Style guide and glossary: docs/I18N.md. */
import type { AreaTranslation } from '../types'
import type { taskbar as en } from '../en/taskbar'

export const taskbar = {
  title: 'Görev çubuğunda pil',
  headset: 'Kulaklık',
  mouse: 'Fare',
  charging: 'şarj oluyor'
} satisfies AreaTranslation<typeof en>
