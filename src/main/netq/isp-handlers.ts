/** The isp:* IPC handlers. Thin: the validated arguments go straight to IspService. */
// isp: begin
import type { InvokeMap, IspChannel } from '../../shared/ipc'
import type { IspService } from './isp-service'

export type IspHandlers = {
  [C in IspChannel]: (...args: InvokeMap[C]['args']) => Promise<InvokeMap[C]['result']> | InvokeMap[C]['result']
}

export function createIspHandlers(isp: IspService): IspHandlers {
  return {
    'isp:get': () => isp.snapshot(),
    'isp:setRetention': (days) => isp.setRetention(days),
    'isp:clear': () => isp.clear(),
    'isp:route': (req) => isp.runRoute(req),
    'isp:routeCancel': () => isp.cancelRoute(),
    'isp:report': (options) => isp.makeReport(options)
  }
}
// isp: end
