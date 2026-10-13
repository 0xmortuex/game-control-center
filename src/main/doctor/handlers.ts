/** The doctor:* IPC handlers. Thin: the validated arguments go straight to DoctorService. */
import type { DoctorChannel, InvokeMap } from '../../shared/ipc'
import type { DoctorService } from './service'

export type DoctorHandlers = {
  [C in DoctorChannel]: (...args: InvokeMap[C]['args']) => Promise<InvokeMap[C]['result']> | InvokeMap[C]['result']
}

export function createDoctorHandlers(doctor: DoctorService): DoctorHandlers {
  return {
    'doctor:run': () => doctor.run(),
    'doctor:backupExport': () => doctor.exportBackup(),
    'doctor:backupPreview': () => doctor.previewRestore(),
    'doctor:backupApply': (id) => doctor.applyRestore(id),
    'doctor:backupCancel': () => doctor.cancelRestore(),
    'doctor:diagnostics': () => doctor.writeDiagnostics(),
    'doctor:fpsDiag': () => doctor.fpsDiag(),
    'doctor:fpsTest': () => doctor.fpsTest()
  }
}
