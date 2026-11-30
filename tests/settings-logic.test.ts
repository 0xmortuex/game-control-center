import { describe, expect, it } from 'vitest'
import { hotkeyConflict, normalizeZapretDir, zapretDirProblem } from '../src/renderer/src/pages/settings-logic'
import { createDefaultData } from '../src/main/store'
import { settingsSchema } from '../src/shared/schemas'
import { i18nFor } from '../src/shared/i18n'

const { t } = i18nFor('en')

describe('zapretDirProblem', () => {
  it('accepts drive paths, paths with spaces and non-Latin letters, and network shares', () => {
    for (const ok of ['C:\\zapret-v72.10', 'C:\\Program Files\\Za pret', 'D:/tools/zapret', 'C:\\zapret-\u0442\u0435\u0441\u0442', '\\\\nas\\share\\zapret']) {
      expect(zapretDirProblem(ok, t), ok).toBeNull()
    }
  })

  it('explains an empty field, a bare drive, a relative path and shell characters', () => {
    expect(zapretDirProblem('', t)).toContain('Enter the folder')
    expect(zapretDirProblem('   ', t)).toContain('Enter the folder')
    expect(zapretDirProblem('C:', t)).toContain('full path')
    expect(zapretDirProblem('..\\zapret', t)).toContain('full path')
    expect(zapretDirProblem('zapret', t)).toContain('full path')
    expect(zapretDirProblem('C:\\za*pret', t)).toContain('cannot contain')
  })

  it('rejects a path past the 260 characters the settings file accepts, with the length in the sentence', () => {
    const long = 'C:\\' + 'a'.repeat(300)
    expect(zapretDirProblem(long, t)).toContain('303 characters')
    expect(settingsSchema.shape.zapretDir.safeParse(long).success).toBe(false)
  })

  it('strips the quotes Explorer puts around a copied path, and checks what is left', () => {
    expect(normalizeZapretDir('  "C:\\zapret-v72.10"  ')).toBe('C:\\zapret-v72.10')
    expect(zapretDirProblem('"C:\\zapret-v72.10"', t)).toBeNull()
    expect(zapretDirProblem('""', t)).toContain('Enter the folder')
  })

  it('whatever it accepts is accepted by the settings schema', () => {
    for (const ok of ['C:\\zapret-v72.10', '"D:\\tools\\z"', '\\\\nas\\share\\zapret']) {
      expect(zapretDirProblem(ok, t)).toBeNull()
      expect(settingsSchema.shape.zapretDir.safeParse(normalizeZapretDir(ok)).success).toBe(true)
    }
  })
})

describe('hotkeyConflict', () => {
  const settings = createDefaultData().settings

  it('names the hotkey that already uses the combination', () => {
    const gamma = settings.gamma.hotkey
    const msg = hotkeyConflict(settings, 'overlay', gamma, t)
    expect(msg).toContain('Gamma light hotkey')
    expect(hotkeyConflict(settings, 'crosshair', settings.overlay.hotkey, t)).toContain('Overlay hotkey')
  })

  it('is not a conflict with itself or with an unused combination, in any letter case', () => {
    expect(hotkeyConflict(settings, 'overlay', settings.overlay.hotkey, t)).toBeNull()
    expect(hotkeyConflict(settings, 'overlay', 'CommandOrControl+Shift+F9', t)).toBeNull()
    expect(hotkeyConflict(settings, 'overlay', settings.gamma.hotkey.toLowerCase(), t)).not.toBeNull()
  })
})
