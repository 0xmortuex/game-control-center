/** The blackbox:* IPC handlers. Thin: the validated arguments go straight to the service. */
import type { BlackboxChannel, InvokeMap } from '../../shared/ipc'
import type { BlackBoxService } from './service'

export type BlackboxHandlers = {
  [C in BlackboxChannel]: (...args: InvokeMap[C]['args']) => Promise<InvokeMap[C]['result']> | InvokeMap[C]['result']
}

export function createBlackboxHandlers(service: BlackBoxService): BlackboxHandlers {
  return {
    'blackbox:get': () => service.snapshot(),
    'blackbox:set': (patch) => service.setSettings(patch),
    'blackbox:events': (q) => service.events(q),
    'blackbox:openFolder': () => service.openFolder(),
    'blackbox:clear': () => service.clear(),
    'blackbox:resetBroken': () => service.resetBroken()
  }
}
