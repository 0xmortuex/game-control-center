/**
 * Messages between the main process and the hidden player window (the "engine").
 * The engine page has its own tiny preload (window.soundsEngine); it never gets window.gcc.
 */
import type { OutputDevice } from './sound-devices'
import type { SoundsSettings } from './sounds'
import type { Language } from './i18n'

export const ENGINE_REQUEST = 'sounds-engine:request'
export const ENGINE_RESPONSE = 'sounds-engine:response'
export const ENGINE_EVENT = 'sounds-engine:event'
export const ENGINE_READY = 'sounds-engine:ready'

export interface EnginePlayParams {
  soundId: string
  /** path|size|modified time of the file: the engine keeps decoded audio by it. */
  signature: string
  volume: number
  loop: boolean
  trimStartMs: number | null
  trimEndMs: number | null
  settings: SoundsSettings
  /** The app's language, for the messages the player window writes (it has no setting of its own). */
  lang: Language
}

export type EngineRequest =
  | { type: 'devices' }
  | { type: 'play'; params: EnginePlayParams; bytes: Uint8Array | null }
  | { type: 'peaks'; signature: string; bytes: Uint8Array | null; buckets: number }
  | { type: 'stop'; soundId: string }
  | { type: 'stopAll' }

export interface EngineDevicesResult {
  devices: OutputDevice[]
  /** Some devices came without a name: the browser has not been allowed to show device names. */
  labelsHidden: boolean
}

export interface EnginePlayResult {
  warnings: string[]
  durationMs: number
}

export interface EnginePeaksResult {
  peaks: number[]
  durationMs: number
}

export type EngineResponse =
  | { reqId: number; ok: true; result: unknown }
  | { reqId: number; ok: false; code: 'need-bytes' | 'error'; message: string }

export type EngineEvent = { type: 'state'; playing: string[] } | { type: 'devices-changed' } | { type: 'error'; message: string }

/** What the engine page's preload exposes (window.soundsEngine). */
export interface SoundsEngineApi {
  /** Register the handler for requests from the main process. */
  onRequest(handler: (reqId: number, request: EngineRequest) => void): void
  respond(response: EngineResponse): void
  emit(event: EngineEvent): void
  ready(): void
}
