/**
 * The language of the main process: the tray menu, notifications, dialogs and error messages.
 * app.ts sets it at start and whenever the setting changes (and then tells every window and rebuilds the tray).
 * Main-process code calls `t()` from here at the moment it builds a text, never at import time, so a change
 * of language reaches the next text built. English until app.ts sets it (tests use English).
 */
import { i18nFor, type I18n, type Language, type Translate } from '../shared/i18n'

let active: I18n = i18nFor('en')

export function setMainLanguage(lang: Language): void {
  active = i18nFor(lang)
}

export function mainLanguage(): Language {
  return active.lang
}

/** Translate with the main process's current language. */
export const t: Translate = (key, ...params) => active.t(key, ...params)

/** Numbers and dates in the main process's current language. */
export function fmt(): I18n['fmt'] {
  return active.fmt
}
