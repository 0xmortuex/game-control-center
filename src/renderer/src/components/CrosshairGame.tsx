/**
 * Shared pieces for choosing a crosshair for a game: the picker with its "show when this game
 * runs" switch, and the honest note (anti-cheat, overlay concerns, the rules sentence).
 */
import { useEffect, useState, type ReactNode } from 'react'
import { Crosshair as CrosshairIcon } from 'lucide-react'
import { crosshairName, STOCK_CROSSHAIRS, findCrosshair } from '../../../shared/crosshair-presets'
import { crosshairGameNote, exclusiveFullscreenNote, nativeHelperFor } from '../../../shared/crosshair-native'
import type { GamePreset } from '../../../shared/preset-schema'
import type { GameProfile } from '../../../shared/schemas'
import type { LibrarySnapshot } from '../../../shared/types'
import { errorMessage, invoke } from '../api'
import { useT } from '../i18n'
import { useApp } from '../state'
import { Button, Field, Notice, Switch } from './ui'
import { CrosshairSvg } from './CrosshairSvg'
import { buildLayout } from '../../../shared/crosshair-geometry'
import type { CrosshairSpec } from '../../../shared/schemas'

let snapshot: Promise<LibrarySnapshot> | null = null

/** The shipped game presets, fetched once (they do not change while the app runs). */
function loadSnapshot(): Promise<LibrarySnapshot> {
  snapshot ??= invoke('library:get').catch((err: unknown) => {
    snapshot = null
    throw err
  })
  return snapshot
}

export function useLibraryPreset(presetId: string | null | undefined): { preset: GamePreset | null; loading: boolean; error: string | null } {
  const [state, setState] = useState<{ preset: GamePreset | null; loading: boolean; error: string | null }>({ preset: null, loading: presetId != null, error: null })
  useEffect(() => {
    let alive = true
    if (presetId == null) {
      setState({ preset: null, loading: false, error: null })
      return
    }
    setState((s) => ({ ...s, loading: true }))
    loadSnapshot().then(
      (snap) => alive && setState({ preset: snap.presets.find((p) => p.id === presetId) ?? null, loading: false, error: null }),
      (err: unknown) => alive && setState({ preset: null, loading: false, error: errorMessage(err) })
    )
    return () => {
      alive = false
    }
  }, [presetId])
  return state
}

/** A small thumbnail of a design on a dark tile (so white crosshairs show in both themes). */
export function CrosshairThumb({ spec, size = 48 }: { spec: CrosshairSpec; size?: number }): ReactNode {
  const view = 2 * buildLayout(spec).halfExtent + 6
  return (
    <span className="xh-thumb" style={{ width: size, height: size }} aria-hidden="true">
      <CrosshairSvg spec={spec} viewW={view} viewH={view} unit={Math.min(3, (size - 4) / view)} />
    </span>
  )
}

/** The honest note for a game: anti-cheat, overlay concerns as the research states them, and the rules. */
export function CrosshairNote({ presetId, gameName }: { presetId: string | null | undefined; gameName?: string }): ReactNode {
  const t = useT()
  const { preset, loading, error } = useLibraryPreset(presetId)
  if (loading) return <p className="small muted">{gameName ? t('crosshair.note.reading', { game: gameName }) : t('crosshair.note.readingThis')}</p>
  if (error) return <Notice tone="warn" title={t('crosshair.note.libraryError')}>{error}</Notice>
  const note = crosshairGameNote(preset, t)
  return (
    <div className="xh-note stack tight">
      <p className="small" style={{ margin: 0 }}>
        <strong>{note.antiCheat}</strong>
      </p>
      <p className="small" style={{ margin: 0 }}>
        {note.overlayLine}
      </p>
      {note.dataNote && <p className="small muted" style={{ margin: 0 }}>{t('crosshair.note.research', { note: note.dataNote })}</p>}
      <p className="small muted" style={{ margin: 0 }}>{note.rules}</p>
      <p className="small muted" style={{ margin: 0 }}>{exclusiveFullscreenNote(t)}</p>
    </div>
  )
}

/** The crosshair choice of one game profile. Turning it on is always the owner's click. */
export function CrosshairGameChoice({ game, showNote = true }: { game: GameProfile; showNote?: boolean }): ReactNode {
  const t = useT()
  const { data, run, go } = useApp()
  const choice = game.crosshair ?? null
  const found = choice ? findCrosshair(data.crosshairs, choice.presetId) : null
  const save = (crosshair: GameProfile['crosshair']): void => {
    void run(t('crosshair.game.saveAction'), () => invoke('games:save', { ...game, crosshair }))
  }
  const helper = nativeHelperFor(game.presetId)
  const selectId = `xh-game-${game.id}`
  return (
    <div className="xh-game stack">
      <Field label={t('crosshair.title')} htmlFor={selectId} hint={t('crosshair.game.hint')}>
        <select
          id={selectId}
          className="input"
          value={choice?.presetId ?? ''}
          onChange={(e) => save(e.target.value === '' ? null : { presetId: e.target.value, show: choice?.show ?? false })}
        >
          <option value="">{t('crosshair.game.none')}</option>
          {choice && !found && <option value={choice.presetId}>{t('crosshair.deletedCrosshair')}</option>}
          {data.crosshairs.length > 0 && (
            <optgroup label={t('crosshair.yourCrosshairs')}>
              {data.crosshairs.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </optgroup>
          )}
          <optgroup label={t('crosshair.stockCrosshairs')}>
            {STOCK_CROSSHAIRS.map((c) => (
              <option key={c.id} value={c.id}>
                {crosshairName(c, t)}
              </option>
            ))}
          </optgroup>
        </select>
      </Field>
      {choice && !found && <Notice tone="warn">{t('crosshair.game.deleted')}</Notice>}
      <div className="switch-row">
        <div className="text">
          <span>{t('crosshair.game.showWhen', { game: game.name })}</span>
          <span className="desc">{t('crosshair.game.showWhenDesc')}</span>
        </div>
        <Switch label={t('crosshair.game.switch', { game: game.name })} checked={choice?.show ?? false} disabled={!choice} onChange={(show) => choice && save({ presetId: choice.presetId, show })} />
      </div>
      {showNote && <CrosshairNote presetId={game.presetId} gameName={game.name} />}
      <div className="row">
        <Button size="small" icon={CrosshairIcon} onClick={() => go('crosshair')}>
          {t('crosshair.openPage')}
        </Button>
        {helper !== 'none' && (
          <span className="small muted">{t('crosshair.game.ownSettings')}</span>
        )}
      </div>
    </div>
  )
}
