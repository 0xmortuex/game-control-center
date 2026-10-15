/** Argument validation for the doctor:* IPC channels (merged into ipcArgSchemas by ipc-validation.ts). */
import { z } from 'zod'
import type { DoctorChannel, InvokeMap } from '../../shared/ipc'

const none = z.tuple([])

export const doctorIpcArgSchemas: { [C in DoctorChannel]: z.ZodType<InvokeMap[C]['args']> } = {
  'doctor:run': none,
  'doctor:backupExport': none,
  'doctor:backupPreview': none,
  'doctor:backupApply': z.tuple([z.string().regex(/^restore-\d{1,9}$/)]),
  'doctor:backupCancel': none,
  'doctor:diagnostics': none,
  'doctor:fpsDiag': none,
  'doctor:fpsTest': none,
  'doctor:health': none, // health
  'doctor:healthRefresh': none // health
}
