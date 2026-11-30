/**
 * Pre-game forecast: what is likely to go wrong before this game starts, with evidence and a link to
 * the existing page that addresses it. Nothing here changes anything; a link only opens a page.
 * The composition is in src/shared/forecast.ts (unit tested); the main process feeds it cached results.
 */
// forecast: begin
import { useEffect, useState, type ReactNode } from 'react'
import { CircleAlert, CircleCheck, TriangleAlert } from 'lucide-react'
import { levelTitle, type Forecast, type ForecastItem, type ForecastLevel, type ForecastLink } from '../../../shared/forecast'
import { invoke } from '../api'
import { useT } from '../i18n'
import { useApp, type PageId } from '../state'
import { Button } from './ui'
import './forecast.css'

export type ForecastState = { kind: 'loading' } | { kind: 'error'; message: string } | { kind: 'ready'; forecast: Forecast }

/** Reads the forecast when the component appears (the main process answers from a one minute cache). */
export function useForecast(gameId: string): ForecastState {
  const [state, setState] = useState<ForecastState>({ kind: 'loading' })
  useEffect(() => {
    let alive = true
    invoke('forecast:get', gameId).then(
      (forecast) => alive && setState({ kind: 'ready', forecast }),
      (err: unknown) => alive && setState({ kind: 'error', message: err instanceof Error ? err.message : String(err) })
    )
    return () => {
      alive = false
    }
  }, [gameId])
  return state
}

const LEVEL_ICON = { fix: CircleAlert, watch: TriangleAlert, fine: CircleCheck } as const

function Row({ it, gameId, open }: { it: ForecastItem; gameId: string; open: (l: ForecastLink) => void }): ReactNode {
  const Icon = LEVEL_ICON[it.level]
  return (
    <li className="fc-item" data-level={it.level} data-cause={it.cause}>
      <Icon size={18} aria-hidden="true" className="fc-icon" />
      <div className="fc-body">
        <div className="fc-title">{it.title}</div>
        {it.text !== '' && <div className="fc-text">{it.text}</div>}
        {it.evidence.length > 0 && (
          <ul className="fc-evidence">
            {it.evidence.map((e) => (
              <li key={e}>{e}</li>
            ))}
          </ul>
        )}
      </div>
      {it.link && (
        <Button size="small" onClick={() => open(it.link as ForecastLink)} data-testid={`fc-link-${gameId}-${it.cause}`}>
          {it.link.label}
        </Button>
      )}
    </li>
  )
}

export function ForecastView({ gameId, state, onNavigate, showHead = true }: { gameId: string; state: ForecastState; onNavigate?: () => void; showHead?: boolean }): ReactNode {
  const { go } = useApp()
  const t = useT()
  if (state.kind === 'loading') return <p className="fc-note" role="status">{t('games.forecast.reading')}</p>
  if (state.kind === 'error') return <p className="fc-note" role="alert">{t('games.forecast.failed', { error: state.message })}</p>
  const f = state.forecast
  const open = (l: ForecastLink): void => {
    onNavigate?.()
    go(l.page as PageId, l.withGame ? gameId : undefined)
  }
  const levels: ForecastLevel[] = ['fix', 'watch', 'fine']
  return (
    <div className="fc" data-worst={f.worst} aria-label={t('games.forecast.aria', { game: f.gameName })}>
      {showHead && <p className="fc-head">{f.headline}</p>}
      {f.thinNote && <p className="fc-note" data-testid="fc-thin">{f.thinNote}</p>}
      {levels.map((lv) => {
        const rows = f.items.filter((x) => x.level === lv)
        if (rows.length === 0) return null
        return (
          <section key={lv} className="fc-group" data-level={lv}>
            <h4>{levelTitle(lv, t)}</h4>
            <ul>
              {rows.map((it) => (
                <Row key={`${it.cause}:${it.title}`} it={it} gameId={gameId} open={open} />
              ))}
            </ul>
          </section>
        )
      })}
      {f.notChecked.length > 0 && (
        <section className="fc-group" data-level="unknown">
          <h4>{t('games.forecast.notChecked')}</h4>
          <ul className="fc-evidence">
            {f.notChecked.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        </section>
      )}
    </div>
  )
}

/** Loads and shows one game's forecast (Quick find). */
export function ForecastFor({ gameId, onNavigate }: { gameId: string; onNavigate?: () => void }): ReactNode {
  const state = useForecast(gameId)
  return <ForecastView gameId={gameId} state={state} {...(onNavigate ? { onNavigate } : {})} />
}

/** The one-line summary for a collapsed game card or a dashboard row. */
export function ForecastSummary({ state }: { state: ForecastState }): ReactNode {
  const t = useT()
  if (state.kind === 'loading') return <span className="small muted">{t('games.forecast.checking')}</span>
  if (state.kind === 'error') return <span className="small muted">{t('games.forecast.unavailable')}</span>
  const f = state.forecast
  return (
    <span className="small fc-summary" data-worst={f.worst}>
      {f.headline}
    </span>
  )
}
// forecast: end
