/** Argument validation for the tools:* IPC channels (merged into ipcArgSchemas by ipc-validation.ts). */
import { z } from 'zod'
import type { InvokeMap, ToolsChannel } from '../../shared/ipc'
import { CLEAN_CATEGORY_IDS, CLEAN_MODES, LAUNCHER_IDS } from '../../shared/tools'
import { MAX_TRIM_ITEMS } from './memory'

const none = z.tuple([])
const nodeId = z.number().int().min(0).max(100_000_000)
const actionNodeId = z.number().int().min(1).max(100_000_000)
const category = z.enum(CLEAN_CATEGORY_IDS)

export const toolsIpcArgSchemas: { [C in ToolsChannel]: z.ZodType<InvokeMap[C]['args']> } = {
  'tools:launchers': none,
  'tools:launch': z.tuple([z.enum(LAUNCHER_IDS)]),
  'tools:cleanScan': none,
  'tools:cleanCancel': none,
  'tools:cleanFiles': z.tuple([z.string().regex(/^scan-\d{1,9}$/), category]),
  'tools:cleanState': none,
  'tools:cleanRun': z.tuple([
    z.string().regex(/^scan-\d{1,9}$/),
    z.array(category).min(1).max(CLEAN_CATEGORY_IDS.length).refine((a) => new Set(a).size === a.length, 'a category was listed twice'),
    z.number().int().nonnegative(),
    z.number().int().nonnegative(),
    z.enum(CLEAN_MODES)
  ]),
  'tools:cleanLog': none,
  'tools:recycleEmpty': none,
  'tools:spaceDrives': none,
  'tools:spacePick': none,
  'tools:spaceScan': z.tuple([z.string().min(3).max(1024)]),
  'tools:spaceView': z.tuple([nodeId]),
  'tools:spaceLargest': none,
  'tools:spaceTrash': z.tuple([actionNodeId]),
  'tools:spaceReveal': z.tuple([actionNodeId]),
  'tools:memory': none,
  'tools:trim': z.tuple([
    z
      .array(z.object({ pid: z.number().int().min(5).max(0x7fffffff), name: z.string().min(1).max(260) }).strict())
      .min(1)
      .max(MAX_TRIM_ITEMS)
  ])
}
