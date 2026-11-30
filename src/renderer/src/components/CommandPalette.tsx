/**
 * Quick find. Ctrl+K (or the magnifier in the title bar) opens a search over every page and a few
 * everyday actions. It reaches every page in Simple mode as well, including the ones under
 * "More tools". Esc closes it; Up and Down move; Enter runs the highlighted entry.
 */
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { rankPalette, effectiveUiMode, type PaletteEntry } from '../../../shared/friendly'
import { invoke } from '../api'
import { i18nFor, type Language, type MessageKey, type Translate } from '../../../shared/i18n'
import { useI18n } from '../i18n'
import { useApp } from '../state'
import { NAV, SHOW_PALETTE_EVENT } from './Shell'
import { showTour } from './Tour'
import { NlPanel, type NlView } from './NlPanel'
import { ForecastFor } from './ForecastPanel' // forecast
import './friendly.css'

/** The `palette.keywords.*` keys: comma-separated search words. */
type KeywordsKey = Extract<MessageKey, `palette.keywords.${string}`>

/** Search words of an entry. In another language the English words find it too ("fps", "dns"). */
function keywordsOf(t: Translate, lang: Language, key: KeywordsKey): string[] {
  const words = (text: string): string[] =>
    text
      .split(',')
      .map((w) => w.trim())
      .filter(Boolean)
  return lang === 'en' ? words(t(key)) : [...words(t(key)), ...words(i18nFor('en').t(key))]
}

interface Item extends PaletteEntry {
  run: () => void
  keepOpen?: boolean
}

