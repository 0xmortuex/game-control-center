import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { InvalidDataFileError } from '../src/main/json-file'
import { MicStore, MicImportError, parseMicboostSettings, readMicboostSettings } from '../src/main/mic/mic-store'
import {
  applyMicPatch,
  applyMicPreset,
  dbToFraction,
  defaultMicFile,
  deviceAudioSystem,
  hasVirtualCable,
  micEchoWarnings,
  micSystemMismatch,
  splitOutputsForMic,
  MIC_DEFAULT_SETTINGS,
  MIC_PRESET_NAMES,
  MIC_PRESET_VALUES,
  MIC_RANGES,
  micSettingsPatchSchema
} from '../src/shared/mic'
import { tempDir } from './fixtures/mic-helpers'
import { i18nFor } from '../src/shared/i18n'

const en = i18nFor('en').t

const FIXTURE = path.join(__dirname, 'fixtures', 'micboost-settings.json')
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})
const temp = (): string => {
  const d = tempDir()
  dirs.push(d)
  return d
}
const sha = (f: string): string => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')

describe('import from micboost settings.json', () => {
  it('reads the real settings.json shape', () => {
    const r = readMicboostSettings(FIXTURE)
    expect(r.settings).toMatchObject({ auto_level: true, target: -16, clarity: 3, gate: true, call_safe: true, preset: 'Natural' })
    expect(r.settings.monitor_name).toContain('Kulakl\u0131klar')
    expect(r.result.imported).toBe(22)
    expect(r.result.extraKeys).toEqual([])
    expect(r.result.missing).toEqual([])
    expect(r.result.clamped).toEqual([])
    expect(r.extra).toEqual({})
  })

  it('keeps unknown keys in the extra bag, untouched', () => {
    const fixture = JSON.parse(fs.readFileSync(FIXTURE, 'utf8')) as Record<string, unknown>
    const r = parseMicboostSettings(JSON.stringify({ ...fixture, show_numbers: true, window: { x: 10, y: 20 }, theme: 'dark' }), 'x.json')
    expect(r.extra).toEqual({ show_numbers: true, window: { x: 10, y: 20 }, theme: 'dark' })
    expect(r.result.extraKeys.sort()).toEqual(['show_numbers', 'theme', 'window'])
    expect(r.settings.target).toBe(-16)
  })

  it('pulls out-of-range numbers into range and says so', () => {
    const r = parseMicboostSettings(JSON.stringify({ target: -2, clarity: 99, denoise: -1 }), 'x.json')
    expect(r.settings).toMatchObject({ target: -4, clarity: 10, denoise: 0 })
    expect(r.result.clamped).toEqual([
      { key: 'target', requested: -2, applied: -4 },
      { key: 'clarity', requested: 99, applied: 10 },
      { key: 'denoise', requested: -1, applied: 0 }
    ])
  })

  it('fills keys the file does not have from the defaults and lists them', () => {
    const r = parseMicboostSettings(JSON.stringify({ target: -12, preset: 'Loud' }), 'x.json')
    expect(r.settings.gain).toBe(MIC_DEFAULT_SETTINGS.gain)
    expect(r.result.missing).toContain('gain')
    expect(r.result.missing).not.toContain('target')
    expect(r.settings.preset).toBe('Loud')
  })

  it('shows an unknown preset name as Custom with a note, and a file with no preset as Custom', () => {
    const r = parseMicboostSettings(JSON.stringify({ preset: 'Shouty' }), 'x.json')
    expect(r.settings.preset).toBe('Custom')
    expect(r.result.notes[0]).toContain('Shouty')
    expect(parseMicboostSettings('{}', 'x.json').settings.preset).toBe('Custom')
  })

  it('refuses wrong types, non-JSON and non-objects with the reason', () => {
    expect(() => parseMicboostSettings(JSON.stringify({ target: '-10' }), 'x.json')).toThrow(MicImportError)
    expect(() => parseMicboostSettings(JSON.stringify({ gate: 1 }), 'x.json')).toThrow('gate')
    expect(() => parseMicboostSettings('{"target": ', 'x.json')).toThrow('not JSON')
    expect(() => parseMicboostSettings('[1]', 'x.json')).toThrow('one JSON object')
    expect(() => parseMicboostSettings('x'.repeat(1_100_000), 'x.json')).toThrow('larger than')
    expect(() => readMicboostSettings(path.join(temp(), 'missing.json'))).toThrow('does not exist')
  })

  it('never writes to the file it reads', () => {
    const d = temp()
    const copy = path.join(d, 'settings.json')
    fs.copyFileSync(FIXTURE, copy)
    fs.utimesSync(copy, new Date(2020, 1, 1), new Date(2020, 1, 1))
    const before = { hash: sha(copy), mtime: fs.statSync(copy).mtimeMs }
    const store = MicStore.open(path.join(d, 'mic.json'))
    const r = readMicboostSettings(copy, store.get().settings)
    store.replaceImported(r.settings, r.extra, copy)
    expect(sha(copy)).toBe(before.hash)
    expect(fs.statSync(copy).mtimeMs).toBe(before.mtime)
    expect(fs.readdirSync(d).sort()).toEqual(['mic.json', 'settings.json'])
  })
})

