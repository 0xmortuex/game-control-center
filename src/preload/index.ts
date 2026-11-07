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

contextBridge.exposeInMainWorld('drivekit', {
  invoke(channel: string, ...args: unknown[]): Promise<unknown> {
    if (!INVOKE.has(channel)) return Promise.reject(new Error(`Unknown channel ${channel}`))
    return ipcRenderer.invoke(channel, ...args)
  },
  on(event: string, cb: (data: unknown) => void): () => void {
    if (!EVENTS.has(event)) throw new Error(`Unknown event ${event}`)
    const h = (_e: unknown, data: unknown) => cb(data)
    ipcRenderer.on(event, h)
    return () => ipcRenderer.off(event, h)
  }
})
