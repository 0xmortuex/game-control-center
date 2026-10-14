/** Argument validation for the startup:*, display:* and notifications:* IPC channels (merged into ipcArgSchemas by ipc-validation.ts). */
import { z } from 'zod'
import { hasControlChar } from '../../shared/extras'
import type { ExtrasChannel, InvokeMap } from '../../shared/ipc'

const none = z.tuple([])
const id = z.string().min(1).max(64)
// `${source}:${name}`: the name is a registry value or file name, so it is bounded and has no control characters.
const startupEntryId = z
  .string()
  .min(3)
  .max(600)
  .refine((s) => !hasControlChar(s), 'an entry id has no control characters')

export const extrasIpcArgSchemas: { [C in ExtrasChannel]: z.ZodType<InvokeMap[C]['args']> } = {
  'startup:list': none,
  'startup:set': z.tuple([startupEntryId, z.boolean()]),
  'startup:undo': z.tuple([id]),
  'display:get': none,
  'display:setGame': z.tuple([id, z.number().int().min(24).max(1000).nullable()]),
  'notifications:get': none,
  'notifications:markRead': z.tuple([id.nullable()]),
  'notifications:clear': none,
  'notifications:resetBroken': none
}
