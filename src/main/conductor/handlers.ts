/** The conductor:* IPC handlers. Thin: the validated arguments go straight to the service and the controller. */
// conductor: begin
import type { ConductorChannel, InvokeMap } from '../../shared/ipc'
import type { ConductorService } from './service'

export type ConductorHandlers = {
  [C in ConductorChannel]: (...args: InvokeMap[C]['args']) => Promise<InvokeMap[C]['result']> | InvokeMap[C]['result']
}

export interface ConductorHandlerDeps {
  service: ConductorService
  sheet(gameId: string): InvokeMap['conductor:sheet']['result']
}

export function createConductorHandlers(d: ConductorHandlerDeps): ConductorHandlers {
  return {
    'conductor:sheet': (gameId) => d.sheet(gameId),
    'conductor:set': (gameId, patch) => {
      d.service.setChoice(gameId, patch)
      return d.sheet(gameId)
    },
    'conductor:reset': (gameId) => {
      d.service.resetChoice(gameId)
      return d.sheet(gameId)
    }
  }
}
// conductor: end