export function CommandPalette(): ReactNode {
  const { go, run, data } = useApp()
  const { t, lang } = useI18n()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const [nl, setNl] = useState<NlView | null>(null) // nlcontrol
  const [nlBusy, setNlBusy] = useState(false)
  const [fcGame, setFcGame] = useState<string | null>(null) // forecast: a game whose forecast is shown in place of the list
  const listId = useId()
  const input = useRef<HTMLInputElement>(null)
  const returnTo = useRef<HTMLElement | null>(null)
  const mode = effectiveUiMode(data.settings)

  useEffect(() => {
    const show = (): void => {
      returnTo.current = document.activeElement as HTMLElement | null
      setQuery('')
      setIndex(0)
      setNl(null)
      setFcGame(null) // forecast
      setOpen(true)
    }
    const onKey = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        show()
      }
    }
    window.addEventListener(SHOW_PALETTE_EVENT, show)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener(SHOW_PALETTE_EVENT, show)
      window.removeEventListener('keydown', onKey)
    }
  }, [])

  useEffect(() => {
    if (open) input.current?.focus()
  }, [open])

  // nlcontrol: Esc closes Quick find even when focus is on a plan button or nowhere
  useEffect(() => {
    if (!open) return
    const onEsc = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        setOpen(false)
        returnTo.current?.focus()
      }
    }
    window.addEventListener('keydown', onEsc)
    return () => window.removeEventListener('keydown', onEsc)
  }, [open])

  const close = (): void => {
    setOpen(false)
    returnTo.current?.focus()
  }

  const items = useMemo<Item[]>(() => {
    const kw = (key: KeywordsKey): string[] => keywordsOf(t, lang, key)
    const pages: Item[] = NAV.map((n) => ({ id: `page:${n.id}`, label: t(`shell.nav.${n.id}`), keywords: kw(`palette.keywords.${n.id}`), group: 'Pages' as const, run: () => go(n.id) }))
    const gamma = t('shell.nav.gamma')
    const actions: Item[] = [
      { id: 'act:overlay', label: t('palette.act.overlay'), keywords: kw('palette.keywords.actOverlay'), group: 'Actions', run: () => void run(t('shell.nav.overlay'), () => invoke('overlay:toggle')) },
      { id: 'act:restore', label: t('palette.act.restore'), keywords: kw('palette.keywords.actRestore'), group: 'Actions', run: () => void run(t('palette.run.restore'), () => invoke('boost:restore'), t('palette.act.restoreDone')) },
      { id: 'act:gamma-off', label: t('palette.act.gammaOff'), keywords: kw('palette.keywords.actGamma'), group: 'Actions', run: () => void run(gamma, () => invoke('gamma:apply', 'off')) },
      { id: 'act:gamma-light', label: t('palette.act.gammaLight'), keywords: kw('palette.keywords.actGamma'), group: 'Actions', run: () => void run(gamma, () => invoke('gamma:apply', 'light')) },
      { id: 'act:gamma-strong', label: t('palette.act.gammaStrong'), keywords: kw('palette.keywords.actGamma'), group: 'Actions', run: () => void run(gamma, () => invoke('gamma:apply', 'strong')) },
      { id: 'act:tour', label: t('palette.act.tour'), keywords: kw('palette.keywords.actTour'), group: 'Actions', run: showTour },
      {
        id: 'act:mode',
        label: mode === 'simple' ? t('palette.act.modeAdvanced') : t('palette.act.modeSimple'),
        keywords: kw('palette.keywords.actMode'),
        group: 'Actions',
        run: () => void run(t('palette.run.mode'), () => invoke('settings:update', { uiMode: mode === 'simple' ? 'advanced' : 'simple' }))
      }
    ]
    // forecast: begin (what could go wrong before this game starts; shown in this window, nothing is run)
    const forecasts: Item[] = data.games.map((g) => ({
      id: `fc:${g.id}`,
      label: t('palette.act.forecast', { game: g.name }),
      keywords: [...kw('palette.keywords.actForecast'), g.name],
      group: 'Actions' as const,
      keepOpen: true,
      run: () => setFcGame(g.id)
    }))
    // forecast: end
    return [...pages, ...actions, ...forecasts]
  }, [go, run, mode, data.games, t, lang])

  // nlcontrol: begin (a typed sentence becomes a plan to confirm; nothing runs from here)
  const askNl = (text: string): void => {
    setNlBusy(true)
    invoke('nl:interpret', text)
      .then((result) => setNl({ kind: 'result', result }))
      .catch((err: unknown) => setNl({ kind: 'error', message: err instanceof Error ? err.message : String(err) }))
      .finally(() => setNlBusy(false))
  }
  const ranked = useMemo(() => {
    const base = rankPalette(items, query) as Item[]
    const words = query.trim().split(/\s+/).filter(Boolean)
    if (words.length < 2 || query.trim().length > 300) return base
    const sentence: Item = { id: 'nl:sentence', label: t('palette.act.sentence', { text: query.trim() }), keywords: [], group: 'Actions', keepOpen: true, run: () => askNl(query.trim()) }
    return words.length >= 3 || base.length === 0 ? [sentence, ...base] : [...base, sentence]
  }, [items, query, t])
  // nlcontrol: end
  const safeIndex = Math.min(index, Math.max(0, ranked.length - 1))

  if (!open) return null
  const choose = (it: Item | undefined): void => {
    if (!it) return
    if (it.keepOpen) {
      it.run()
      return
    }
    setOpen(false)
    it.run()
  }
  const active = ranked[safeIndex]

  return (
    <div className="palette-backdrop" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="palette" role="dialog" aria-modal="true" aria-label={t('palette.dialog')}>
        <input
          ref={input}
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={active ? `${listId}-${active.id}` : undefined}
          aria-label={t('palette.searchLabel')}
          placeholder={t('palette.placeholder')}
          value={query}
          onChange={(e) => {
            setNl(null)
            setFcGame(null) // forecast
            setQuery(e.target.value)
            setIndex(0)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault()
              close()
            } else if (e.key === 'ArrowDown') {
              e.preventDefault()
              setIndex(Math.min(ranked.length - 1, safeIndex + 1))
            } else if (e.key === 'ArrowUp') {
              e.preventDefault()
              setIndex(Math.max(0, safeIndex - 1))
            } else if (e.key === 'Enter') {
              e.preventDefault()
              choose(active)
            } else if (e.key === 'Tab') {
              e.preventDefault()
            }
          }}
        />
        {fcGame !== null ? (
          <ForecastFor gameId={fcGame} onNavigate={() => setOpen(false)} />
        ) : nl !== null ? (
          <NlPanel view={nl} onView={setNl} onAsk={askNl} />
        ) : nlBusy ? (
          <div className="palette-empty" role="status">
            {t('palette.reading')}
          </div>
        ) : ranked.length === 0 ? (
          <div className="palette-empty" role="status">
            {t('palette.noMatch', { query })}
          </div>
        ) : (
          <ul role="listbox" id={listId} aria-label={t('palette.results')}>
            {ranked.map((it, i) => (
              <li key={it.id} id={`${listId}-${it.id}`} role="option" aria-selected={i === safeIndex} onMouseEnter={() => setIndex(i)} onClick={() => choose(it)}>
                <span>{it.label}</span>
                <span className="palette-group">{it.group === 'Pages' ? t('palette.groupPage') : t('palette.groupAction')}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
