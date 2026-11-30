import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Gamepad2, Plus, RotateCcw, Trash2, Volume2, VolumeX } from 'lucide-react'
import type { MixerApp, MixerRuleEntry, MixerSnapshot, MixerRestoreOutcome } from '../../../../shared/mixer'
import { errorMessage, invoke } from '../../api'
import { Badge, Button, Card, Notice, Spinner } from '../../components/ui'
import { useApp } from '../../state'
import { useI18n, useT } from '../../i18n'

// mixer: begin
type Run = <T>(label: string, action: () => Promise<T>, okText?: string) => Promise<T | undefined>

const POLL_MS = 4000

/** One program: a volume slider and a mute button. The change is sent when the slider is let go. */
function AppRow({ app, onSet }: { app: MixerApp; onSet: (exe: string, change: { volume?: number; muted?: boolean }) => void }): ReactNode {
  const { t, fmt } = useI18n()
  const [value, setValue] = useState(app.volume)
  const dragging = useRef(false)
  useEffect(() => {
    if (!dragging.current) setValue(app.volume)
  }, [app.volume])
  const locked = app.protectedReason !== null
  const commit = (): void => {
    dragging.current = false
    if (value !== app.volume) onSet(app.exe, { volume: value })
  }
  const id = `mx-${app.exe}`
  return (
    <div className="mixer-row">
      <div className="mixer-name">
        <strong>{app.name}</strong>
        <span className="small muted"> {app.exe !== 'systemsounds' ? app.exe : ''}</span>
        <span className="mixer-badges">
          <Badge tone={app.playing ? 'ok' : 'default'}>{app.playing ? t('audio.mixer.playing') : t('audio.mixer.quiet')}</Badge>
          {app.sessions > 1 && <Badge>{t('audio.mixer.streams', { count: app.sessions })}</Badge>}
          {app.changed && <Badge tone="accent">{t('audio.mixer.changed')}</Badge>}
        </span>
      </div>
      {locked ? (
        <p className="small muted" style={{ margin: 0 }}>
          {app.protectedReason}
        </p>
      ) : (
        <div className="mixer-controls">
          <input
            id={id}
            type="range"
            min={0}
            max={100}
            step={1}
            value={value}
            aria-label={t('audio.mixer.volumeOf', { app: app.name })}
            onPointerDown={() => {
              dragging.current = true
            }}
            onChange={(e) => setValue(Number(e.target.value))}
            onPointerUp={commit}
            onKeyUp={commit}
            onBlur={() => {
              if (dragging.current) commit()
            }}
          />
          <span className="mixer-pct small">{fmt.percent(value)}</span>
          <Button size="small" variant={app.muted ? 'primary' : 'default'} icon={app.muted ? VolumeX : Volume2} onClick={() => onSet(app.exe, { muted: !app.muted })} aria-pressed={app.muted}>
            {app.muted ? t('audio.mixer.muted') : t('audio.mixer.mute')}
          </Button>
        </div>
      )}
    </div>
  )
}

