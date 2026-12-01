/** Argument validation for the setup:* IPC channels (merged into ipcArgSchemas by ipc-validation.ts). */
import { z } from 'zod'
import type { InvokeMap, SetupChannel } from '../../shared/ipc'

const none = z.tuple([])

export const setupIpcArgSchemas: { [C in SetupChannel]: z.ZodType<InvokeMap[C]['args']> } = {
  'setup:checks': none,
  'setup:checksRefresh': none
}
