import { i18nFor, isLanguage, type Translate } from '../../shared/i18n'

/**
 * The translator of this window. errorMessage() is called from code without React context, so it reads the
 * language <I18nProvider> writes on <html lang>; outside a window (unit tests) there is no document: English.
 */
function pageT(): Translate {
  // Also compiled for the main process (tsconfig.node has no DOM types), hence the narrow shape.
  const doc = (globalThis as { document?: { documentElement: { lang: string } } }).document
  const lang = doc === undefined ? 'en' : doc.documentElement.lang
  return i18nFor(isLanguage(lang) ? lang : 'en').t
}

/** Electron wraps errors as "Error invoking remote method 'x': Error: message"; keep the message. */
export function errorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  const msg = raw.replace(/^Error invoking remote method '[^']+': (?:\w*Error: )?/, '')
  // The main process names the channel and the argument path ("invalid arguments for games:save: 0.name Too big: ...").
  // The person did not choose a channel; say which field and what is wrong with it.
  const bad = /^invalid arguments for [\w:.-]+: (?:\d+(?:\.|(?=\s|$)))?(\S*) ?(.*)$/s.exec(msg)
  if (bad) {
    const t = pageT()
    const field = bad[1] ?? ''
    const problem = bad[2] ?? ''
    if (field) return t('errors.valueRejectedField', { field, problem })
    return problem ? t('errors.valueRejectedProblem', { problem }) : t('errors.valueRejected')
  }
  return msg
}
