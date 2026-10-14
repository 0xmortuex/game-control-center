/** Argument validation for the blackbox:* IPC channels (merged into ipcArgSchemas by ipc-validation.ts). */
import { z } from 'zod'
import { blackBoxQuerySchema, blackBoxSettingsPatchSchema } from '../../shared/blackbox'
import type { BlackboxChannel, InvokeMap } from '../../shared/ipc'

const none = z.tuple([])

export const blackboxIpcArgSchemas: { [C in BlackboxChannel]: z.ZodType<InvokeMap[C]['args']> } = {
  'blackbox:get': none,
  'blackbox:set': z.tuple([blackBoxSettingsPatchSchema]),
  'blackbox:events': z.tuple([blackBoxQuerySchema]),
  'blackbox:openFolder': none,
  'blackbox:clear': none,
  'blackbox:resetBroken': none
}
