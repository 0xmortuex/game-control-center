/**
 * Quick find. Ctrl+K (or the magnifier in the title bar) opens a search over every page and a few
 * everyday actions. It reaches every page in Simple mode as well, including the ones under
 * "More tools". Esc closes it; Up and Down move; Enter runs the highlighted entry.
 */
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { rankPalette, effectiveUiMode, type PaletteEntry } from '../../../shared/friendly'
import { invoke } from '../api'
import { useApp, type PageId } from '../state'
import { NAV, SHOW_PALETTE_EVENT } from './Shell'
import { showTour } from './Tour'
import { NlPanel, type NlView } from './NlPanel'
import { ForecastFor } from './ForecastPanel' // forecast
import './friendly.css'

const PAGE_KEYWORDS: Partial<Record<PageId, string[]>> = {
  dashboard: ['home', 'ready', 'status'],
  games: ['add game', 'profiles'],
  library: ['presets', 'suggestions', 'catalog'],
  bypass: ['zapret', 'winws', 'unblock', 'discord', 'roblox'],
  boost: ['speed', 'close apps', 'priority', 'power plan', 'performance'],
  network: ['ping', 'dns', 'jitter', 'packet loss', 'latency', 'connection'],
  overlay: ['fps', 'frame rate', 'presentmon', 'stats'],
  crosshair: ['aim', 'reticle'],
  gamma: ['brightness', 'dark games', 'contrast'],
  microphone: ['mic', 'voice', 'noise', 'audio', 'input'],
  sounds: ['soundpad', 'clips', 'audio', 'hotkey sounds'],
  tools: ['clean', 'junk', 'disk', 'space', 'memory', 'launchers'],
  doctor: ['check', 'problems', 'backup', 'restore', 'diagnostics', 'fix'],
  sessions: ['history', 'play time', 'crash'],
  battery: ['headset', 'mouse', 'charge', 'charging', 'wireless', 'low battery'], // battery
  settings: ['theme', 'hotkeys', 'admin helper', 'zapret folder', 'simple', 'advanced', 'mode']
}

interface Item extends PaletteEntry {
  run: () => void
  keepOpen?: boolean
}

export function CommandPalette(): ReactNode {
  const { go, run, data } = useApp()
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
    const pages: Item[] = NAV.map((n) => ({ id: `page:${n.id}`, label: n.label, keywords: PAGE_KEYWORDS[n.id] ?? [], group: 'Pages' as const, run: () => go(n.id) }))
    const actions: Item[] = [
      { id: 'act:overlay', label: 'Show or hide the overlay', keywords: ['fps', 'stats'], group: 'Actions', run: () => void run('Overlay', () => invoke('overlay:toggle')) },
      { id: 'act:restore', label: 'Restore after a boost', keywords: ['undo', 'boost'], group: 'Actions', run: () => void run('Restore', () => invoke('boost:restore'), 'Boost restored') },
      { id: 'act:gamma-off', label: 'Gamma light off', keywords: ['brightness'], group: 'Actions', run: () => void run('Gamma', () => invoke('gamma:apply', 'off')) },
      { id: 'act:gamma-light', label: 'Gamma light: light', keywords: ['brightness'], group: 'Actions', run: () => void run('Gamma', () => invoke('gamma:apply', 'light')) },
      { id: 'act:gamma-strong', label: 'Gamma light: strong', keywords: ['brightness'], group: 'Actions', run: () => void run('Gamma', () => invoke('gamma:apply', 'strong')) },
      { id: 'act:tour', label: 'Show the getting-started tour', keywords: ['help', 'guide'], group: 'Actions', run: showTour },
      {
        id: 'act:mode',
        label: mode === 'simple' ? 'Show every page (Advanced mode)' : 'Show only everyday pages (Simple mode)',
        keywords: ['simple', 'advanced', 'mode', 'more tools'],
        group: 'Actions',
        run: () => void run('Mode', () => invoke('settings:update', { uiMode: mode === 'simple' ? 'advanced' : 'simple' }))
      }
    ]
    // forecast: begin (what could go wrong before this game starts; shown in this window, nothing is run)
    const forecasts: Item[] = data.games.map((g) => ({
      id: `fc:${g.id}`,
      label: `Before you play: ${g.name}`,
      keywords: ['forecast', 'ready', 'risk', 'what could go wrong', 'will it run', g.name],
      group: 'Actions' as const,
      keepOpen: true,
      run: () => setFcGame(g.id)
    }))
    // forecast: end
    return [...pages, ...actions, ...forecasts]
  }, [go, run, mode, data.games])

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
    const sentence: Item = { id: 'nl:sentence', label: `Do this: ${query.trim()}`, keywords: [], group: 'Actions', keepOpen: true, run: () => askNl(query.trim()) }
    return words.length >= 3 || base.length === 0 ? [sentence, ...base] : [...base, sentence]
  }, [items, query])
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
      <div className="palette" role="dialog" aria-modal="true" aria-label="Quick find">
        <input
          ref={input}
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={active ? `${listId}-${active.id}` : undefined}
          aria-label="Search pages and actions"
          placeholder="Search, or type a sentence such as: get my PC ready for Valorant"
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
            Reading your sentence...
          </div>
        ) : ranked.length === 0 ? (
          <div className="palette-empty" role="status">
            Nothing matches "{query}". Try a shorter word, such as "ping" or "mic".
          </div>
        ) : (
          <ul role="listbox" id={listId} aria-label="Results">
            {ranked.map((it, i) => (
              <li key={it.id} id={`${listId}-${it.id}`} role="option" aria-selected={i === safeIndex} onMouseEnter={() => setIndex(i)} onClick={() => choose(it)}>
                <span>{it.label}</span>
                <span className="palette-group">{it.group === 'Pages' ? 'Page' : 'Action'}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
