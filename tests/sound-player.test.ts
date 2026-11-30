import { describe, expect, it } from 'vitest'
import { createDefaultSoundsFile } from '../src/shared/sounds'
import { PlaybackController, type AudioBackend, type PlayRequest, type PlaybackState, type StartVoiceParams } from '../src/shared/sound-player'
import type { OutputDevice } from '../src/shared/sound-devices'

const DEVICES: OutputDevice[] = [
  { deviceId: 'default', label: 'Default - Speakers (Realtek Audio)' },
  { deviceId: 'id-cable', label: 'CABLE Input (VB-Audio Virtual Cable)' },
  { deviceId: 'id-headset', label: 'Headset (HyperX Cloud)' }
]

class FakeBackend implements AudioBackend {
  devices: OutputDevice[] = DEVICES
  started: StartVoiceParams[] = []
  stopped: string[] = []
  failSink: string | null = null
  private ends = new Map<number, () => void>()
  private n = 0

  listOutputs(): Promise<OutputDevice[]> {
    return Promise.resolve(this.devices)
  }
  startVoice(p: StartVoiceParams): Promise<{ stop(): void }> {
    if (p.sinkId === this.failSink) return Promise.reject(new Error(`cannot open ${p.sinkId}`))
    const id = ++this.n
    this.started.push(p)
    this.ends.set(id, p.onEnded)
    return Promise.resolve({
      stop: () => {
        this.stopped.push(`${p.soundId}@${p.sinkId}`)
        this.ends.delete(id)
        p.onEnded()
      }
    })
  }
  /** The file reached its end on every output. */
  finishAll(): void {
    for (const [id, cb] of [...this.ends]) {
      this.ends.delete(id)
      cb()
    }
  }
}

function request(over: Partial<PlayRequest> = {}): PlayRequest {
  const s = createDefaultSoundsFile().settings
  s.headphones.deviceId = 'id-headset'
  return {
    soundId: 's-a',
    signature: 'sig-a',
    volume: 1,
    loop: false,
    trimStartMs: null,
    trimEndMs: null,
    durationMs: 5000,
    lang: 'en',
    settings: s,
    ...over
  }
}

function setup(): { backend: FakeBackend; ctl: PlaybackController; states: PlaybackState[] } {
  const backend = new FakeBackend()
  const states: PlaybackState[] = []
  const ctl = new PlaybackController(backend, (s) => states.push(s))
  return { backend, ctl, states }
}

describe('PlaybackController', () => {
  it('starts one source per output with trim and loop passed on', async () => {
    const { backend, ctl } = setup()
    const r = await ctl.play(request({ trimStartMs: 1000, trimEndMs: 3000, loop: true }))
    expect(r.warnings).toEqual([])
    expect(backend.started.map((s) => s.sinkId).sort()).toEqual(['id-cable', 'id-headset'])
    for (const s of backend.started) {
      expect(s.offsetSec).toBe(1)
      expect(s.lengthSec).toBe(2)
      expect(s.loop).toBe(true)
    }
    expect(ctl.playing()).toEqual(['s-a'])
  })

  it('reports playing, then idle when the file ends on every output', async () => {
    const { backend, ctl, states } = setup()
    await ctl.play(request())
    expect(states.at(-1)?.playing).toEqual(['s-a'])
    backend.finishAll()
    expect(states.at(-1)?.playing).toEqual([])
    expect(ctl.playing()).toEqual([])
  })

  it('stop-previous stops what plays before the new sound', async () => {
    const { backend, ctl } = setup()
    await ctl.play(request({ soundId: 's-a' }))
    await ctl.play(request({ soundId: 's-b', signature: 'sig-b' }))
    expect(backend.stopped.filter((x) => x.startsWith('s-a'))).toHaveLength(2)
    expect(ctl.playing()).toEqual(['s-b'])
  })

  it('layer keeps the earlier sounds playing', async () => {
    const { ctl } = setup()
    const layered = request()
    layered.settings.overlap = 'layer'
    await ctl.play(layered)
    await ctl.play({ ...layered, soundId: 's-b', signature: 'sig-b' })
    expect(ctl.playing().sort()).toEqual(['s-a', 's-b'])
  })

  it('stop(soundId) stops only that sound; stopAll stops everything', async () => {
    const { ctl } = setup()
    const layered = request()
    layered.settings.overlap = 'layer'
    await ctl.play(layered)
    await ctl.play({ ...layered, soundId: 's-b', signature: 'sig-b' })
    ctl.stop('s-a')
    expect(ctl.playing()).toEqual(['s-b'])
    ctl.stopAll()
    expect(ctl.playing()).toEqual([])
  })

  it('a looping sound keeps playing until it is stopped', async () => {
    const { backend, ctl } = setup()
    await ctl.play(request({ loop: true }))
    expect(ctl.playing()).toEqual(['s-a'])
    ctl.stop('s-a')
    expect(backend.stopped).toHaveLength(2)
    expect(ctl.playing()).toEqual([])
  })

  it('one output failing is a warning and the other output still plays', async () => {
    const { backend, ctl } = setup()
    backend.failSink = 'id-cable'
    const r = await ctl.play(request())
    expect(r.warnings.join(' ')).toMatch(/id-cable|CABLE/)
    expect(backend.started.map((s) => s.sinkId)).toEqual(['id-headset'])
    expect(ctl.playing()).toEqual(['s-a'])
  })

  it('raises when no output can play, naming the problems', async () => {
    const { backend, ctl } = setup()
    backend.devices = [{ deviceId: 'default', label: 'Default - Speakers' }]
    const req = request()
    req.settings.headphones.enabled = false
    await expect(ctl.play(req)).rejects.toThrow(/No virtual cable found/)
    expect(ctl.playing()).toEqual([])
  })

  it('does not stop the sounds that are playing when the new one cannot start', async () => {
    const { backend, ctl } = setup()
    await ctl.play(request({ soundId: 's-a' }))
    backend.failSink = 'id-cable'
    const req = request({ soundId: 's-b', signature: 'sig-b' })
    req.settings.headphones.enabled = false
    await expect(ctl.play(req)).rejects.toThrow()
    expect(ctl.playing()).toEqual(['s-a'])
  })

  it('raises for a trim past the end of the file', async () => {
    const { ctl } = setup()
    await expect(ctl.play(request({ trimStartMs: 9000, durationMs: 5000 }))).rejects.toThrow(/after the end/)
  })
})
