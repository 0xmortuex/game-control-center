/** Argument validation for the saferun:* IPC channels (merged into ipcArgSchemas by ipc-validation.ts). */
import { z } from 'zod'
import type { InvokeMap, SaferunChannel } from '../../shared/ipc'
import { RUN_ID_RE, startOptionsSchema } from '../../shared/saferun'

const none = z.tuple([])
const runId = z.string().regex(RUN_ID_RE)

export const saferunIpcArgSchemas: { [C in SaferunChannel]: z.ZodType<InvokeMap[C]['args']> } = {
  'saferun:get': none,
  'saferun:recheck': none,
  'saferun:pick': none,
  'saferun:start': z.tuple([startOptionsSchema]),
  'saferun:cancel': none,
  'saferun:report': z.tuple([runId]),
  'saferun:remove': z.tuple([runId]),
  'saferun:export': z.tuple([runId]),
  'saferun:resetBroken': none
}
