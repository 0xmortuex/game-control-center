import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  buildGrammar,
  createDefaultVoiceFile,
  decide,
  phraseToAction,
  soundPhrases,
  spokenName,
  voiceFileSchema,
  voicePatchSchema,
  type VoiceAction,
  type VoiceFile
} from '../src/shared/voice'
import { FakeRecogniser } from '../src/main/voice/fake'
import { VoiceService, type VoiceDeps } from '../src/main/voice/service'
import { checkAssignmentKey } from '../src/main/voice/key-check'
import { i18nFor } from '../src/shared/i18n'

const en = i18nFor('en')

const sounds = [
  { id: 's1', name: 'Airhorn!' },
  { id: 's2', name: 'Sad  Trombone' },
  { id: 's3', name: '***' },
  { id: 's4', name: 'airhorn' } // same spoken form as s1: ambiguous, left out
]
const push: VoiceFile = { ...createDefaultVoiceFile(), enabled: true }
const wake: VoiceFile = { ...push, mode: 'wake', wakePhrase: 'hey gcc' }

describe('grammar builder', () => {
  it('is closed: fixed phrases plus unambiguous speakable sound names', () => {
    const g = buildGrammar(push, sounds)
    expect(g).toEqual(['mute mic', 'unmute mic', 'stop sound', 'boost on', 'boost off', 'what is my ping', 'play sound sad trombone'])
  })
  it('puts the wake phrase in front of every command in wake mode', () => {
    const g = buildGrammar(wake, [])
    expect(g.every((p) => p.startsWith('hey gcc '))).toBe(true)
    expect(g).toContain('hey gcc what is my ping')
  })
  it('normalises spoken names', () => {
    expect(spokenName("  Air-Horn!! 2 ")).toBe('air horn 2')
    expect(soundPhrases([{ id: 'x', name: '!!!' }]).size).toBe(0)
  })
  it('caps the number of sound phrases', () => {
    const many = Array.from({ length: 100 }, (_, i) => ({ id: `i${i}`, name: `sound number ${String.fromCharCode(97 + (i % 26))} ${i}` }))
    expect(soundPhrases(many).size).toBe(40)
  })
})

describe('phrase to action', () => {
  const act = (t: string, f = push): VoiceAction | null => phraseToAction(t, f, sounds)
  it('maps every fixed phrase', () => {
    expect(act('mute mic')).toEqual({ kind: 'mic-off' })
    expect(act('Unmute mic')).toEqual({ kind: 'mic-on' })
    expect(act('stop sound')).toEqual({ kind: 'sound-stop' })
    expect(act('boost on')).toEqual({ kind: 'boost-on' })
    expect(act('boost off')).toEqual({ kind: 'boost-off' })
    expect(act('what is my ping')).toEqual({ kind: 'ping' })
  })
  it('maps a named sound to its id', () => {
    expect(act('play sound sad trombone')).toEqual({ kind: 'sound-play', soundId: 's2', soundName: 'Sad  Trombone' })
  })
  it('refuses anything outside the grammar, including an ambiguous sound', () => {
    expect(act('delete everything')).toBeNull()
    expect(act('play sound airhorn')).toBeNull()
    expect(act('mute mic', wake)).toBeNull() // wake mode needs the wake phrase
    expect(act('hey gcc mute mic', wake)).toEqual({ kind: 'mic-off' })
  })
})

