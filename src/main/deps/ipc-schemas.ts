/** Argument validation for the deps:* IPC channels (merged into ipcArgSchemas by ipc-validation.ts). Only ids and link names: never a URL or a path. */
import { z } from 'zod'
import { DEP_IDS, DEP_LINKS } from '../../shared/deps'
import type { DepsChannel, InvokeMap } from '../../shared/ipc'

const depId = z.enum(DEP_IDS)

export const depsIpcArgSchemas: { [C in DepsChannel]: z.ZodType<InvokeMap[C]['args']> } = {
  'deps:status': z.tuple([depId]),
  'deps:download': z.tuple([depId]),
  'deps:cancel': z.tuple([depId]),
  'deps:install': z.tuple([depId]),
  'deps:recheck': z.tuple([depId]),
  'deps:open': z.tuple([depId, z.enum(DEP_LINKS)])
}
