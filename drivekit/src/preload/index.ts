import { contextBridge, ipcRenderer } from 'electron'

const INVOKE = new Set([
  'app:info',
  'disks:list',
  'source:open-image',
  'source:open-disk',
  'scan:start',
  'scan:cancel',
  'scan:query',
  'file:preview',
  'recover:pick-folder',
  'recover:start',
  'shell:open-folder'
])
const EVENTS = new Set(['scan-progress', 'scan-done', 'recover-progress'])
// Feature modules own every channel that starts with "<id>:" and every event that starts with "<id>-".
const MODULE_IDS = ['repair', 'backup', 'partitions', 'clone', 'bootable', 'transfer', 'raid']
const moduleChannel = (c: string) => MODULE_IDS.some((id) => c.startsWith(`${id}:`))
const moduleEvent = (e: string) => MODULE_IDS.some((id) => e.startsWith(`${id}-`))

contextBridge.exposeInMainWorld('drivekit', {
  invoke(channel: string, ...args: unknown[]): Promise<unknown> {
    if (!INVOKE.has(channel) && !moduleChannel(channel)) return Promise.reject(new Error(`Unknown channel ${channel}`))
    return ipcRenderer.invoke(channel, ...args)
  },
  on(event: string, cb: (data: unknown) => void): () => void {
    if (!EVENTS.has(event) && !moduleEvent(event)) throw new Error(`Unknown event ${event}`)
    const h = (_e: unknown, data: unknown) => cb(data)
    ipcRenderer.on(event, h)
    return () => ipcRenderer.off(event, h)
  }
})
