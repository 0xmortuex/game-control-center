/** Argument validation for the conductor:* IPC channels (merged into ipcArgSchemas by ipc-validation.ts). */
// conductor: begin
import { z } from 'zod'
import { MOVABLE_STEPS, SWITCHABLE_STEPS } from '../../shared/conductor'
import type { ConductorChannel, InvokeMap } from '../../shared/ipc'
import { idSchema } from '../../shared/schemas'

const patch = z.object({
  off: z.array(z.enum(SWITCHABLE_STEPS)).max(12).optional(),
  order: z.array(z.enum(MOVABLE_STEPS)).max(12).optional()
})

export const conductorIpcArgSchemas: { [C in ConductorChannel]: z.ZodType<InvokeMap[C]['args']> } = {
  'conductor:sheet': z.tuple([idSchema]),
  'conductor:set': z.tuple([idSchema, patch]),
  'conductor:reset': z.tuple([idSchema])
}
// conductor: end
