/**
 * The language of a renderer window. Every window's root is wrapped in <I18nProvider>: it asks the main
 * process which language is in use and follows 'i18n:language', so a change in Settings reaches every
 * open window at once. Components read texts with useT() (or useI18n() for numbers and dates too).
 */
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import { i18nFor, languageFromLocales, type I18n, type Translate } from '../../shared/i18n'
import { errorMessage, invoke, on } from './api'

const Ctx = createContext<I18n | null>(null)

export function useI18n(): I18n {
  const v = useContext(Ctx)
  if (!v) throw new Error('useI18n outside I18nProvider')
  return v
}

export function useT(): Translate {
  return useI18n().t
}

/**
 * Children are mounted at once (the overlay and the taskbar bar must not miss the first event the main
 * process pushes), in the system's language: the same guess the main process makes when the setting is
 * absent. The main process's answer follows within one IPC round trip.
 *
 * `pushed`: a window that may not call IPC (the overlay and the taskbar bar: only the app window may) does
 * not ask; the main process sends it 'i18n:language' when its page has loaded.
 */
export function I18nProvider({ children, pushed = false }: { children: ReactNode; pushed?: boolean }): ReactNode {
  const [value, setValue] = useState<I18n>(() => i18nFor(languageFromLocales(navigator.languages)))
  const [fatal, setFatal] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    // An event that arrives before the answer is newer: it wins.
    let changed = false
    const off = on('i18n:language', (lang) => {
      changed = true
      setValue(i18nFor(lang))
    })
    if (!pushed) {
      invoke('i18n:get').then(
        (lang) => {
          if (live && !changed) setValue(i18nFor(lang))
        },
        (err: unknown) => {
          if (live) setFatal(errorMessage(err))
        }
      )
    }
    return () => {
      live = false
      off()
    }
  }, [pushed])

  useEffect(() => {
    document.documentElement.lang = value.lang
  }, [value])

  if (fatal) {
    // The language could not be read, so this line stays in English.
    return (
      <div role="alert" style={{ padding: 40 }}>
        Could not read the language setting: {fatal}
      </div>
    )
  }
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}
