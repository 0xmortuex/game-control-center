import type { ReactNode } from 'react'
import { Activity, Gamepad2, Gauge, Rocket, ShieldCheck, SunMedium, TriangleAlert, Wrench } from 'lucide-react'
import { invoke } from '../api'
import { useApp, useNow } from '../state'
import { useNetworkSamples } from '../hooks'
import { AsyncButton, Badge, Button, Card, LatencyGraph, Notice, PageHead, Switch } from '../components/ui'
import { BypassBadge, HelperBadge } from '../components/status'
import { QuickStrip } from '../components/QuickStrip' // quick: the strip
import { formatUptime, ms, pretty } from '../format'

export function Dashboard(): ReactNode {
  const { data, status, go, run, info } = useApp()
  const now = useNow()
  const { targets } = useNetworkSamples()
  const b = status.bypass
  const profileName = data.bypassProfiles.find((p) => p.id === b.profileId)?.name
  const firstProfile = data.bypassProfiles[0]

  return (
    <div className="page">
      <PageHead title="Dashboard" sub="Everything at a glance. Changes the app makes are undone when a game exits or when you quit from the tray." />

      {info.safeMode && (
        <div style={{ marginBottom: 16 }}>
          <Notice tone="info" title="Safe mode is on">
            Nothing on this PC is changed: gamma, boost and the admin helper only log what they would do.
          </Notice>
        </div>
      )}
      {status.lastError && (
        <div style={{ marginBottom: 16 }}>
          <Notice tone="warn" title="Last problem">
            {status.lastError}
          </Notice>
        </div>
      )}

      {/* quick: the strip */}
      <QuickStrip />

      <div className="grid cols-3">
        <Card title="Bypass" icon={ShieldCheck} actions={<BypassBadge s={b} />}>
          <div className="stack">
            {b.state === 'running' && (
              <dl className="kv">
                <dt>Profile</dt>
                <dd>{profileName}</dd>
                <dt>PID</dt>
                <dd className="mono">{b.pid}</dd>
                <dt>Uptime</dt>
                <dd className="mono">{formatUptime(b.startedAt, now)}</dd>
                {b.autoStartedFor && (
                  <>
                    <dt>Started for</dt>
                    <dd>{b.autoStartedFor}</dd>
                  </>
                )}
              </dl>
            )}
            {b.state === 'external' && (
              <p className="muted small" style={{ margin: 0 }}>
                winws.exe (PID {b.externalPids.join(', ')}) was started outside the app, for example by your Zapret task. It is left alone and the app will not start a second one.
              </p>
            )}
            {(b.state === 'stopped' || b.state === 'error') && (
              <p className="muted small" style={{ margin: 0 }}>
                {b.message ?? 'No bypass is running.'}
              </p>
            )}
            <div className="btn-row">
              {b.state === 'running' ? (
                <AsyncButton variant="danger" onRun={() => run('Stop bypass', () => invoke('bypass:stop'))}>
                  Stop
                </AsyncButton>
              ) : (
                firstProfile && (
                  <AsyncButton
                    variant="primary"
                    disabled={b.state === 'external' || b.state === 'starting' || info.safeMode}
                    onRun={() => run('Start bypass', () => invoke('bypass:start', firstProfile.id))}
                  >
                    Start {firstProfile.name}
                  </AsyncButton>
                )
              )}
              <Button variant="ghost" onClick={() => go('bypass')}>
                Profiles and log
              </Button>
            </div>
          </div>
        </Card>

        <Card title="Game boost" icon={Rocket} actions={status.boost.active ? <Badge tone="ok" live>Active</Badge> : <Badge>Idle</Badge>}>
          <div className="stack">
            {status.boost.active ? (
              <p style={{ margin: 0 }}>
                Boosting <strong>{status.boost.active.gameName}</strong>. Everything is restored when it exits.
              </p>
            ) : status.boost.pendingGameId ? (
              <Notice tone="warn" title="A game started">
                Review what the boost will change before it acts.
              </Notice>
            ) : (
              <p className="muted small" style={{ margin: 0 }}>
                {status.boost.last ? `Last: ${status.boost.last.gameName}, ${status.boost.last.errors.length === 0 ? 'restored cleanly' : `${status.boost.last.errors.length} problem(s)`}.` : 'No boost has run yet.'}
              </p>
            )}
            <div className="btn-row">
              {status.boost.active ? (
                <AsyncButton onRun={() => run('Restore', () => invoke('boost:restore'), 'Boost restored')}>Restore now</AsyncButton>
              ) : (
                <Button variant={status.boost.pendingGameId ? 'primary' : 'default'} onClick={() => go('boost', status.boost.pendingGameId ?? undefined)}>
                  {status.boost.pendingGameId ? 'Review boost' : 'Set up boost'}
                </Button>
              )}
            </div>
          </div>
        </Card>

        <Card title="Gamma light" icon={SunMedium} actions={status.gamma.active !== 'off' ? <Badge tone="ok">{status.gamma.active}</Badge> : <Badge>Off</Badge>}>
          <div className="stack">
            {status.gamma.error && <Notice tone="danger">{status.gamma.error}</Notice>}
            {status.gamma.restoredOnStartup && <Notice tone="ok">The screen gamma left over from last time was restored.</Notice>}
            <div className="btn-row">
              {(['off', 'light', 'strong'] as const).map((p) => (
                <AsyncButton key={p} size="small" variant={status.gamma.active === p ? 'primary' : 'default'} onRun={() => run('Gamma', () => invoke('gamma:apply', p))}>
                  {p === 'off' ? 'Off' : p === 'light' ? 'Light' : 'Strong'}
                </AsyncButton>
              ))}
            </div>
            <p className="faint small" style={{ margin: 0 }}>
              Hotkey {pretty(data.settings.gamma.hotkey)}
            </p>
          </div>
        </Card>

        <Card title="Network" icon={Activity} className="span-2" actions={<Button size="small" variant="ghost" onClick={() => go('network')}>Details</Button>}>
          <div className="grid cols-2">
            {targets.slice(0, 2).map((t) => (
              <div key={t.id} className="stack tight">
                <div className="row between">
                  <span className="small muted">{t.label}</span>
                  <span className="mono small">
                    {ms(t.stats.last)} <span className="faint">/ jitter {ms(t.stats.jitter, 1)} / loss {t.stats.lossPercent.toFixed(0)}%</span>
                  </span>
                </div>
                <LatencyGraph samples={t.samples} label={`${t.label} latency`} height={70} />
              </div>
            ))}
          </div>
        </Card>

        <Card title="Overlay" icon={Gauge} actions={<Switch checked={status.overlay.visible} label="Show overlay" onChange={() => void run('Overlay', () => invoke('overlay:toggle'))} />}>
          <p className="muted small" style={{ margin: 0 }}>
            Hotkey {pretty(data.settings.overlay.hotkey)}. FPS: {status.overlay.fps === 'presentmon' ? 'PresentMon' : status.overlay.fpsNote}
          </p>
          {status.hotkeys.overlay && (
            <div style={{ marginTop: 10 }}>
              <Notice tone="warn">{status.hotkeys.overlay}</Notice>
            </div>
          )}
        </Card>

        <Card title="Running games" icon={Gamepad2} className="span-2">
          {status.runningGames.length === 0 ? (
            <p className="muted small" style={{ margin: 0 }}>
              None of your {data.games.length} game{data.games.length === 1 ? '' : 's'} is running. The app checks every 2 seconds.
            </p>
          ) : (
            <div className="list">
              {status.runningGames.map((g) => (
                <div key={g.gameId} className="list-item" style={{ cursor: 'default' }}>
                  <Gamepad2 size={18} aria-hidden="true" />
                  <div className="grow">
                    <div className="title">{g.name}</div>
                    <div className="sub mono">
                      {g.exe} - PID {g.pids.join(', ')}{g.weak ? " - shared program name, matched in the game folder; nothing applied automatically" : ""}
                    </div>
                  </div>
                  <Badge tone="ok" live>
                    Running
                  </Badge>
                </div>
              ))}
            </div>
          )}
        </Card>

        <Card title="Admin helper" icon={Wrench} actions={<HelperBadge h={status.helper} />}>
          <p className="muted small" style={{ margin: 0 }}>
            {status.helper.state === 'not-installed'
              ? 'Needed for the bypass, power plan, priority and DNS. One-time setup with one admin prompt.'
              : (status.helper.message ?? 'Starts on demand and accepts only a fixed list of commands.')}
          </p>
          {status.helper.state === 'not-installed' && (
            <div className="btn-row" style={{ marginTop: 12 }}>
              <Button variant="primary" icon={TriangleAlert} onClick={() => go('settings')}>
                Set up
              </Button>
            </div>
          )}
        </Card>
      </div>
    </div>
  )
}
