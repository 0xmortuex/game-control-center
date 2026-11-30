import { afterEach, describe, expect, it } from 'vitest'
import { powerModeInfo } from '../src/main/boost2/real-ops'
import { setMainLanguage } from '../src/main/i18n'

const BEST = 'DED574B5-45A0-4F42-8737-46345C09C238'
const BETTER = '3af9b8d9-7c97-431d-ad78-34a8bfea439f'

afterEach(() => setMainLanguage('en'))

describe('Windows power mode row: "Best performance" is recognised by its GUID, not its name', () => {
  it('reads the overlay GUID in English', () => {
    expect(powerModeInfo({ present: true, type: 'REG_SZ', data: BEST })).toEqual({ value: 'Best performance', state: 'on' })
    expect(powerModeInfo({ present: true, type: 'REG_SZ', data: BETTER })).toEqual({ value: 'Better performance (the Windows 11 "Balanced" overlay)', state: 'off' })
    expect(powerModeInfo({ present: false })).toEqual({ value: 'not set (Windows default)', state: 'unknown' })
    expect(powerModeInfo({ error: 'access denied' })).toEqual({ value: 'could not be read (access denied)', state: 'unknown' })
  })

  it('still says "on" for Best performance when the app is in Turkish', () => {
    setMainLanguage('tr')
    expect(powerModeInfo({ present: true, type: 'REG_SZ', data: BEST })).toEqual({ value: 'En iyi performans', state: 'on' })
    expect(powerModeInfo({ present: true, type: 'REG_SZ', data: BETTER }).state).toBe('off')
  })

  it('an unknown overlay GUID is shown as it is and is not "on"', () => {
    expect(powerModeInfo({ present: true, type: 'REG_SZ', data: '00000000-0000-0000-0000-000000000000' })).toEqual({ value: '00000000-0000-0000-0000-000000000000', state: 'off' })
  })
})
