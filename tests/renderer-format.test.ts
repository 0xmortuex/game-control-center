import { describe, expect, it } from 'vitest'
import { acceleratorFromEvent, formatUptime, ms, pct, pretty, slug } from '../src/renderer/src/format'
import { acceleratorSchema, idSchema } from '../src/shared/schemas'
import { errorMessage } from '../src/renderer/src/errors'

const key = (code: string, mods: Partial<{ ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean }> = {}) => ({
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  metaKey: false,
  code,
  ...mods
})

describe('renderer formatting helpers', () => {
  it('records hotkeys as accelerators the settings schema accepts', () => {
    const a = acceleratorFromEvent(key('KeyO', { ctrlKey: true, shiftKey: true }))
    expect(a).toBe('CommandOrControl+Shift+O')
    expect(acceleratorSchema.safeParse(a).success).toBe(true)
    expect(acceleratorFromEvent(key('F9', { altKey: true }))).toBe('Alt+F9')
    expect(acceleratorFromEvent(key('Digit5', { ctrlKey: true }))).toBe('CommandOrControl+5')
  })

  it('ignores keys without a modifier and lone modifiers', () => {
    expect(acceleratorFromEvent(key('KeyO'))).toBeNull()
    expect(acceleratorFromEvent(key('ShiftLeft', { shiftKey: true }))).toBeNull()
    expect(acceleratorFromEvent(key('Space', { ctrlKey: true }))).toBeNull()
  })

  it('formats uptime, ms and percent', () => {
    const start = '2026-10-12T10:00:00.000Z'
    expect(formatUptime(start, Date.parse('2026-10-12T10:01:05Z'))).toBe('1m 05s')
    expect(formatUptime(start, Date.parse('2026-10-12T12:03:00Z'))).toBe('2h 03m')
    expect(formatUptime(null, 0)).toBe('-')
    expect(ms(null)).toBe('-')
    expect(ms(4.26, 1)).toBe('4.3 ms')
    expect(pct(33.4)).toBe('33%')
    expect(pretty('CommandOrControl+Shift+G')).toBe('Ctrl + Shift + G')
  })

  it('makes valid ids from names', () => {
    expect(slug('Apex Legends!')).toBe('apex-legends')
    expect(idSchema.safeParse(slug('Counter-Strike 2')).success).toBe(true)
    expect(idSchema.safeParse(slug('***')).success).toBe(true)
  })
})

describe('errorMessage', () => {
  it('drops the Electron wrapper and keeps the sentence', () => {
    expect(errorMessage(new Error("Error invoking remote method 'games:save': Error: bypass profile \"x\" does not exist"))).toBe('bypass profile "x" does not exist')
  })

  it('says which field was refused instead of naming the IPC channel', () => {
    const e = new Error("Error invoking remote method 'settings:update': Error: invalid arguments for settings:update: 0.zapretDir Too small: expected string to have >=3 characters")
    expect(errorMessage(e)).toBe('That value was not accepted (zapretDir: Too small: expected string to have >=3 characters).')
    expect(errorMessage(new Error('invalid arguments for crosshair:decode: 0 Too big: expected string to have <=20000 characters'))).toBe('That value was not accepted (Too big: expected string to have <=20000 characters).')
  })
})
