import { useEffect, useState, type ReactNode } from 'react'
import type { DisplayState } from '../../../shared/extras'
import type { GameProfile } from '../../../shared/schemas'
import { invoke } from '../api'
import { errorMessage } from '../errors'
import { useT } from '../i18n'
import { useApp } from '../state'
import { Field, Notice } from './ui'

/** Per-game "use this refresh rate while playing". Changes only the main display's refresh rate. */
export function GameDisplayChoice({ game }: { game: GameProfile }): ReactNode {
  const { run } = useApp()
  const t = useT()
  const [state, setState] = useState<DisplayState | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    invoke('display:get').then(
      (s) => alive && setState(s),
      (e: unknown) => alive && setError(errorMessage(e))
    )
    return () => {
      alive = false
    }
  }, [])

  if (error) return <Notice tone="warn">{error}</Notice>
  if (!state) return <p className="muted small">{t('games.display.reading')}</p>
  if (state.problem && state.supportedHz.length === 0) return <Notice tone="warn">{state.problem}</Notice>

  const chosen = state.perGame[game.id] ?? null
  const set = async (hz: number | null): Promise<void> => {
    const next = await run(t('games.display.save'), () => invoke('display:setGame', game.id, hz))
    if (next) setState(next)
  }
  const stale = chosen !== null && !state.supportedHz.includes(chosen)
  return (
    <div className="stack tight">
      <Field
        label={t('games.display.label')}
        htmlFor={`gd-${game.id}`}
        hint={t('games.display.hint', { hz: state.current.refreshHz, width: state.current.width, height: state.current.height })}
      >
        <select id={`gd-${game.id}`} className="input" value={chosen === null ? '' : String(chosen)} onChange={(e) => void set(e.target.value === '' ? null : Number(e.target.value))}>
          <option value="">{t('games.display.leave')}</option>
          {state.supportedHz.map((hz) => (
            <option key={hz} value={hz}>
              {t('games.display.hz', { hz })}
            </option>
          ))}
          {stale && <option value={String(chosen)}>{t('games.display.staleOption', { hz: chosen })}</option>}
        </select>
      </Field>
      {stale && <Notice tone="warn">{t('games.display.stale', { hz: chosen })}</Notice>}
      <p className="faint small" style={{ margin: 0 }}>
        {t('games.display.note')}
        {state.safeMode && ` ${t('games.display.safeMode')}`}
      </p>
    </div>
  )
}