describe('mic.json', () => {
  it('starts from defaults and round-trips settings, options and the extra bag', () => {
    const d = temp()
    const file = path.join(d, 'mic.json')
    const s = MicStore.open(file)
    expect(s.get()).toEqual(defaultMicFile())
    s.setApp({ startProcessing: true, enginePath: 'C:\\e.exe' })
    s.replaceImported({ ...MIC_DEFAULT_SETTINGS, target: -10, preset: 'Custom' }, { keep: [1, 2] }, 'C:\\mic-boost\\settings.json')
    s.flush()
    const again = MicStore.open(file).get()
    expect(again.version).toBe(1)
    expect(again.app).toMatchObject({ startProcessing: true, enginePath: 'C:\\e.exe', importPath: 'C:\\mic-boost\\settings.json' })
    expect(again.settings.target).toBe(-10)
    expect(again.extra).toEqual({ keep: [1, 2] })
  })

  it('does not silently replace a broken file', () => {
    const file = path.join(temp(), 'mic.json')
    fs.writeFileSync(file, '{"version": 7}')
    expect(() => MicStore.open(file)).toThrow(InvalidDataFileError)
    expect(fs.readFileSync(file, 'utf8')).toBe('{"version": 7}')
  })
})

describe('Custom switching and presets (page logic)', () => {
  const clear = applyMicPreset(MIC_DEFAULT_SETTINGS, 'Clear')

  it('a preset sets exactly its keys and names itself', () => {
    const loud = applyMicPreset(clear, 'Loud')
    expect(loud).toMatchObject({ preset: 'Loud', target: -9, drive: 7, clarity: 5, ratio: 4 })
    expect(loud.gain).toBe(clear.gain)
    expect(loud.release).toBe(clear.release)
    for (const name of MIC_PRESET_NAMES) expect(applyMicPreset(clear, name).preset).toBe(name)
  })

  it('moving any slider makes the sound Custom', () => {
    const moved = applyMicPatch(applyMicPreset(clear, 'Max'), { clarity: 8 })
    expect(moved.preset).toBe('Custom')
    expect(moved.clarity).toBe(8)
  })

  it('the three switches and the device names keep the preset', () => {
    const base = applyMicPreset(clear, 'Broadcast')
    for (const patch of [{ gate: false }, { auto_level: false }, { call_safe: true }, { input_name: 'x' }, { monitor_name: 'y' }]) {
      expect(applyMicPatch(base, patch).preset).toBe('Broadcast')
    }
  })

  it('clamps like the engine', () => {
    const s = applyMicPatch(clear, { target: 5, clarity: -4, highpass: 5000 })
    expect(s).toMatchObject({ target: MIC_RANGES.target[1], clarity: 0, highpass: 300 })
  })

  it('preset plus values in one patch: the values win, and a number makes it Custom (as the engine does)', () => {
    const s = applyMicPatch(clear, { preset: 'Loud', clarity: 1 })
    expect(s.target).toBe(-9)
    expect(s.clarity).toBe(1)
    expect(s.preset).toBe('Custom')
  })

  it('refuses an unknown preset', () => {
    expect(() => applyMicPatch(clear, { preset: 'Quiet' })).toThrow('unknown preset')
  })

  it('the shipped preset table has the five names', () => {
    expect(Object.keys(MIC_PRESET_VALUES)).toEqual([...MIC_PRESET_NAMES])
  })
})

describe('small page helpers', () => {
  it('detects the virtual cable by its playback name', () => {
    expect(hasVirtualCable(['[Windows WASAPI] CABLE Input (VB-Audio Virtual Cable)'])).toBe(true)
    expect(hasVirtualCable(['[Windows WASAPI] Speakers', '[MME] CABLE Output (VB-Audio Virtual Cable)'])).toBe(false)
    expect(hasVirtualCable([])).toBe(false)
  })

  it('scales a meter and survives odd input', () => {
    expect(dbToFraction(-60)).toBe(0)
    expect(dbToFraction(0)).toBe(1)
    expect(dbToFraction(-30)).toBeCloseTo(0.5)
    expect(dbToFraction(10)).toBe(1)
    expect(dbToFraction(Number.NaN)).toBe(0)
  })

  it('the patch schema refuses unknown keys, wrong types and empty names', () => {
    expect(micSettingsPatchSchema.safeParse({ target: -10, gate: false }).success).toBe(true)
    expect(micSettingsPatchSchema.safeParse({ volume: 1 }).success).toBe(false)
    expect(micSettingsPatchSchema.safeParse({ target: '1' }).success).toBe(false)
    expect(micSettingsPatchSchema.safeParse({ input_name: '' }).success).toBe(false)
    expect(micSettingsPatchSchema.safeParse({ target: Number.POSITIVE_INFINITY }).success).toBe(false)
    expect(micSettingsPatchSchema.safeParse({ preset: 'Quiet' }).success).toBe(false)
  })
})

