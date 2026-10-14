/** Argument validation for the restore:* IPC channels (merged into ipcArgSchemas by ipc-validation.ts). */
import { z } from 'zod'
import type { InvokeMap, RestoreChannel } from '../../shared/ipc'

const none = z.tuple([])
const entryId = z.string().min(1).max(80)

export const restoreIpcArgSchemas: { [C in RestoreChannel]: z.ZodType<InvokeMap[C]['args']> } = {
  'restore:get': none,
  'restore:inspect': z.tuple([entryId]),
  'restore:undo': z.tuple([z.array(entryId).min(1).max(2000), z.boolean()]),
  'restore:previewPutBack': none,
  'restore:putBack': none,
  'restore:export': none,
  'restore:resetBroken': none
}
