/** The tools:* IPC handlers. Thin: the validated arguments go straight to ToolsService. */
import type { InvokeMap, ToolsChannel } from '../../shared/ipc'
import type { ToolsService } from './service'

export type ToolsHandlers = {
  [C in ToolsChannel]: (...args: InvokeMap[C]['args']) => Promise<InvokeMap[C]['result']> | InvokeMap[C]['result']
}

export function createToolsHandlers(tools: ToolsService): ToolsHandlers {
  return {
    'tools:launchers': () => tools.launchers(),
    'tools:launch': (id) => tools.launch(id),
    'tools:cleanScan': () => tools.cleanScan(),
    'tools:cleanCancel': () => tools.cleanCancel(),
    'tools:cleanFiles': (scanId, id) => tools.cleanFiles(scanId, id),
    'tools:cleanState': () => tools.cleanState(),
    'tools:cleanRun': (scanId, ids, count, bytes, mode) => tools.cleanRun(scanId, ids, count, bytes, mode),
    'tools:cleanLog': () => tools.cleanLog(),
    'tools:recycleEmpty': () => tools.emptyRecycleBin(),
    'tools:spaceDrives': () => tools.spaceDrives(),
    'tools:spacePick': () => tools.spacePick(),
    'tools:spaceScan': (p) => tools.spaceScan(p),
    'tools:spaceView': (id) => tools.spaceView(id),
    'tools:spaceLargest': () => tools.spaceLargest(),
    'tools:spaceTrash': (id) => tools.spaceTrash(id),
    'tools:spaceReveal': (id) => tools.spaceReveal(id),
    'tools:memory': () => tools.memory(),
    'tools:trim': (items) => tools.trim(items)
  }
}
