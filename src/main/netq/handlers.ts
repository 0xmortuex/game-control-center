/** The netq:* IPC handlers. Thin: the validated arguments go straight to NetqService. */
import type { InvokeMap, NetqChannel } from '../../shared/ipc'
import type { NetqService } from './service'

export type NetqHandlers = {
  [C in NetqChannel]: (...args: InvokeMap[C]['args']) => Promise<InvokeMap[C]['result']> | InvokeMap[C]['result']
}

export function createNetqHandlers(netq: NetqService): NetqHandlers {
  return {
    'netq:get': () => netq.get(),
    'netq:subscribe': (on) => netq.subscribe(on),
    'netq:focusGame': (id) => netq.focusGame(id),
    'netq:addTarget': (input) => netq.addTarget(input),
    'netq:removeTarget': (id) => netq.removeTarget(id),
    'netq:restoreTargets': () => netq.restoreDefaultTargets(),
    'netq:setGameServers': (id, servers) => netq.setGameServers(id, servers),
    'netq:settings': (s) => netq.setSettings(s),
    'netq:dnsBench': () => netq.runDnsBench(),
    'netq:doctor': () => netq.runDoctor()
  }
}