describe('threshold and refusal logic', () => {
  const base = { file: push, sounds, listening: true, safeMode: false }
  it('runs a confident known phrase', () => {
    expect(decide({ ...base, heard: { text: 'boost on', confidence: 0.9 } }, en.t)).toEqual({ kind: 'run', action: { kind: 'boost-on' } })
  })
  it('refuses below the threshold with didn\'t catch that', () => {
    const d = decide({ ...base, heard: { text: 'boost on', confidence: 0.6 } }, en.t)
    expect(d.kind).toBe('low-confidence')
    expect(d.kind === 'low-confidence' && d.message).toMatch(/Didn't catch that/)
  })
  it('accepts exactly the threshold', () => {
    expect(decide({ ...base, heard: { text: 'boost on', confidence: 0.8 } }, en.t).kind).toBe('run')
  })
  it('refuses when off, not listening, safe mode, NaN confidence or unknown text', () => {
    expect(decide({ ...base, file: { ...push, enabled: false }, heard: { text: 'boost on', confidence: 1 } }, en.t).kind).toBe('refused')
    expect(decide({ ...base, listening: false, heard: { text: 'boost on', confidence: 1 } }, en.t).kind).toBe('refused')
    expect(decide({ ...base, safeMode: true, heard: { text: 'boost on', confidence: 1 } }, en.t).kind).toBe('refused')
    expect(decide({ ...base, heard: { text: 'boost on', confidence: Number.NaN } }, en.t).kind).toBe('low-confidence')
    expect(decide({ ...base, heard: { text: 'format disk', confidence: 1 } }, en.t).kind).toBe('unknown')
  })
})

describe('schemas', () => {
  it('rejects unknown keys and out-of-range thresholds', () => {
    expect(voiceFileSchema.safeParse({ ...push, extra: 1 }).success).toBe(false)
    expect(voiceFileSchema.safeParse({ ...push, threshold: 0.1 }).success).toBe(false)
    expect(voicePatchSchema.safeParse({ wakePhrase: 'open sesame' }).success).toBe(false)
    expect(voicePatchSchema.safeParse({ enabled: true }).success).toBe(true)
  })
  it('is off by default', () => {
    expect(createDefaultVoiceFile().enabled).toBe(false)
  })
})

describe('key check', () => {
  it('refuses reserved keys and keys other actions hold', () => {
    expect(checkAssignmentKey('Alt+F4', [])).toMatch(/./)
    expect(checkAssignmentKey('Ctrl+Shift+V', [{ name: 'the overlay hotkey', accelerator: 'CommandOrControl+Shift+V' }])).toMatch(/overlay/)
    expect(checkAssignmentKey('Ctrl+Shift+F9', [])).toBeNull()
  })
})

describe('VoiceService with a fake recogniser', () => {
  let dir: string
  let rec: FakeRecogniser
  let executed: VoiceAction[]
  let registered: Map<string, () => void>
  let failNext: string | null
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-voice-test-'))
    rec = new FakeRecogniser()
    executed = []
    registered = new Map()
    failNext = null
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  function make(over: Partial<VoiceDeps> = {}): VoiceService {
    return new VoiceService({
      filePath: path.join(dir, 'voice.json'),
      safeMode: false,
      hotkeysOff: null,
      recogniser: rec,
      simulated: false,
      registrar: {
        register: (a, cb) => {
          registered.set(a, cb)
          return true
        },
        unregister: (a) => void registered.delete(a)
      },
      sounds: () => sounds,
      others: () => [],
      execute: (a) => {
        executed.push(a)
        return failNext ? Promise.reject(new Error(failNext)) : Promise.resolve('ok.')
      },
      changed: () => undefined,
      ...over
    })
  }

  it('is off, silent and not listening by default', async () => {
    const v = make()
    await v.start()
    expect(v.state().file.enabled).toBe(false)
    expect(v.state().listening).toBe(false)
    expect(rec.requests).toHaveLength(0)
    v.pushPressed()
    expect(rec.requests).toHaveLength(0)
  })

  it('refuses to turn on when the Windows recogniser is missing, saying why', async () => {
    rec.unavailable = 'No English speech recogniser is installed.'
    const v = make()
    await expect(v.patch({ enabled: true })).rejects.toThrow(/No English speech recogniser/)
    expect(v.state().file.enabled).toBe(false)
    expect(v.state().unavailable).toMatch(/No English/)
  })

  it('refuses to turn on in safe mode with the real recogniser', async () => {
    const v = make({ safeMode: true })
    await expect(v.patch({ enabled: true })).rejects.toThrow(/safe mode/i)
  })

  it('listens only inside a push window, with the closed grammar, and runs a confident phrase', async () => {
    const v = make()
    await v.patch({ enabled: true })
    await v.setPushKey('Ctrl+Shift+F9')
    expect(registered.has('Ctrl+Shift+F9')).toBe(true)
    registered.get('Ctrl+Shift+F9')?.()
    expect(v.state().listening).toBe(true)
    expect(rec.requests[0]?.once).toBe(true)
    expect(rec.requests[0]?.phrases).toContain('mute mic')
    rec.say('boost on', 0.93)
    await new Promise((r) => setTimeout(r, 0))
    expect(executed).toEqual([{ kind: 'boost-on' }])
    expect(v.state().listening).toBe(false)
    expect(v.state().log[0]).toMatchObject({ outcome: 'done', heard: 'boost on' })
  })

  it('shows "didn\'t catch that" and runs nothing for a low-confidence phrase', async () => {
    const v = make()
    await v.patch({ enabled: true })
    v.pushPressed()
    rec.say('mute mic', 0.3)
    await new Promise((r) => setTimeout(r, 0))
    expect(executed).toHaveLength(0)
    expect(v.state().log[0]).toMatchObject({ outcome: 'low-confidence' })
    expect(v.state().log[0]?.message).toMatch(/Didn't catch that/)
  })

  it('logs a nothing-said window', async () => {
    const v = make()
    await v.patch({ enabled: true })
    v.pushPressed()
    rec.timeout()
    expect(v.state().listening).toBe(false)
    expect(v.state().log[0]?.message).toMatch(/nothing was said/)
  })

  it('shows a failing action in the log and does not swallow it', async () => {
    failNext = 'no configured game is running.'
    const v = make()
    await v.patch({ enabled: true })
    v.pushPressed()
    rec.say('boost on', 0.99)
    await new Promise((r) => setTimeout(r, 0))
    expect(v.state().log[0]).toMatchObject({ outcome: 'failed' })
    expect(v.state().log[0]?.message).toMatch(/no configured game/)
  })

  it('a second press closes the window early; a phrase after that is not delivered', async () => {
    const v = make()
    await v.patch({ enabled: true })
    v.pushPressed()
    v.pushPressed()
    expect(v.state().listening).toBe(false)
    expect(rec.say('mute mic', 1)).toBe(false)
    expect(executed).toHaveLength(0)
  })

  it('wake mode listens continuously and requires the wake phrase', async () => {
    const v = make()
    await v.patch({ enabled: true, mode: 'wake', wakePhrase: 'hey gcc' })
    expect(v.state().listening).toBe(true)
    expect(rec.requests[0]?.once).toBe(false)
    expect(rec.requests[0]?.phrases.every((p) => p.startsWith('hey gcc '))).toBe(true)
    rec.say('mute mic', 0.99) // no wake phrase: not in the grammar, refused as unknown
    await new Promise((r) => setTimeout(r, 0))
    expect(executed).toHaveLength(0)
    rec.say('hey gcc mute mic', 0.99)
    await new Promise((r) => setTimeout(r, 0))
    expect(executed).toEqual([{ kind: 'mic-off' }])
    expect(v.state().listening).toBe(true)
    await v.patch({ enabled: false })
    expect(v.state().listening).toBe(false)
  })

  it('shows a recogniser crash and stops listening', async () => {
    const v = make()
    await v.patch({ enabled: true, mode: 'wake' })
    rec.crash('audio device missing')
    expect(v.state().listening).toBe(false)
    expect(v.state().unavailable).toBe('audio device missing')
  })

  it('simulate raises unless the test recogniser is on', async () => {
    const v = make()
    expect(() => v.simulate('boost on', 1)).toThrow(/GCC_VOICE_FAKE/)
  })

  it('refuses a late phrase while not listening (simulated)', async () => {
    const v = make({ simulated: true, simulate: (t, c) => rec.say(t, c) })
    await v.patch({ enabled: true })
    const s = v.simulate('boost on', 0.99)
    expect(executed).toHaveLength(0)
    expect(s.log[0]).toMatchObject({ outcome: 'refused' })
  })

  it('stores nothing about what was heard on disk', async () => {
    const v = make()
    await v.patch({ enabled: true })
    v.pushPressed()
    rec.say('mute mic', 0.99)
    await new Promise((r) => setTimeout(r, 0))
    const raw = fs.readFileSync(path.join(dir, 'voice.json'), 'utf8')
    expect(raw).not.toMatch(/mute mic/)
    expect(Object.keys(JSON.parse(raw) as object).sort()).toEqual(['enabled', 'mode', 'pushKey', 'threshold', 'version', 'wakePhrase'])
  })
})
