import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { ExternalLink, Pause, Play, RefreshCw, Shuffle, SkipBack, SkipForward, Square, Volume2, VolumeX } from 'lucide-react'
import type { SoundpadCommand, SoundpadState } from '../../../../shared/soundpad'
import { errorMessage, invoke } from '../../api'
import { AsyncButton, Badge, Button, Card, CheckRow, Notice, Spinner } from '../../components/ui'

type Run = <T>(label: string, action: () => Promise<T>, okText?: string) => Promise<T | undefined>

const TONE: Record<SoundpadState['connection'], 'ok' | 'warn' | 'danger' | 'default'> = {
  connected: 'ok',
  'not-running': 'warn',
  'not-installed': 'warn',
  'pipe-missing': 'danger',
  'access-denied': 'danger',
  busy: 'warn',
  error: 'danger',
  'safe-mode': 'default'
}

const LABEL: Record<SoundpadState['connection'], string> = {
  connected: 'Connected',
  'not-running': 'Not running',
  'not-installed': 'Not found',
  'pipe-missing': 'Remote control not reachable',
  'access-denied': 'Access denied',
  busy: 'Busy',
  error: 'Problem',
  'safe-mode': 'Safe mode'
}

export function SoundpadPanel({ run }: { run: Run }): ReactNode {
  const [state, setState] = useState<SoundpadState | null>(null)
  const [fatal, setFatal] = useState<string | null>(null)
  const [speakers, setSpeakers] = useState(true)
  const [mic, setMic] = useState(true)
  const [filter, setFilter] = useState('')
  const [volume, setVolume] = useState<number | null>(null)
  const alive = useRef(true)

  const send = useCallback(async (cmd: SoundpadCommand): Promise<SoundpadState | undefined> => {
    try {
      const s = await invoke('sounds:soundpad', cmd)
      if (!alive.current) return undefined
      setState(s)
      setVolume(s.volume)
      setFatal(null)
      return s
    } catch (e) {
      if (alive.current) setFatal(errorMessage(e))
      return undefined
    }
  }, [])

  useEffect(() => {
    alive.current = true
    void send({ op: 'refresh' })
    return () => {
      alive.current = false
    }
  }, [send])

  const act = (cmd: SoundpadCommand): void => {
    void send(cmd)
  }

  if (!state && !fatal) {
    return (
      <div className="row" style={{ gap: 8 }}>
        <Spinner label="Asking Soundpad" /> <span className="muted">Asking Soundpad...</span>
      </div>
    )
  }
  const connected = state?.connection === 'connected'
  const needle = filter.trim().toLowerCase()
  const sounds = (state?.sounds ?? []).filter((s) => needle === '' || s.title.toLowerCase().includes(needle) || s.artist.toLowerCase().includes(needle))

  return (
    <div className="stack" style={{ gap: 16 }}>
      <Card
        title="Soundpad"
        actions={
          <>
            <AsyncButton size="small" icon={RefreshCw} onRun={() => send({ op: 'refresh' })}>
              Refresh
            </AsyncButton>
            {state?.exePath && (
              <Button size="small" icon={ExternalLink} onClick={() => void run('Open Soundpad', () => invoke('sounds:soundpadOpen'), 'Soundpad is starting. Press Refresh in a few seconds.')}>
                Open Soundpad
              </Button>
            )}
          </>
        }
      >
        {fatal && (
          <Notice tone="danger" title="The bridge failed">
            {fatal}
          </Notice>
        )}
        {state && (
          <div className="stack" style={{ gap: 10 }}>
            <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
              <Badge tone={TONE[state.connection]}>{LABEL[state.connection]}</Badge>
              <span>{state.message}</span>
            </div>
            {state.steps.length > 0 && (
              <ol className="small" style={{ margin: 0, paddingLeft: 20 }}>
                {state.steps.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ol>
            )}
            {state.exePath && (
              <span className="small faint mono" style={{ overflowWrap: 'anywhere' }}>
                {state.exePath}
              </span>
            )}
            {connected && (
              <span className="small muted">
                Soundpad {state.version ?? '?'}, remote control {state.rcVersion ?? '?'}
                {state.trial ? ', trial version' : ''}. The connection is opened for each action and closed again, so other tools can use Soundpad too.
              </span>
            )}
            {state.warnings.map((w) => (
              <Notice key={w} tone="warn">
                {w}
              </Notice>
            ))}
          </div>
        )}
      </Card>

      {connected && state && (
        <>
          <Card title="Control">
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              <Button icon={SkipBack} iconOnly aria-label="Previous sound" onClick={() => act({ op: 'previous' })} />
              <Button icon={state.playStatus === 'PAUSED' ? Play : Pause} aria-label="Pause or resume" onClick={() => act({ op: 'togglePause' })}>
                {state.playStatus === 'PAUSED' ? 'Resume' : 'Pause'}
              </Button>
              <Button icon={Square} aria-label="Stop" onClick={() => act({ op: 'stop' })}>
                Stop
              </Button>
              <Button icon={SkipForward} iconOnly aria-label="Next sound" onClick={() => act({ op: 'next' })} />
              <Button icon={Shuffle} onClick={() => act({ op: 'playRandom', categoryIndex: null, speakers, mic })}>
                Random
              </Button>
              <Badge tone={state.playStatus === 'PLAYING' ? 'ok' : 'default'}>{state.playStatus ?? 'unknown'}</Badge>
              <div className="grow" />
              <Button icon={state.muted ? VolumeX : Volume2} aria-pressed={state.muted ?? false} onClick={() => act({ op: 'toggleMute' })}>
                {state.muted ? 'Unmute' : 'Mute'}
              </Button>
            </div>
            <div className="grid cols-2" style={{ marginTop: 12 }}>
              <div className="field">
                <label htmlFor="sp-vol">Soundpad volume {volume ?? '?'}%</label>
                <input
                  id="sp-vol"
                  type="range"
                  min={0}
                  max={100}
                  step={1}
                  value={volume ?? 0}
                  disabled={volume === null}
                  onChange={(e) => setVolume(Number(e.target.value))}
                  onPointerUp={() => volume !== null && act({ op: 'setVolume', volume })}
                  onKeyUp={() => volume !== null && act({ op: 'setVolume', volume })}
                />
              </div>
              <div>
                <CheckRow label="Play to the speakers" checked={speakers} onChange={setSpeakers} />
                <CheckRow label="Play into the microphone" checked={mic} onChange={setMic} />
              </div>
            </div>
          </Card>

          <Card title={`Categories (${state.categories.length})`}>
            {state.categories.length === 0 ? (
              <span className="muted small">Soundpad listed no categories.</span>
            ) : (
              <div className="lib-chips">
                {state.categories.map((c) => (
                  <Button key={c.index} size="small" icon={Shuffle} disabled={c.hidden} title={c.hidden ? 'Hidden in Soundpad' : `Play a random sound of ${c.name}`} onClick={() => act({ op: 'playRandom', categoryIndex: c.index, speakers, mic })}>
                    {c.name}
                    {c.sounds.length > 0 ? ` (${c.sounds.length})` : ''}
                  </Button>
                ))}
              </div>
            )}
          </Card>

          <Card title={`Sounds in Soundpad (${state.sounds.length})`}>
            <input className="input" type="search" role="searchbox" aria-label="Filter Soundpad sounds" placeholder="Filter by title or artist" value={filter} onChange={(e) => setFilter(e.target.value)} style={{ maxWidth: 320, marginBottom: 10 }} />
            <div className="sp-list" role="list">
              {sounds.slice(0, 300).map((s) => (
                <div key={s.index} className="sp-row" role="listitem">
                  <span className="mono muted sp-index">{s.index}</span>
                  <span className="sp-title">{s.title || s.url}</span>
                  <span className="muted small">{s.artist}</span>
                  <span className="mono small muted">{s.duration}</span>
                  <Button size="small" icon={Play} aria-label={`Play ${s.title} in Soundpad`} onClick={() => act({ op: 'play', index: s.index, speakers, mic })}>
                    Play
                  </Button>
                </div>
              ))}
              {sounds.length > 300 && <span className="small muted">Showing the first 300 of {sounds.length}; use the filter.</span>}
              {sounds.length === 0 && <span className="small muted">No sound matches.</span>}
            </div>
          </Card>
        </>
      )}
    </div>
  )
}
