/** Argument validation for the battery:* IPC channels (merged into ipcArgSchemas by ipc-validation.ts). */
import { z } from 'zod'
import { batterySettingsPatchSchema } from '../../shared/battery'
import type { BatteryChannel, InvokeMap } from '../../shared/ipc'

const none = z.tuple([])

export const batteryIpcArgSchemas: { [C in BatteryChannel]: z.ZodType<InvokeMap[C]['args']> } = {
  'battery:get': none,
  'battery:refresh': none,
  'battery:set': z.tuple([batterySettingsPatchSchema.strict()]),
  'battery:resetBroken': none
}