/** The rule of one game: "when it runs: this app at this volume, that app muted". Saved with the button. */
function RuleEditor({
  gameId,
  gameName,
  saved,
  apps,
  onSave
}: {
  gameId: string
  gameName: string
  saved: MixerRuleEntry[]
  apps: MixerApp[]
  onSave: (gameId: string, entries: MixerRuleEntry[] | null) => void
}): ReactNode {
  const { t, fmt } = useI18n()
  const [rows, setRows] = useState<MixerRuleEntry[]>(saved)
  const [adding, setAdding] = useState('')
  const dirty = JSON.stringify(rows) !== JSON.stringify(saved)
  const listId = `mx-apps-${gameId}`
  const add = (): void => {
    const exe = adding.trim().toLowerCase()
    if (exe === '' || rows.some((r) => r.app === exe)) return
    setRows([...rows, { app: exe, volume: 50 }])
    setAdding('')
  }
  return (
    <div className="mixer-rule">
      <div className="mixer-rule-head">
        <strong>{gameName}</strong>
        {saved.length > 0 ? <Badge tone="ok">{t('audio.mixer.ruleOn')}</Badge> : <span className="small muted">{t('audio.mixer.noRule')}</span>}
      </div>
      {rows.map((r, i) => (
        <div key={r.app} className="mixer-rule-line">
          <span className="mixer-rule-app">{r.app}</span>
          <label className="small">
            {t('audio.mixer.volume')}{' '}
            <select
              className="input"
              aria-label={t('audio.mixer.volumeFor', { app: r.app })}
              value={r.volume === undefined ? '' : String(r.volume)}
              onChange={(e) => {
                const { volume: _v, ...rest } = r
                void _v
                setRows(rows.map((x, j) => (j === i ? (e.target.value === '' ? rest : { ...rest, volume: Number(e.target.value) }) : x)))
              }}
            >
              <option value="">{t('audio.mixer.leave')}</option>
              {[0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100].map((n) => (
                <option key={n} value={n}>
                  {fmt.percent(n)}
                </option>
              ))}
            </select>
          </label>
          <label className="small">
            {t('audio.mixer.muteLabel')}{' '}
            <select
              className="input"
              aria-label={t('audio.mixer.muteFor', { app: r.app })}
              value={r.mute === undefined ? '' : r.mute ? 'mute' : 'unmute'}
              onChange={(e) => {
                const { mute: _m, ...rest } = r
                void _m
                setRows(rows.map((x, j) => (j === i ? (e.target.value === '' ? rest : { ...rest, mute: e.target.value === 'mute' }) : x)))
              }}
            >
              <option value="">{t('audio.mixer.leave')}</option>
              <option value="mute">{t('audio.mixer.muteIt')}</option>
              <option value="unmute">{t('audio.mixer.unmute')}</option>
            </select>
          </label>
          <Button size="small" variant="ghost" icon={Trash2} iconOnly aria-label={t('audio.mixer.removeFromRule', { app: r.app })} onClick={() => setRows(rows.filter((_, j) => j !== i))} />
          {r.volume === undefined && r.mute === undefined && <span className="small muted">{t('audio.mixer.chooseOne')}</span>}
        </div>
      ))}
      <div className="mixer-rule-add">
        <input
          className="input"
          list={listId}
          placeholder={t('audio.mixer.programPlaceholder')}
          aria-label={t('audio.mixer.addTo', { game: gameName })}
          value={adding}
          onChange={(e) => setAdding(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') add()
          }}
        />
        <datalist id={listId}>
          {apps
            .filter((a) => a.protectedReason === null)
            .map((a) => (
              <option key={a.exe} value={a.exe}>
                {a.name}
              </option>
            ))}
        </datalist>
        <Button size="small" icon={Plus} onClick={add} disabled={adding.trim() === ''}>
          {t('audio.mixer.addProgram')}
        </Button>
        <Button size="small" variant="primary" disabled={!dirty || rows.some((r) => r.volume === undefined && r.mute === undefined)} onClick={() => onSave(gameId, rows.length === 0 ? null : rows)}>
          {t('audio.mixer.saveRule')}
        </Button>
      </div>
    </div>
  )
}

