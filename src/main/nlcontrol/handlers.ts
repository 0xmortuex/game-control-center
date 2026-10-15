/** The nl:* IPC handlers. Thin: the validated arguments go straight to the service. */
// nlcontrol: begin
import type { InvokeMap, NlChannel } from '../../shared/ipc'
import type { NlControlService } from './service'

export type NlHandlers = {
  [C in NlChannel]: (...args: InvokeMap[C]['args']) => Promise<InvokeMap[C]['result']> | InvokeMap[C]['result']
}

export function createNlHandlers(nl: NlControlService): NlHandlers {
  return {
    'nl:interpret': (text) => nl.interpret(text),
    'nl:run': (planId, steps) => nl.run(planId, steps),
    'nl:undo': (runId) => nl.undo(runId),
    'nl:assist': () => nl.assistState(),
    'nl:setModel': (model) => nl.setModel(model),
    'nl:resetBroken': () => {
      nl.resetBroken()
    }
  }
}
// nlcontrol: end
