/**
 * The hidden sound player (its own page, see src/main/sounds/engine-window.ts).
 *
 * Playback uses Web Audio: the file is decoded once to an AudioBuffer, and every output device
 * gets its own AudioContext opened on that device (sinkId), so one sound can play on the virtual
 * cable and on the headphones at the same time, each with its own gain. Trim and loop are exact
 * sample offsets on the AudioBufferSourceNode.
 */
import { PlaybackController, PlaybackError, type AudioBackend, type StartVoiceParams, type VoiceHandle } from '../../shared/sound-player'
import { i18nFor, type Language } from '../../shared/i18n'
import { peaksFromChannels } from '../../shared/sound-trim'
import type { OutputDevice } from '../../shared/sound-devices'
import type { EngineDevicesResult, EnginePeaksResult, EnginePlayResult, EngineRequest, SoundsEngineApi } from '../../shared/sounds-engine'

declare global {
  interface Window {
    soundsEngine: SoundsEngineApi
  }
}

class NeedBytesError extends Error {
  override name = 'NeedBytesError'
}

/** Decoded audio kept for the sounds played lately: about 600 MB of samples at most. */
const CACHE_LIMIT_BYTES = 600 * 1024 * 1024

function bytesOf(b: AudioBuffer): number {
  return b.length * b.numberOfChannels * 4
}

class WebAudioBackend implements AudioBackend {
  /** The language of the last play request (for the messages this window writes). */
  lang: Language = 'en'
  private readonly contexts = new Map<string, AudioContext>()
  private readonly cache = new Map<string, AudioBuffer>()
  private readonly decoder = new OfflineAudioContext(2, 1, 48000)

  cached(signature: string): AudioBuffer | null {
    const b = this.cache.get(signature)
    if (!b) return null
    // Most recently used goes last.
    this.cache.delete(signature)
    this.cache.set(signature, b)
    return b
  }

  async decode(signature: string, bytes: Uint8Array): Promise<AudioBuffer> {
    const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
    const buffer = await this.decoder.decodeAudioData(copy)
    this.cache.set(signature, buffer)
    let total = 0
    for (const b of this.cache.values()) total += bytesOf(b)
    for (const key of [...this.cache.keys()]) {
      if (total <= CACHE_LIMIT_BYTES || key === signature) break
      const old = this.cache.get(key)
      this.cache.delete(key)
      total -= old ? bytesOf(old) : 0
    }
    return buffer
  }

  async listOutputs(): Promise<OutputDevice[]> {
    const all = await navigator.mediaDevices.enumerateDevices()
    return all.filter((d) => d.kind === 'audiooutput').map((d) => ({ deviceId: d.deviceId, label: d.label }))
  }

  private async contextFor(sinkId: string): Promise<AudioContext> {
    let ctx = this.contexts.get(sinkId)
    if (!ctx || ctx.state === 'closed') {
      const options: AudioContextOptions & { sinkId?: string } = { latencyHint: 'interactive' }
      if (sinkId !== '') options.sinkId = sinkId
      ctx = new AudioContext(options)
      this.contexts.set(sinkId, ctx)
    }
    if (ctx.state === 'suspended') await ctx.resume()
    return ctx
  }

  async startVoice(p: StartVoiceParams): Promise<VoiceHandle> {
    const buffer = this.cached(p.signature)
    if (!buffer) throw new Error(i18nFor(this.lang).t('sounds.player.notInMemory'))
    const ctx = await this.contextFor(p.sinkId)
    const source = ctx.createBufferSource()
    source.buffer = buffer
    const gain = ctx.createGain()
    gain.gain.value = p.gain
    source.connect(gain).connect(ctx.destination)
    if (p.loop) {
      source.loop = true
      source.loopStart = p.offsetSec
      source.loopEnd = p.lengthSec === null ? buffer.duration : p.offsetSec + p.lengthSec
      source.start(0, p.offsetSec)
    } else if (p.lengthSec === null) {
      source.start(0, p.offsetSec)
    } else {
      source.start(0, p.offsetSec, p.lengthSec)
    }
    source.onended = () => {
      source.disconnect()
      gain.disconnect()
      p.onEnded()
    }
    return {
      stop: () => {
        try {
          source.stop()
        } catch {
          // Already stopped: its "ended" event has fired or is about to.
        }
      }
    }
  }
}

const backend = new WebAudioBackend()
const controller = new PlaybackController(backend, (s) => window.soundsEngine.emit({ type: 'state', playing: s.playing }))

async function bufferFor(signature: string, bytes: Uint8Array | null): Promise<AudioBuffer> {
  const hit = backend.cached(signature)
  if (hit) return hit
  if (bytes === null) throw new NeedBytesError('need bytes')
  return backend.decode(signature, bytes)
}

async function handle(req: EngineRequest): Promise<unknown> {
  switch (req.type) {
    case 'devices': {
      const devices = await backend.listOutputs()
      const r: EngineDevicesResult = { devices, labelsHidden: devices.length > 0 && devices.every((d) => d.label === '') }
      return r
    }
    case 'play': {
      // This window has no language setting: the main process says it with every play request.
      backend.lang = req.params.lang
      const buffer = await bufferFor(req.params.signature, req.bytes)
      const durationMs = Math.max(1, Math.round(buffer.duration * 1000))
      const res = await controller.play({
        soundId: req.params.soundId,
        signature: req.params.signature,
        volume: req.params.volume,
        loop: req.params.loop,
        trimStartMs: req.params.trimStartMs,
        trimEndMs: req.params.trimEndMs,
        durationMs,
        settings: req.params.settings,
        lang: req.params.lang
      })
      const r: EnginePlayResult = { warnings: res.warnings, durationMs }
      return r
    }
    case 'peaks': {
      const buffer = await bufferFor(req.signature, req.bytes)
      const channels: Float32Array[] = []
      for (let c = 0; c < buffer.numberOfChannels; c++) channels.push(buffer.getChannelData(c))
      const r: EnginePeaksResult = { peaks: peaksFromChannels(channels, req.buckets), durationMs: Math.max(1, Math.round(buffer.duration * 1000)) }
      return r
    }
    case 'stop':
      controller.stop(req.soundId)
      return null
    case 'stopAll':
      controller.stopAll()
      return null
  }
}

window.soundsEngine.onRequest((reqId, req) => {
  handle(req).then(
    (result) => window.soundsEngine.respond({ reqId, ok: true, result }),
    (err: unknown) => {
      const message = err instanceof Error ? err.message : String(err)
      const code = err instanceof NeedBytesError ? 'need-bytes' : 'error'
      window.soundsEngine.respond({ reqId, ok: false, code, message: err instanceof PlaybackError || code === 'need-bytes' ? message : `${req.type}: ${message}` })
    }
  )
})
navigator.mediaDevices.addEventListener('devicechange', () => window.soundsEngine.emit({ type: 'devices-changed' }))
window.addEventListener('unhandledrejection', (e) => window.soundsEngine.emit({ type: 'error', message: String(e.reason) }))
window.soundsEngine.ready()
