/** Turkish texts of the "sounds" area: exactly the keys of ../en/sounds.ts. Style guide and glossary: docs/I18N.md. */
import type { AreaTranslation } from '../types'
import type { sounds as en } from '../en/sounds'

export const sounds = {} satisfies AreaTranslation<typeof en>
