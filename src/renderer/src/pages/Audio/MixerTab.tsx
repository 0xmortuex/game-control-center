import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Gamepad2, Plus, RotateCcw, Trash2, Volume2, VolumeX } from 'lucide-react'
import type { MixerApp, MixerRuleEntry, MixerSnapshot, MixerRestoreOutcome } from '../../../../shared/mixer'
import { errorMessage, invoke } from '../../api'
import { Badge, Button, Card, Notice, Spinner } from '../../components/ui'
import { useApp } from '../../state'

// mixer: begin
type Run = <T>(label: string, action: () => Promise<T>, okText?: string) => Promise<T | undefined>

const POLL_MS = 4000

/** One program: a volume slider and a mute button. The change is sent when the slider is let go. */
function AppRow({ app, onSet }: { app: MixerApp; onSet: (exe: string, change: { volume?: number; muted?: boolean }) => void }): ReactNode {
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
          <Badge tone={app.playing ? 'ok' : 'default'}>{app.playing ? 'Playing' : 'Quiet'}</Badge>
          {app.sessions > 1 && <Badge>{app.sessions} streams</Badge>}
          {app.changed && <Badge tone="accent">Changed by this app</Badge>}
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
            aria-label={`Volume of ${app.name}`}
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
          <span className="mixer-pct small">{value}%</span>
          <Button size="small" variant={app.muted ? 'primary' : 'default'} icon={app.muted ? VolumeX : Volume2} onClick={() => onSet(app.exe, { muted: !app.muted })} aria-pressed={app.muted}>
            {app.muted ? 'Muted' : 'Mute'}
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
        {saved.length > 0 ? <Badge tone="ok">Rule on</Badge> : <span className="small muted">No rule: nothing changes when it starts</span>}
      </div>
      {rows.map((r, i) => (
        <div key={r.app} className="mixer-rule-line">
          <span className="mixer-rule-app">{r.app}</span>
          <label className="small">
            Volume{' '}
            <select
              className="input"
              aria-label={`Volume for ${r.app}`}
              value={r.volume === undefined ? '' : String(r.volume)}
              onChange={(e) => {
                const { volume: _v, ...rest } = r
                void _v
                setRows(rows.map((x, j) => (j === i ? (e.target.value === '' ? rest : { ...rest, volume: Number(e.target.value) }) : x)))
              }}
            >
              <option value="">Leave as it is</option>
              {[0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100].map((n) => (
                <option key={n} value={n}>
                  {n}%
                </option>
              ))}
            </select>
          </label>
          <label className="small">
            Mute{' '}
            <select
              className="input"
              aria-label={`Mute for ${r.app}`}
              value={r.mute === undefined ? '' : r.mute ? 'mute' : 'unmute'}
              onChange={(e) => {
                const { mute: _m, ...rest } = r
                void _m
                setRows(rows.map((x, j) => (j === i ? (e.target.value === '' ? rest : { ...rest, mute: e.target.value === 'mute' }) : x)))
              }}
            >
              <option value="">Leave as it is</option>
              <option value="mute">Mute it</option>
              <option value="unmute">Make sure it is not muted</option>
            </select>
          </label>
          <Button size="small" variant="ghost" icon={Trash2} iconOnly aria-label={`Remove ${r.app} from the rule`} onClick={() => setRows(rows.filter((_, j) => j !== i))} />
          {r.volume === undefined && r.mute === undefined && <span className="small muted">Choose a volume or a mute, or remove this line.</span>}
        </div>
      ))}
      <div className="mixer-rule-add">
        <input
          className="input"
          list={listId}
          placeholder="Program name, such as discord.exe"
          aria-label={`Add a program to the rule for ${gameName}`}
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
          Add program
        </Button>
        <Button size="small" variant="primary" disabled={!dirty || rows.some((r) => r.volume === undefined && r.mute === undefined)} onClick={() => onSave(gameId, rows.length === 0 ? null : rows)}>
          Save rule
        </Button>
      </div>
    </div>
  )
}

