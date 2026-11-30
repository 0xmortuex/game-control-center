import { describe, expect, it } from 'vitest'
import {
  errorOfReply,
  isCompleteXmlReply,
  isSuccessReply,
  parseCategories,
  parseNumberReply,
  parsePlayStatus,
  parseSoundlist,
  soundpadCommandSchema,
  spCommand,
  SOUNDPAD_PIPE
} from '../src/shared/soundpad'
import { FAKE_CATEGORIES, FAKE_SOUNDLIST } from './fixtures/fake-soundpad'
import { i18nFor } from '../src/shared/i18n'

const en = i18nFor('en')

describe('command strings (as in the official Java client)', () => {
  it('uses the documented pipe name', () => {
    expect(SOUNDPAD_PIPE).toBe('\\\\.\\pipe\\sp_remote_control')
  })

  it('builds play commands', () => {
    expect(spCommand.playSound(3)).toBe('DoPlaySound(3)')
    expect(spCommand.playSound(3, true, false)).toBe('DoPlaySound(3, true, false)')
    expect(spCommand.playSoundFromCategory(2, 1, true, true)).toBe('DoPlaySoundFromCategory(2, 1, true, true)')
    expect(spCommand.playRandomSound(true, true)).toBe('DoPlayRandomSound(true, true)')
    expect(spCommand.playRandomSoundFromCategory(2, false, true)).toBe('DoPlayRandomSoundFromCategory(2, false, true)')
  })

  it('builds control and query commands', () => {
    expect(spCommand.stop()).toBe('DoStopSound()')
    expect(spCommand.togglePause()).toBe('DoTogglePause()')
    expect(spCommand.playNext()).toBe('DoPlayNextSound()')
    expect(spCommand.playPrevious()).toBe('DoPlayPreviousSound()')
    expect(spCommand.setVolume(55)).toBe('SetVolume(55)')
    expect(spCommand.toggleMute()).toBe('DoToggleMute()')
    expect(spCommand.volume()).toBe('GetVolume()')
    expect(spCommand.isMuted()).toBe('IsMuted()')
    expect(spCommand.soundlist()).toBe('GetSoundlist()')
    expect(spCommand.categories(true, false)).toBe('GetCategories(true, false)')
    expect(spCommand.playStatus()).toBe('GetPlayStatus()')
  })

  it('refuses arguments that are not whole numbers or out of range, so nothing odd reaches the pipe', () => {
    expect(() => spCommand.playSound(1.5)).toThrow(/whole number/)
    expect(() => spCommand.playSound(Number.NaN)).toThrow()
    expect(() => spCommand.setVolume(101)).toThrow(/0 to 100/)
    expect(() => spCommand.setVolume(-1)).toThrow()
  })

  it('validates what the page may ask for', () => {
    expect(soundpadCommandSchema.safeParse({ op: 'play', index: 2, speakers: true, mic: true }).success).toBe(true)
    expect(soundpadCommandSchema.safeParse({ op: 'play', index: 0, speakers: true, mic: true }).success).toBe(false)
    expect(soundpadCommandSchema.safeParse({ op: 'setVolume', volume: 101 }).success).toBe(false)
    expect(soundpadCommandSchema.safeParse({ op: 'DoAddSound', url: 'x' }).success).toBe(false)
    expect(soundpadCommandSchema.safeParse({ op: 'stop', extra: 1 }).success).toBe(false)
  })
})

describe('replies', () => {
  it('knows success and error replies', () => {
    expect(isSuccessReply('R-200')).toBe(true)
    expect(isSuccessReply('R-404')).toBe(false)
    expect(errorOfReply('R-404 sound not found', en.t)).toBe('Soundpad answered R-404: sound not found')
    expect(errorOfReply('R-200', en.t)).toBeNull()
    expect(errorOfReply('42', en.t)).toBeNull()
  })

  it('reads numbers and the play status', () => {
    expect(parseNumberReply('80')).toBe(80)
    expect(parseNumberReply(' 7\n')).toBe(7)
    expect(parseNumberReply('R-500')).toBeNull()
    expect(parsePlayStatus('PLAYING')).toBe('PLAYING')
    expect(parsePlayStatus('nonsense')).toBeNull()
  })

  it('parses the sound list, including XML entities', () => {
    const s = parseSoundlist(FAKE_SOUNDLIST)
    expect(s).toHaveLength(3)
    expect(s[0]).toMatchObject({ index: 1, title: 'Air horn', url: 'C:\\Sounds\\airhorn.mp3', duration: '00:02' })
    expect(s[1]).toMatchObject({ index: 2, artist: 'Band & Co', title: 'Rimshot "ba-dum"' })
  })

  it('parses an empty sound list', () => {
    expect(parseSoundlist('<?xml version="1.0"?><Soundlist></Soundlist>')).toEqual([])
    expect(parseSoundlist('<Soundlist/>')).toEqual([])
  })

  it('parses nested categories with their sounds', () => {
    const c = parseCategories(FAKE_CATEGORIES)
    expect(c.map((x) => [x.index, x.name, x.parentIndex, x.hidden])).toEqual([
      [0, 'All sounds', null, false],
      [1, 'Memes', null, false],
      [2, 'Nested', 1, true]
    ])
    expect(c[1]?.sounds.map((s) => s.index)).toEqual([1, 3])
  })

  it('raises for a reply that is not the expected XML', () => {
    expect(() => parseSoundlist('R-500 internal error')).toThrow(/no XML element/)
    expect(() => parseSoundlist('<Categories></Categories>')).toThrow(/Expected a <Soundlist>/)
    expect(() => parseSoundlist('<Soundlist><Sound index="1"></Soundlist>')).toThrow(/not well-formed/)
    expect(() => parseSoundlist('<Soundlist><Sound index="1"/>')).toThrow(/ended inside/)
  })

  it('knows when an XML reply is complete', () => {
    expect(isCompleteXmlReply(FAKE_SOUNDLIST)).toBe(true)
    expect(isCompleteXmlReply(FAKE_SOUNDLIST.slice(0, 80))).toBe(false)
    expect(isCompleteXmlReply('R-200')).toBe(false)
  })
})
