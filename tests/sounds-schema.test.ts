import { describe, expect, it } from 'vitest'
import {
  createDefaultSoundsFile,
  isAllowedSoundPath,
  soundsFileSchema,
  SOUNDS_FILE_VERSION,
  type SoundsFile
} from '../src/shared/sounds'

const sound = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 's-1',
  name: 'Airhorn',
  categoryId: null,
  file: { path: 'C:\\Sounds\\airhorn.mp3', copied: false },
  volume: 1,
  hotkey: null,
  loop: false,
  trimStartMs: null,
  trimEndMs: null,
  durationMs: null,
  color: 'violet',
  ...over
})

const file = (over: Partial<SoundsFile> | Record<string, unknown> = {}): unknown => ({ ...createDefaultSoundsFile(), ...over })

describe('sounds.json schema', () => {
  it('accepts the default file', () => {
    expect(soundsFileSchema.parse(createDefaultSoundsFile()).version).toBe(SOUNDS_FILE_VERSION)
  })

  it('defaults: both outputs on, hotkeys always on, voice ducking off, stop-previous overlap', () => {
    const s = createDefaultSoundsFile().settings
    expect(s.cable.enabled).toBe(true)
    expect(s.headphones.enabled).toBe(true)
    expect(s.hotkeysEnabled).toBe(true)
    expect(s.hotkeysAlways).toBe(true)
    expect(s.duckVoice).toBe(false)
    expect(s.overlap).toBe('stop-previous')
  })

  it('accepts a sound and rejects a bad name, volume, colour and relative path', () => {
    expect(soundsFileSchema.safeParse(file({ sounds: [sound()] })).success).toBe(true)
    expect(soundsFileSchema.safeParse(file({ sounds: [sound({ name: '' })] })).success).toBe(false)
    expect(soundsFileSchema.safeParse(file({ sounds: [sound({ volume: 3 })] })).success).toBe(false)
    expect(soundsFileSchema.safeParse(file({ sounds: [sound({ color: 'url(javascript:1)' })] })).success).toBe(false)
    expect(soundsFileSchema.safeParse(file({ sounds: [sound({ file: { path: '..\\x.mp3', copied: false } })] })).success).toBe(false)
  })

  it('rejects an unknown file version and unknown keys in a sound', () => {
    expect(soundsFileSchema.safeParse(file({ version: 2 })).success).toBe(false)
    expect(soundsFileSchema.safeParse(file({ sounds: [sound({ sneaky: true })] })).success).toBe(false)
  })

  it('rejects trims that are backwards or too short', () => {
    expect(soundsFileSchema.safeParse(file({ sounds: [sound({ trimStartMs: 2000, trimEndMs: 1000 })] })).success).toBe(false)
    expect(soundsFileSchema.safeParse(file({ sounds: [sound({ trimStartMs: 1000, trimEndMs: 1010 })] })).success).toBe(false)
    expect(soundsFileSchema.safeParse(file({ sounds: [sound({ trimStartMs: 1000, trimEndMs: 2000 })] })).success).toBe(true)
    expect(soundsFileSchema.safeParse(file({ sounds: [sound({ trimStartMs: 1000, trimEndMs: null })] })).success).toBe(true)
  })

  it('rejects duplicate ids, duplicate hotkeys and a category that does not exist', () => {
    expect(soundsFileSchema.safeParse(file({ sounds: [sound(), sound()] })).success).toBe(false)
    expect(
      soundsFileSchema.safeParse(file({ sounds: [sound({ hotkey: 'CommandOrControl+Shift+1' }), sound({ id: 's-2', hotkey: 'CommandOrControl+Shift+1' })] })).success
    ).toBe(false)
    expect(soundsFileSchema.safeParse(file({ sounds: [sound({ categoryId: 'nope' })] })).success).toBe(false)
  })

  it('only accepts the audio file types the page lists', () => {
    for (const ext of ['mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac', 'opus', 'MP3']) {
      expect(isAllowedSoundPath(`C:\\a\\b.${ext}`)).toBe(true)
    }
    for (const bad of ['C:\\a\\b.exe', 'C:\\a\\b', 'C:\\a\\b.mp3.exe', 'b.mp3', 'C:\\a\\b.mp3\0.txt']) {
      expect(isAllowedSoundPath(bad)).toBe(false)
    }
  })
})
