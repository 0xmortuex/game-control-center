import { useEffect, useState, type ReactNode } from 'react'
import type { DisplayState } from '../../../shared/extras'
import type { GameProfile } from '../../../shared/schemas'
import { invoke } from '../api'
import { errorMessage } from '../errors'
import { useApp } from '../state'
import { Field, Notice } from './ui'

/** Per-game "use this refresh rate while playing". Changes only the main display's refresh rate. */
export function GameDisplayChoice({ game }: { game: GameProfile }): ReactNode {
  const { run } = useApp()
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
  if (!state) return <p className="muted small">Reading the display's modes.</p>
  if (state.problem && state.supportedHz.length === 0) return <Notice tone="warn">{state.problem}</Notice>

  const chosen = state.perGame[game.id] ?? null
  const set = async (hz: number | null): Promise<void> => {
    const next = await run('Save refresh rate', () => invoke('display:setGame', game.id, hz))
    if (next) setState(next)
  }
  const stale = chosen !== null && !state.supportedHz.includes(chosen)
  return (
    <div className="stack tight">
      <Field label="Use this refresh rate while playing" htmlFor={`gd-${game.id}`} hint={`The main display is at ${state.current.refreshHz} Hz (${state.current.width}x${state.current.height}) now.`}>
        <select id={`gd-${game.id}`} className="input" value={chosen === null ? '' : String(chosen)} onChange={(e) => void set(e.target.value === '' ? null : Number(e.target.value))}>
          <option value="">Leave the display as it is</option>
          {state.supportedHz.map((hz) => (
            <option key={hz} value={hz}>
              {hz} Hz
            </option>
          ))}
          {stale && <option value={String(chosen)}>{chosen} Hz (not offered now)</option>}
        </select>
      </Field>
      {stale && <Notice tone="warn">The display no longer offers {chosen} Hz at this resolution, so the display is left alone for this game.</Notice>}
      <p className="faint small" style={{ margin: 0 }}>
        Only the refresh rate of the main display changes, and only to a rate it lists. Resolution and colour depth are never touched. The rate it had is put back when the game exits, when the app quits, and at the next start if the app was closed in a crash.
        {state.safeMode && ' Safe mode: nothing is sent to Windows.'}
      </p>
    </div>
  )
}
