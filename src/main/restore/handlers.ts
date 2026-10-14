/** The restore:* IPC handlers. Thin: the validated arguments go straight to the services. */
import type { InvokeMap, RestoreChannel } from '../../shared/ipc'
import type { DoctorService } from '../doctor/service'
import type { ChangeJournal } from './journal'
import type { RestoreService } from './service'

export type RestoreHandlers = {
  [C in RestoreChannel]: (...args: InvokeMap[C]['args']) => Promise<InvokeMap[C]['result']> | InvokeMap[C]['result']
}

export function createRestoreHandlers(restore: RestoreService, journal: ChangeJournal, doctor: DoctorService): RestoreHandlers {
  return {
    'restore:get': () => restore.snapshot(),
    'restore:inspect': (id) => restore.inspect(id),
    'restore:undo': (ids, force) => restore.undoMany(ids, { force }),
    'restore:previewPutBack': () => restore.previewPutBack(),
    'restore:putBack': () => restore.putBack(),
    'restore:export': () => doctor.writeRestoreReport(),
    'restore:resetBroken': () => {
      journal.resetBroken()
      return restore.snapshot()
    }
  }
}
