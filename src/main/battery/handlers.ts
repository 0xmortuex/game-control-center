/** The battery:* IPC handlers. Thin: the validated arguments go straight to the service. */
import type { BatteryChannel, InvokeMap } from '../../shared/ipc'
import type { BatteryService } from './service'

export type BatteryHandlers = {
  [C in BatteryChannel]: (...args: InvokeMap[C]['args']) => Promise<InvokeMap[C]['result']> | InvokeMap[C]['result']
}

export function createBatteryHandlers(battery: BatteryService): BatteryHandlers {
  return {
    'battery:get': () => battery.snapshot(),
    'battery:refresh': () => battery.refresh(),
    'battery:set': (patch) => battery.set(patch),
    'battery:resetBroken': () => battery.resetBroken()
  }
}
