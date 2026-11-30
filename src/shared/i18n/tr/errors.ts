/** Turkish texts of the "errors" area: exactly the keys of ../en/errors.ts. Style guide and glossary: docs/I18N.md. */
import type { AreaTranslation } from '../types'
import type { errors as en } from '../en/errors'

export const errors = {} satisfies AreaTranslation<typeof en>
