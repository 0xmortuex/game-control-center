/** Argument validation for the acgate:* IPC channels (merged into ipcArgSchemas by ipc-validation.ts). */
import { z } from 'zod'
import type { AcgateChannel, InvokeMap } from '../../shared/ipc'
import { idSchema } from '../../shared/schemas'

const none = z.tuple([])

export const acgateIpcArgSchemas: { [C in AcgateChannel]: z.ZodType<InvokeMap[C]['args']> } = {
  'acgate:table': none,
  'acgate:scanDrivers': none,
  'acgate:skipSession': z.tuple([idSchema])
}
