/**
 * Sandboxed preload: exposes window.gcc with an allow-list of channels.
 * Arguments are validated again in the main process; this is only the door.
 */
import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron'
import { EVENT_CHANNELS, INVOKE_CHANNELS, type EventChannel, type EventMap, type GccApi, type InvokeChannel } from '../shared/ipc'

const invokeAllowed = new Set<string>(INVOKE_CHANNELS)
const eventAllowed = new Set<string>(EVENT_CHANNELS)

const api: GccApi = {
  invoke(channel: InvokeChannel, ...args: unknown[]) {
    if (!invokeAllowed.has(channel)) return Promise.reject(new Error(`IPC channel not allowed: ${channel}`))
    return ipcRenderer.invoke(channel, ...args)
  },
  on<E extends EventChannel>(channel: E, listener: (payload: EventMap[E]) => void) {
    if (!eventAllowed.has(channel)) throw new Error(`IPC event not allowed: ${channel}`)
    const wrapped = (_e: IpcRendererEvent, payload: EventMap[E]): void => listener(payload)
    ipcRenderer.on(channel, wrapped)
    return () => {
      ipcRenderer.removeListener(channel, wrapped)
    }
  },
  // sounds: begin
  pathForFile(file: unknown) {
    return webUtils.getPathForFile(file as File)
  }
  // sounds: end
} as GccApi

contextBridge.exposeInMainWorld('gcc', api)
