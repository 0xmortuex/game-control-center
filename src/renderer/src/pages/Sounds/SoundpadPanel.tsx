import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { ExternalLink, Pause, Play, RefreshCw, Shuffle, SkipBack, SkipForward, Square, Volume2, VolumeX } from 'lucide-react'
import type { SoundpadCommand, SoundpadState } from '../../../../shared/soundpad'
import { errorMessage, invoke } from '../../api'
import { useI18n } from '../../i18n'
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

export function SoundpadPanel({ run }: { run: Run }): ReactNode {
  const { t, fmt } = useI18n()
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
        <Spinner label={t('sounds.sp.asking')} /> <span className="muted">{t('sounds.sp.askingDots')}</span>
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
              {t('sounds.sp.refresh')}
            </AsyncButton>
            {state?.exePath && (
              <Button size="small" icon={ExternalLink} onClick={() => void run(t('sounds.run.openSoundpad'), () => invoke('sounds:soundpadOpen'), t('sounds.sp.starting'))}>
                {t('sounds.sp.open')}
              </Button>
            )}
          </>
        }
      >
        {fatal && (
          <Notice tone="danger" title={t('sounds.sp.bridgeFailed')}>
            {fatal}
          </Notice>
        )}
        {state && (
          <div className="stack" style={{ gap: 10 }}>
            <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
              <Badge tone={TONE[state.connection]}>{t(`sounds.sp.state.${state.connection}`)}</Badge>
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
                {t(state.trial ? 'sounds.sp.connectedInfoTrial' : 'sounds.sp.connectedInfo', { version: state.version ?? '?', rc: state.rcVersion ?? '?' })}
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
          <Card title={t('sounds.sp.control')}>
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              <Button icon={SkipBack} iconOnly aria-label={t('sounds.sp.previous')} onClick={() => act({ op: 'previous' })} />
              <Button icon={state.playStatus === 'PAUSED' ? Play : Pause} aria-label={t('sounds.sp.pauseResume')} onClick={() => act({ op: 'togglePause' })}>
                {state.playStatus === 'PAUSED' ? t('sounds.sp.resume') : t('sounds.sp.pause')}
              </Button>
              <Button icon={Square} aria-label={t('sounds.sp.stop')} onClick={() => act({ op: 'stop' })}>
                {t('sounds.sp.stop')}
              </Button>
              <Button icon={SkipForward} iconOnly aria-label={t('sounds.sp.next')} onClick={() => act({ op: 'next' })} />
              <Button icon={Shuffle} onClick={() => act({ op: 'playRandom', categoryIndex: null, speakers, mic })}>
                {t('sounds.sp.random')}
              </Button>
              <Badge tone={state.playStatus === 'PLAYING' ? 'ok' : 'default'}>{state.playStatus ? t(`sounds.sp.status.${state.playStatus}`) : t('sounds.sp.status.unknown')}</Badge>
              <div className="grow" />
              <Button icon={state.muted ? VolumeX : Volume2} aria-pressed={state.muted ?? false} onClick={() => act({ op: 'toggleMute' })}>
                {state.muted ? t('sounds.sp.unmute') : t('sounds.sp.mute')}
              </Button>
            </div>
            <div className="grid cols-2" style={{ marginTop: 12 }}>
              <div className="field">
                <label htmlFor="sp-vol">{t('sounds.sp.volume', { value: volume === null ? '?' : fmt.percent(volume) })}</label>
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
                <CheckRow label={t('sounds.sp.toSpeakers')} checked={speakers} onChange={setSpeakers} />
                <CheckRow label={t('sounds.sp.toMic')} checked={mic} onChange={setMic} />
              </div>
            </div>
          </Card>

          <Card title={t('sounds.sp.categories', { count: state.categories.length })}>
            {state.categories.length === 0 ? (
              <span className="muted small">{t('sounds.sp.noCategories')}</span>
            ) : (
              <div className="lib-chips">
                {state.categories.map((c) => (
                  <Button key={c.index} size="small" icon={Shuffle} disabled={c.hidden} title={c.hidden ? t('sounds.sp.hidden') : t('sounds.sp.playRandomOf', { name: c.name })} onClick={() => act({ op: 'playRandom', categoryIndex: c.index, speakers, mic })}>
                    {c.name}
                    {c.sounds.length > 0 ? ` (${c.sounds.length})` : ''}
                  </Button>
                ))}
              </div>
            )}
          </Card>

          <Card title={t('sounds.sp.soundsTitle', { count: state.sounds.length })}>
            <input className="input" type="search" role="searchbox" aria-label={t('sounds.sp.filterAria')} placeholder={t('sounds.sp.filterPlaceholder')} value={filter} onChange={(e) => setFilter(e.target.value)} style={{ maxWidth: 320, marginBottom: 10 }} />
            <div className="sp-list" role="list">
              {sounds.slice(0, 300).map((s) => (
                <div key={s.index} className="sp-row" role="listitem">
                  <span className="mono muted sp-index">{s.index}</span>
                  <span className="sp-title">{s.title || s.url}</span>
                  <span className="muted small">{s.artist}</span>
                  <span className="mono small muted">{s.duration}</span>
                  <Button size="small" icon={Play} aria-label={t('sounds.sp.playAria', { title: s.title })} onClick={() => act({ op: 'play', index: s.index, speakers, mic })}>
                    {t('sounds.sp.play')}
                  </Button>
                </div>
              ))}
              {sounds.length > 300 && <span className="small muted">{t('sounds.sp.showingFirst', { count: sounds.length })}</span>}
              {sounds.length === 0 && <span className="small muted">{t('sounds.sp.noMatch')}</span>}
            </div>
          </Card>
        </>
      )}
    </div>
  )
}
