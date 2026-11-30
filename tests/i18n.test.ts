import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { allKeys, formatMessage, i18nFor, LANGUAGES, languageFromLocales, messageOf, translate, type Message } from '../src/shared/i18n'
import { en } from '../src/shared/i18n/en'
import { tr } from '../src/shared/i18n/tr'
import { loadAppData } from '../src/main/data-migration'
import { applySettingsPatch, createDefaultData } from '../src/main/store'
import { ipcArgSchemas } from '../src/main/ipc-validation'
import { mainLanguage, setMainLanguage, t as mainT } from '../src/main/i18n'
import { buildTrayMenu, bypassLabel, type TrayActions } from '../src/main/tray'
import type { AppStatus } from '../src/shared/types'

const DIR = 'C:\\zapret-test'

const placeholders = (m: Message): string[] => {
  const texts = typeof m === 'string' ? [m] : [m.zero ?? '', m.one, m.other]
  return [...new Set(texts.flatMap((s) => [...s.matchAll(/\{(\w+)\}/g)].map((x) => x[1] as string)))].sort()
}

describe('the catalogs', () => {
  it('Turkish has exactly the areas and keys of English', () => {
    expect(Object.keys(tr).sort()).toEqual(Object.keys(en).sort())
    expect(allKeys('tr').sort()).toEqual(allKeys('en').sort())
  })

  it('every Turkish text uses the same {placeholders} as the English one', () => {
    for (const key of allKeys('en')) {
      const e = messageOf('en', key)
      const x = messageOf('tr', key)
      if (e === undefined || x === undefined) throw new Error(`${key} is missing`)
      // A count-based English text may be one plain Turkish text (Turkish does not inflect after numbers); {count} is then optional.
      const want = placeholders(e).filter((p) => !(typeof e !== 'string' && typeof x === 'string' && p === 'count'))
      expect(placeholders(x).filter((p) => p !== 'count' || want.includes('count')), key).toEqual(want)
    }
  })

  it('has no empty texts', () => {
    for (const lang of LANGUAGES) {
      for (const key of allKeys(lang)) {
        const m = messageOf(lang, key)
        const texts = typeof m === 'string' ? [m] : m ? [m.one, m.other] : []
        for (const s of texts) expect(s.trim(), `${lang} ${key}`).not.toBe('')
      }
    }
  })
})

describe('t()', () => {
  it('fills placeholders and translates', () => {
    expect(i18nFor('en').t('tray.startProfile', { name: 'Roblox' })).toBe('Start Roblox')
    expect(i18nFor('tr').t('tray.startProfile', { name: 'Roblox' })).toBe('Roblox profilini başlat')
    expect(i18nFor('tr').t('shell.nav.settings')).toBe('Ayarlar')
  })

  it('picks the plural form with the rules of the language', () => {
    const m = { zero: 'No games', one: '{count} game', other: '{count} games' }
    expect(formatMessage('en', m, { count: 0 })).toBe('No games')
    expect(formatMessage('en', m, { count: 1 })).toBe('1 game')
    expect(formatMessage('en', m, { count: 5 })).toBe('5 games')
    expect(formatMessage('tr', { one: '{count} oyun', other: '{count} oyun' }, { count: 5 })).toBe('5 oyun')
  })

  it('a key without text does not throw: English, else the key, and it is logged once', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    expect(translate('tr', 'nowhere.key')).toBe('nowhere.key')
    expect(translate('tr', 'nowhere.key')).toBe('nowhere.key')
    expect(spy).toHaveBeenCalledTimes(1)
    spy.mockRestore()
  })

  it('type-checks keys and placeholders (the lines below must not compile)', () => {
    const { t } = i18nFor('en')
    // @ts-expect-error a misspelled key
    expect(t('shell.nav.dashbord')).toBe('shell.nav.dashbord')
    // @ts-expect-error a key that needs {name} without it
    expect(() => t('tray.startProfile')).not.toThrow()
    // @ts-expect-error a wrong placeholder name
    expect(t('tray.startProfile', { nme: 'x' })).toBe('Start {name}')
  })
})

