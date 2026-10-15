/** Argument validation for the nl:* IPC channels (merged into ipcArgSchemas by ipc-validation.ts). */
// nlcontrol: begin
import { z } from 'zod'
import type { InvokeMap, NlChannel } from '../../shared/ipc'
import { nlTextSchema, NL_MAX_STEPS } from '../../shared/nlcontrol'

const none = z.tuple([])

export const nlIpcArgSchemas: { [C in NlChannel]: z.ZodType<InvokeMap[C]['args']> } = {
  'nl:interpret': z.tuple([nlTextSchema]),
  'nl:run': z.tuple([z.string().min(1).max(80), z.array(z.number().int().min(0).max(NL_MAX_STEPS)).min(1).max(NL_MAX_STEPS)]),
  'nl:undo': z.tuple([z.string().min(1).max(80)]),
  'nl:assist': none,
  'nl:setModel': z.tuple([z.string().min(1).max(120).nullable()]),
  'nl:resetBroken': none
}
// nlcontrol: end
