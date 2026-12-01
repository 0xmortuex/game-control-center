/** The setup:* IPC handlers. Thin: they go straight to the service. */
import type { InvokeMap, SetupChannel } from '../../shared/ipc'
import type { SetupChecksService } from './service'

export type SetupHandlers = {
  [C in SetupChannel]: (...args: InvokeMap[C]['args']) => Promise<InvokeMap[C]['result']> | InvokeMap[C]['result']
}

export function createSetupHandlers(service: SetupChecksService): SetupHandlers {
  return {
    'setup:checks': () => service.get(),
    'setup:checksRefresh': () => service.refresh()
  }
}