describe('numbers and dates follow the language', () => {
  it('Turkish puts % in front and uses a decimal comma', () => {
    expect(i18nFor('en').fmt.percent(98)).toBe('98%')
    expect(i18nFor('tr').fmt.percent(98)).toBe('%98')
    expect(i18nFor('en').fmt.number(1234.5)).toBe('1,234.5')
    expect(i18nFor('tr').fmt.number(1234.5)).toBe('1.234,5')
    expect(i18nFor('tr').fmt.list(['a', 'b', 'c'])).toBe('a, b ve c')
  })
})

describe('the first-run language', () => {
  it('is Turkish when the Windows display language is Turkish, otherwise English', () => {
    expect(languageFromLocales(['tr-TR', 'en-US'])).toBe('tr')
    expect(languageFromLocales(['tr'])).toBe('tr')
    expect(languageFromLocales(['en-US', 'tr-TR'])).toBe('en')
    expect(languageFromLocales(['de-DE'])).toBe('en')
    expect(languageFromLocales(['', 'tr-TR'])).toBe('tr')
    expect(languageFromLocales([])).toBe('en')
    expect(languageFromLocales(['trk'])).toBe('en')
  })
})

describe('the language setting in data.json', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
  })

  it('a new install is written with the language the first run picked', () => {
    expect(createDefaultData(DIR, 'tr').settings.language).toBe('tr')
    expect(createDefaultData(DIR).settings.language).toBe('en')
  })

  it('a file written before languages existed loads unchanged, without a language (the system decides)', () => {
    const d = createDefaultData(DIR)
    const settings: Record<string, unknown> = { ...d.settings }
    delete settings['language']
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-i18n-test-'))
    dirs.push(dir)
    const file = path.join(dir, 'data.json')
    fs.writeFileSync(file, JSON.stringify({ ...d, settings }))
    const before = fs.readFileSync(file)
    const loaded = loadAppData(file)
    if (!loaded) throw new Error('the file did not load')
    expect(loaded.migratedFrom).toBeNull()
    expect(loaded.data.settings.language).toBeUndefined()
    expect(fs.readFileSync(file).equals(before)).toBe(true)
  })

  it('switching is saved through the settings patch; an unknown language is refused at the IPC door', () => {
    expect(applySettingsPatch(createDefaultData(DIR), { language: 'tr' }).settings.language).toBe('tr')
    expect(ipcArgSchemas['settings:update'].safeParse([{ language: 'tr' }]).success).toBe(true)
    expect(ipcArgSchemas['settings:update'].safeParse([{ language: 'de' }]).success).toBe(false)
  })
})

describe('the main process language', () => {
  afterEach(() => setMainLanguage('en'))

  const status: AppStatus = {
    safeMode: false,
    helper: { state: 'connected', message: null, elevated: true, presentMon: null },
    bypass: { state: 'stopped', profileId: null, pid: null, startedAt: null, externalPids: [], autoStartedFor: null, message: null },
    boost: { active: null, last: null, pendingGameId: null },
    gamma: { active: 'off', restoredOnStartup: false, error: null },
    overlay: { visible: false, fps: 'unavailable', fpsNote: '' },
    hotkeys: { overlay: null, gamma: null, crosshair: null },
    crosshair: { visible: false, source: null, presetName: null, gameName: null, displayLabel: null, displayHow: null, error: null },
    runningGames: [],
    dnsSnapshotAt: null,
    lastError: null
  }
  const noop = (): void => undefined
  const actions: TrayActions = { show: noop, startBypass: noop, stopBypass: noop, toggleOverlay: noop, toggleCrosshair: noop, toggleGamma: noop, restoreBoost: noop, quit: noop }

  it('the tray menu is built in the language set last', () => {
    const data = createDefaultData(DIR)
    expect(mainLanguage()).toBe('en')
    expect(buildTrayMenu(status, data, actions).at(-1)?.label).toBe('Quit (restores everything)')
    setMainLanguage('tr')
    expect(mainT('tray.quit')).toBe('Çıkış (her şeyi eski haline getirir)')
    const labels = buildTrayMenu(status, data, actions).map((i) => i.label)
    expect(labels).toContain('Game Control Center uygulamasını aç')
    expect(labels).toContain('Discord profilini başlat')
    expect(bypassLabel(status, data)).toBe('Bypass: kapalı')
  })
})
