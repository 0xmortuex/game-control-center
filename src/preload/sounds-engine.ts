/**
 * Preload of the hidden sound player page only: window.soundsEngine. It has no access to
 * window.gcc and the main window's channels; it can answer requests and report state.
 */
import { contextBridge, ipcRenderer } from 'electron'
import { ENGINE_EVENT, ENGINE_READY, ENGINE_REQUEST, ENGINE_RESPONSE, type EngineEvent, type EngineRequest, type EngineResponse, type SoundsEngineApi } from '../shared/sounds-engine'

const api: SoundsEngineApi = {
  onRequest(handler: (reqId: number, request: EngineRequest) => void) {
    ipcRenderer.on(ENGINE_REQUEST, (_e, reqId: number, request: EngineRequest) => handler(reqId, request))
  },
  respond(response: EngineResponse) {
    ipcRenderer.send(ENGINE_RESPONSE, response)
  },
  emit(event: EngineEvent) {
    ipcRenderer.send(ENGINE_EVENT, event)
  },
  ready() {
    ipcRenderer.send(ENGINE_READY)
  }
}

contextBridge.exposeInMainWorld('soundsEngine', api)
