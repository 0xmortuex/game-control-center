/** The deps:* IPC handlers. Thin: the validated arguments go straight to the service. */
import type { DepsChannel, InvokeMap } from '../../shared/ipc'
import type { DepsService } from './service'

export type DepsHandlers = {
  [C in DepsChannel]: (...args: InvokeMap[C]['args']) => Promise<InvokeMap[C]['result']> | InvokeMap[C]['result']
}

export function createDepsHandlers(deps: DepsService): DepsHandlers {
  return {
    'deps:status': (id) => deps.status(id),
    'deps:download': (id) => deps.download(id),
    'deps:cancel': (id) => deps.cancel(id),
    'deps:install': (id) => deps.install(id),
    'deps:recheck': (id) => deps.recheck(id),
    'deps:open': (id, link) => deps.open(id, link)
  }
}