/** The Audio page's App volumes tab: every app making sound with a slider and mute, and a rule per game. */
export function MixerTab({ run }: { run: Run }): ReactNode {
  const { data } = useApp()
  const t = useT()
  const [snap, setSnap] = useState<MixerSnapshot | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [last, setLast] = useState<MixerRestoreOutcome | null>(null)
  const busy = useRef(false)

  const refresh = useCallback(async (): Promise<void> => {
    if (busy.current) return
    busy.current = true
    try {
      setSnap(await invoke('mixer:snapshot'))
      setError(null)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      busy.current = false
    }
  }, [])

  useEffect(() => {
    void refresh()
    const timer = setInterval(() => void refresh(), POLL_MS)
    return () => clearInterval(timer)
  }, [refresh])

  if (error !== null && snap === null) {
    return (
      <Notice tone="danger" title={t('audio.mixer.loadError')}>
        {error}
      </Notice>
    )
  }
  if (snap === null) return <Spinner label={t('audio.mixer.loading')} />

  const set = (exe: string, change: { volume?: number; muted?: boolean }): void => {
    void run(t('audio.mixer.setRun'), () => invoke('mixer:setApp', { exe, ...change })).then((s) => {
      if (s) setSnap(s)
      else void refresh()
    })
  }

  return (
    <div className="stack" style={{ gap: 16 }}>
      <p className="small muted" style={{ margin: 0 }}>
        {t('audio.mixer.intro')}
      </p>
      {snap.safeMode && (
        <Notice tone="info" title={t('audio.mixer.safeMode')}>
          {t('audio.mixer.safeModeBody')}
        </Notice>
      )}
      {!snap.supported && (
        <Notice tone="warn" title={t('audio.mixer.unsupported')}>
          {t('audio.mixer.unsupportedBody', { problem: snap.problem ?? '' })}
        </Notice>
      )}
      {snap.supported && snap.problem !== null && (
        <Notice tone="danger" title={t('audio.mixer.paused')}>
          {snap.problem}
        </Notice>
      )}
      {error !== null && (
        <Notice tone="warn" title={t('audio.mixer.refreshError')}>
          {error}
        </Notice>
      )}
      {snap.activeGames.length > 0 && (
        <Notice tone="info" title={t('audio.mixer.ruleActive')}>
          {t('audio.mixer.ruleActiveBody', { games: snap.activeGames.join(', ') })}
        </Notice>
      )}

      {snap.supported && (
        <Card
          title={t('audio.mixer.appsTitle')}
          icon={Volume2}
          actions={
            <Button
              size="small"
              icon={RotateCcw}
              disabled={snap.changedCount === 0}
              onClick={() =>
                void run(t('audio.mixer.restoreRun'), () => invoke('mixer:restoreAll'), t('audio.mixer.restoreDone')).then((r) => {
                  if (r) {
                    setLast(r)
                    setSnap(r.snapshot)
                  }
                })
              }
            >
              {snap.changedCount > 0 ? t('audio.mixer.restoreCount', { count: snap.changedCount }) : t('audio.mixer.restore')}
            </Button>
          }
        >
          {snap.apps.length === 0 ? (
            <p className="small muted" style={{ margin: 0 }}>
              {t('audio.mixer.noApps')}
            </p>
          ) : (
            <div className="stack mixer-list">
              {snap.apps.map((a) => (
                <AppRow key={a.exe} app={a} onSet={set} />
              ))}
            </div>
          )}
          {last !== null && (
            <p className="small muted" style={{ marginBottom: 0 }}>
              {(() => {
                const text = last.gone > 0 ? t('audio.mixer.putBackGone', { count: last.restored, gone: String(last.gone) }) : t('audio.mixer.putBack', { count: last.restored })
                return last.problems.length > 0 ? t('audio.mixer.putBackProblems', { text, problems: last.problems.join('; ') }) : t('audio.mixer.putBackEnd', { text })
              })()}
            </p>
          )}
        </Card>
      )}

      <Card title={t('audio.mixer.ruleTitle')} icon={Gamepad2}>
        <p className="small muted" style={{ marginTop: 0 }}>
          {t('audio.mixer.ruleIntro')}
        </p>
        {data.games.length === 0 ? (
          <p className="small muted" style={{ margin: 0 }}>
            {t('audio.mixer.noGames')}
          </p>
        ) : (
          <div className="stack">
            {data.games.map((g) => (
              <div key={g.id}>
                <RuleEditor
                  gameId={g.id}
                  gameName={g.name}
                  saved={snap.rules[g.id]?.entries ?? []}
                  apps={snap.apps}
                  onSave={(id, entries) => void run(t('audio.mixer.saveRuleRun'), () => invoke('mixer:saveRule', { gameId: id, entries })).then((s) => s && setSnap(s))}
                />
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  )
}
// mixer: end