/** The Audio page's App volumes tab: every app making sound with a slider and mute, and a rule per game. */
export function MixerTab({ run }: { run: Run }): ReactNode {
  const { data } = useApp()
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
    const t = setInterval(() => void refresh(), POLL_MS)
    return () => clearInterval(t)
  }, [refresh])

  if (error !== null && snap === null) {
    return (
      <Notice tone="danger" title="App volumes could not load">
        {error}
      </Notice>
    )
  }
  if (snap === null) return <Spinner label="Reading the apps that make sound" />

  const set = (exe: string, change: { volume?: number; muted?: boolean }): void => {
    void run('App volume', () => invoke('mixer:setApp', { exe, ...change })).then((s) => {
      if (s) setSnap(s)
      else void refresh()
    })
  }

  return (
    <div className="stack" style={{ gap: 16 }}>
      <p className="small muted" style={{ margin: 0 }}>
        Each app that is making sound, with its own volume. This only moves an app's own slider, the same one Windows' Volume Mixer has: your main volume, your playback device and the Windows system
        sounds are never touched. Nothing changes by itself: a game changes volumes only if you make a rule for it below.
      </p>
      {snap.safeMode && (
        <Notice tone="info" title="Safe mode">
          The list is read from Windows, but no volume is changed while safe mode is on (unless a test file stands in for Windows).
        </Notice>
      )}
      {!snap.supported && (
        <Notice tone="warn" title="Not available on this PC">
          {snap.problem} Nothing was changed.
        </Notice>
      )}
      {snap.supported && snap.problem !== null && (
        <Notice tone="danger" title="App volumes are paused">
          {snap.problem}
        </Notice>
      )}
      {error !== null && (
        <Notice tone="warn" title="Could not refresh the list">
          {error}
        </Notice>
      )}
      {snap.activeGames.length > 0 && (
        <Notice tone="info" title="A game rule is in effect">
          {snap.activeGames.join(', ')} changed some volumes. They go back exactly as they were when the game closes, when this app quits, or at the next start if it crashed.
        </Notice>
      )}

      {snap.supported && (
        <Card
          title="Apps making sound"
          icon={Volume2}
          actions={
            <Button
              size="small"
              icon={RotateCcw}
              disabled={snap.changedCount === 0}
              onClick={() =>
                void run('Restore my volumes', () => invoke('mixer:restoreAll'), 'Volumes put back').then((r) => {
                  if (r) {
                    setLast(r)
                    setSnap(r.snapshot)
                  }
                })
              }
            >
              Restore my volumes{snap.changedCount > 0 ? ` (${snap.changedCount})` : ''}
            </Button>
          }
        >
          {snap.apps.length === 0 ? (
            <p className="small muted" style={{ margin: 0 }}>
              No app has an open audio stream right now. Start some music or a call and it appears here.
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
              Put back {last.restored} app{last.restored === 1 ? '' : 's'}
              {last.gone > 0 ? `; ${last.gone} had already closed` : ''}
              {last.problems.length > 0 ? `. Could not put back: ${last.problems.join('; ')}` : '.'}
            </p>
          )}
        </Card>
      )}

      <Card title="A rule per game" icon={Gamepad2}>
        <p className="small muted" style={{ marginTop: 0 }}>
          Choose what happens to other apps while a game runs, for example Discord at 60% and the browser muted. It is applied when GCC sees the game start, apps that open later get it too,
          and every volume goes back exactly as it was when the game exits. Every change is also listed in History.
        </p>
        {data.games.length === 0 ? (
          <p className="small muted" style={{ margin: 0 }}>
            You have no games yet. Add a game on the Games page, then make its rule here.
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
                  onSave={(id, entries) => void run('Save the volume rule', () => invoke('mixer:saveRule', { gameId: id, entries })).then((s) => s && setSnap(s))}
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