describe('echo warnings from the saved devices', () => {
  const cableIn = '[Windows WASAPI] CABLE Input (VB-Audio Virtual Cable)'
  const cableOut = '[Windows WASAPI] CABLE Output (VB-Audio Virtual Cable)'
  const mic = '[Windows WASAPI] Mikrofon (SteelSeries Arctis Nova 5)'
  const phones = '[Windows WASAPI] Kulaklıklar (SteelSeries Arctis Nova 5)'
  it('says nothing for a normal set-up', () => {
    expect(micEchoWarnings({ input_name: mic, output_name: cableIn, monitor_name: phones }, true, en)).toEqual([])
    expect(micEchoWarnings({ input_name: null, output_name: null, monitor_name: null }, true, en)).toEqual([])
  })
  it('warns when the microphone is the cable the engine writes to', () => {
    const w = micEchoWarnings({ input_name: cableOut, output_name: cableIn, monitor_name: phones }, false, en)
    expect(w.map((x) => x.title)).toEqual(['The microphone is the cable itself'])
    // CABLE Output as the input alone is not a loop: the engine may be processing another app's sound.
    expect(micEchoWarnings({ input_name: cableOut, output_name: phones, monitor_name: phones }, false, en)).toEqual([])
  })
  it('warns only while Hear yourself is on and points at the cable', () => {
    expect(micEchoWarnings({ input_name: mic, output_name: cableIn, monitor_name: cableIn }, true, en).map((x) => x.title)).toEqual(['Hear yourself plays into the cable'])
    expect(micEchoWarnings({ input_name: mic, output_name: cableIn, monitor_name: cableIn }, false, en)).toEqual([])
  })
})

describe('microphone and output on different Windows audio systems', () => {
  const mic = '[Windows WASAPI] Kulaklık Mikrofon Bölümü (SteelSeries Arctis Nova 5)'
  const cableWasapi = '[Windows WASAPI] CABLE Input (VB-Audio Virtual Cable)'
  const cableDs = '[Windows DirectSound] CABLE Input (VB-Audio Virtual Cable)'
  const phonesDs = '[Windows DirectSound] Kulaklıklar (SteelSeries Arctis Nova 5)'
  const outputs = [cableWasapi, '[Windows WASAPI] Kulaklıklar (SteelSeries Arctis Nova 5)', cableDs, phonesDs]

  it('reads the audio system from a device name', () => {
    expect(deviceAudioSystem(cableWasapi)).toBe('Windows WASAPI')
    expect(deviceAudioSystem('[MME] Speakers')).toBe('MME')
    expect(deviceAudioSystem('CABLE Input (VB-Audio Virtual Cable)')).toBeNull()
  })
  it('says nothing when both are on the same system, or when there is nothing to compare', () => {
    expect(micSystemMismatch({ input_name: mic, output_name: cableWasapi }, outputs)).toBeNull()
    expect(micSystemMismatch({ input_name: null, output_name: cableDs }, outputs)).toBeNull()
    expect(micSystemMismatch({ input_name: mic, output_name: null }, outputs)).toBeNull()
    expect(micSystemMismatch({ input_name: 'Mikrofon', output_name: cableDs }, outputs)).toBeNull()
  })
  it('finds the mismatch and offers the same device on the microphone system', () => {
    expect(micSystemMismatch({ input_name: mic, output_name: cableDs }, outputs)).toEqual({ micSystem: 'Windows WASAPI', outputSystem: 'Windows DirectSound', fix: cableWasapi })
  })
  it('offers no fix when the microphone system has no such device', () => {
    expect(micSystemMismatch({ input_name: mic, output_name: cableDs }, [cableDs, phonesDs])?.fix).toBeNull()
    expect(micSystemMismatch({ input_name: mic, output_name: cableDs }, [])?.fix).toBeNull()
  })
  it('matches a name that MME cut short, but not a short name that only begins the same', () => {
    const cutMic = '[MME] Kulaklık Mikrofon Bölümü (SteelSe'
    const cutCable = '[MME] CABLE Input (VB-Audio Virtual C'
    expect(micSystemMismatch({ input_name: cutMic, output_name: cableWasapi }, [cutCable, '[MME] CABLE'])?.fix).toBe(cutCable)
    expect(micSystemMismatch({ input_name: cutMic, output_name: cableWasapi }, ['[MME] CABLE'])?.fix).toBeNull()
  })
  it('splits the Send to choices by the microphone system', () => {
    const s = splitOutputsForMic(mic, [...outputs, 'No prefix device'])
    expect(s.usable).toEqual([cableWasapi, '[Windows WASAPI] Kulaklıklar (SteelSeries Arctis Nova 5)', 'No prefix device'])
    expect(s.other).toEqual([cableDs, phonesDs])
  })
  it('keeps every choice usable while the microphone names no system', () => {
    expect(splitOutputsForMic(null, outputs)).toEqual({ usable: outputs, other: [] })
    expect(splitOutputsForMic('Mikrofon', outputs)).toEqual({ usable: outputs, other: [] })
  })
})
