/** The saferun:* IPC handlers. Thin: the validated arguments go straight to the service. */
import type { InvokeMap, SaferunChannel } from '../../shared/ipc'
import type { SafeRunService } from './service'

export type SaferunHandlers = {
  [C in SaferunChannel]: (...args: InvokeMap[C]['args']) => Promise<InvokeMap[C]['result']> | InvokeMap[C]['result']
}

export function createSaferunHandlers(service: SafeRunService): SaferunHandlers {
  return {
    'saferun:get': () => service.snapshot(),
    'saferun:recheck': () => service.snapshot(true),
    'saferun:pick': () => service.pick(),
    'saferun:start': (opts) => service.start(opts),
    'saferun:cancel': () => service.cancel(),
    'saferun:report': (id) => service.report(id),
    'saferun:remove': (id) => service.remove(id),
    'saferun:export': (id) => service.exportText(id),
    'saferun:resetBroken': () => service.resetBroken()
  }
}
