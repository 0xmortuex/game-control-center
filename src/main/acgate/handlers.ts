/** The acgate:* IPC handlers. Thin: the validated arguments go straight to the services. */
import type { AcgateChannel, InvokeMap } from '../../shared/ipc'
import type { AcGateService } from './service'

export type AcgateHandlers = {
  [C in AcgateChannel]: (...args: InvokeMap[C]['args']) => Promise<InvokeMap[C]['result']> | InvokeMap[C]['result']
}

export interface AcgateHandlerDeps {
  gate: AcGateService
  /** The controller's "skip risky actions this session". */
  skipSession(gameId: string): Promise<InvokeMap['acgate:skipSession']['result']>
}

export function createAcgateHandlers(d: AcgateHandlerDeps): AcgateHandlers {
  return {
    'acgate:table': () => d.gate.table,
    'acgate:scanDrivers': () => d.gate.scan(),
    'acgate:skipSession': (gameId) => d.skipSession(gameId)
  }
}
