import { useMemo, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { appliedParts, appliedShort, filterSessions, formatDuration, gameTotals, longestSession, type SessionFilter } from '../../../shared/sessions-logic'
import type { SessionRecord } from '../../../shared/sessions'
import { SummaryBlock } from '../components/SessionSummary' // extras
// bottleneck: begin
import { BottleneckBody } from '../components/BottleneckCard'
// bottleneck: end
import { LagIncidentList } from '../components/LagIncidents' // lag
import { LagSettingsCard } from '../components/LagPanels' // lag
// blackbox: begin
import { BlackBoxTimeline } from '../components/BlackBoxTimeline'
import { requestDoctorHistory } from '../restore-nav'
// blackbox: end
import { ThrottleBody } from '../components/ThrottleCard' // throttle
import { RunCardShare } from '../components/RunCardShare' // runcard
import { RunCardsPanel } from '../components/RunCardsPanel' // runcard
import { PlayDiary } from '../components/PlayDiary' // diary
import { WhatChanged } from '../components/WhatChanged' // regress
import { CulpritLeaderboard } from '../components/CulpritLeaderboard' // leaderboard
import { invoke } from '../api'
import { useLagLive, useSessions } from '../hooks'
import { useApp, useNow } from '../state'
import { AsyncButton, Badge, Button, Card, EmptyState, Field, Modal, Notice, PageHead, Spinner } from '../components/ui'
import './Sessions.css'

const DAY = 24 * 60 * 60 * 1000

type Period = 'all' | '7' | '30'

function when(iso: string): string {
  return new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })
}

function restoreBadge(s: SessionRecord): ReactNode {
  if (s.restore === 'clean') return <Badge tone="ok">Restored cleanly</Badge>
  if (s.restore === 'recovered') return <Badge tone="warn">Recovered after a crash</Badge>
  return <Badge tone="danger">Restore had problems</Badge>
}

function Detail({ s, onShare }: { s: SessionRecord; onShare: (s: SessionRecord) => void }): ReactNode {
  const parts = appliedParts(s.applied)
  return (
    <div className="sessions-detail">
      <dl className="kv">
        <dt>Started</dt>
        <dd>{when(s.startedAt)}</dd>
        <dt>Ended</dt>
        <dd>
          {when(s.endedAt)}
          {s.endReason === 'app-quit' && ' (Ended when Game Control Center was closed)'}
          {s.endReason === 'recovered' && ' (the last time the app saw it running)'}
        </dd>
        <dt>Program</dt>
        <dd className="mono">{s.exe}</dd>
        <dt>What was on</dt>
        <dd>{parts.length === 0 ? 'Nothing was applied for this game.' : parts.join(', ')}</dd>
      </dl>
      <SummaryBlock summary={s.summary} /> {/* extras */}
      {/* bottleneck: begin */}
      <section className="sessions-gap" aria-label="Why is my game limited?">
        <h3 style={{ margin: '0 0 8px', fontSize: 15 }}>Why is my game limited?</h3>
        <BottleneckBody session={s} />
      </section>
      {/* bottleneck: end */}
      <LagIncidentList incidents={s.incidents} sessionId={s.id} /> {/* lag (flight: sessionId for export and the neighbourhood) */}
      {/* throttle: begin */}
      <section className="sessions-gap" aria-label="Throttling">
        <h3 style={{ margin: '0 0 8px', fontSize: 15 }}>Throttling</h3>
        <ThrottleBody session={s} />
      </section>
      {/* throttle: end */}
      {/* runcard: begin */}
      <div className="btn-row sessions-gap">
        <Button onClick={() => onShare(s)}>Share this run</Button>
      </div>
      {/* runcard: end */}
      {s.clockWarning && (
        <Notice tone="warn" title="The PC clock was set back while this ran">
          The length shown is what the app saw before that; the real play time may be longer.
        </Notice>
      )}
      {s.problems.length > 0 && (
        <Notice tone="danger" title="Not everything was put back">
          <ul className="sessions-list">
            {s.problems.map((p, i) => (
              <li key={i}>{p}</li>
            ))}
          </ul>
        </Notice>
      )}
      {s.notes.length > 0 && (
        <ul className="sessions-list muted small">
          {s.notes.map((n, i) => (
            <li key={i}>{n}</li>
          ))}
        </ul>
      )}
    </div>
  )
}

export function SessionsPage(): ReactNode {
  const { run, go } = useApp() // blackbox: go
  const now = useNow(30000)
  const { snapshot, error, setSnapshot } = useSessions()
  const { live: lagLive } = useLagLive() // lag
  const [gameId, setGameId] = useState('')
  const [period, setPeriod] = useState<Period>('all')
  const [restore, setRestore] = useState<NonNullable<SessionFilter['restore']>>('all')
  const [has, setHas] = useState<'' | NonNullable<SessionFilter['has']>>('')
  const [open, setOpen] = useState<string | null>(null)
  const [confirmClear, setConfirmClear] = useState(false)
  const [exported, setExported] = useState<string | null>(null)
  // blackbox: begin (the Timeline links to a session row through its ref)
  const [linkProblem, setLinkProblem] = useState<string | null>(null)
  const showSession = (id: string): void => {
    if (!snapshot?.sessions.some((x) => x.id === id)) {
      setLinkProblem('That session is no longer in the history (it keeps only the most recent ones).')
      return
    }
    setLinkProblem(null)
    setGameId('')
    setPeriod('all')
    setRestore('all')
    setHas('')
    setOpen(id)
    window.setTimeout(() => document.getElementById(`sess-${id}`)?.scrollIntoView({ block: 'center' }), 50)
  }
  // blackbox: end
  const [sharingSession, setSharingSession] = useState<SessionRecord | null>(null) // runcard

  const sessions = snapshot?.sessions
  const totals = useMemo(() => gameTotals(sessions ?? [], now), [sessions, now])
  const longest = useMemo(() => longestSession(sessions ?? []), [sessions])
  const shown = useMemo(() => {
    const filter: SessionFilter = {
      gameId: gameId || null,
      since: period === 'all' ? null : now - Number(period) * DAY,
      restore,
      has: has || null
    }
    return filterSessions(sessions ?? [], filter)
  }, [sessions, gameId, period, restore, has, now])
  const shownMs = shown.reduce((sum, s) => sum + s.durationMs, 0)

  if (error) {
    return (
      <div className="page">
        <PageHead title="Sessions" />
        <Notice tone="danger" title="Could not load the history">
          {error}
        </Notice>
      </div>
    )
  }
  if (!snapshot) {
    return (
      <div className="page">
        <PageHead title="Sessions" />
        <Spinner label="Loading" />
      </div>
    )
  }

  const filtered = gameId !== '' || period !== 'all' || restore !== 'all' || has !== ''

  return (
    <div className="page">
      <PageHead
        title="Sessions"
        sub="Every time one of your games ran: for how long, what the app switched on, and whether it was all put back. Kept on this PC only."
        actions={
          <>
            <AsyncButton
              disabled={snapshot.sessions.length === 0}
              onRun={async () => {
                const path = await run('Export', () => invoke('sessions:export'))
                if (path) setExported(path)
              }}
            >
              Export as CSV
            </AsyncButton>
            <Button variant="danger" disabled={snapshot.sessions.length === 0} onClick={() => setConfirmClear(true)}>
              Clear history
            </Button>
          </>
        }
      />

      {snapshot.loadError && (
        <div className="sessions-gap">
          <Notice tone="danger" title="The history file could not be used">
            {snapshot.loadError}
            <div className="btn-row" style={{ marginTop: 10 }}>
              <AsyncButton onRun={() => run('History', async () => setSnapshot(await invoke('sessions:resetBroken')), 'Started an empty history; the old file was kept as a copy.')}>
                Keep a copy and start fresh
              </AsyncButton>
            </div>
          </Notice>
        </div>
      )}

      {exported && (
        <div className="sessions-gap">
          <Notice tone="ok" title="Saved">
            The history was written to <span className="mono">{exported}</span>.
          </Notice>
        </div>
      )}

      {snapshot.active.length > 0 && (
        <div className="sessions-gap">
          <Card title="Playing now">
            <ul className="sessions-list">
              {snapshot.active.map((a) => (
                <li key={a.id}>
                  <strong>{a.gameName}</strong> since {when(a.startedAt)} ({formatDuration(now - Date.parse(a.startedAt))})
                  {appliedParts(a.applied).length > 0 && <span className="muted"> - {appliedParts(a.applied).join(', ')}</span>}
                </li>
              ))}
            </ul>
          </Card>
        </div>
      )}

      <div className="grid cols-2">
        <Card title="Time per game">
          {totals.length === 0 ? (
            <p className="muted small" style={{ margin: 0 }}>
              Nothing recorded yet. A session is recorded when one of the games on the Games page starts and ends.
            </p>
          ) : (
            <table className="table sessions-table">
              <thead>
                <tr>
                  <th scope="col">Game</th>
                  <th scope="col">This week</th>
                  <th scope="col">This month</th>
                  <th scope="col">Longest</th>
                  <th scope="col">Sessions</th>
                </tr>
              </thead>
              <tbody>
                {totals.map((t) => (
                  <tr key={t.gameId}>
                    <th scope="row">{t.gameName}</th>
                    <td>{formatDuration(t.weekMs)}</td>
                    <td>{formatDuration(t.monthMs)}</td>
                    <td>{formatDuration(t.longestMs)}</td>
                    <td>{t.sessions}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <p className="faint small" style={{ margin: '10px 0 0' }}>
            This week starts on Monday, this month on the 1st (local time). The history keeps the last {snapshot.max} sessions, so older play time is not counted.
          </p>
        </Card>

        <Card title="Longest session">
          {longest ? (
            <div className="stack tight">
              <div className="sessions-big">{formatDuration(longest.durationMs)}</div>
              <div>
                {longest.gameName} <span className="muted">on {when(longest.startedAt)}</span>
              </div>
              <div className="muted small">{snapshot.sessions.length} sessions in the history</div>
            </div>
          ) : (
            <p className="muted small" style={{ margin: 0 }}>
              No session yet.
            </p>
          )}
        </Card>
      </div>

      {/* lag: begin */}
      <div className="sessions-gap">
        <LagSettingsCard settings={snapshot.lag} live={lagLive} incidentCount={snapshot.sessions.reduce((n, s) => n + (s.incidents?.length ?? 0), 0)} />
      </div>
      {/* lag: end */}

      {/* diary: begin */}
      <div className="sessions-gap">
        <PlayDiary sessions={snapshot.sessions} />
      </div>
      {/* diary: end */}

      {/* runcard: begin */}
      <div className="sessions-gap">
        <RunCardsPanel sessions={snapshot.sessions} />
      </div>
      {/* runcard: end */}

      {/* leaderboard: begin */}
      <div className="sessions-gap">
        <CulpritLeaderboard sessions={snapshot.sessions} />
      </div>
      {/* leaderboard: end */}

      {/* regress: begin */}
      {totals.length > 0 && (
        <div className="sessions-gap">
          <WhatChanged games={totals.map((t) => ({ id: t.gameId, name: t.gameName }))} initialGameId={gameId} refreshKey={`${snapshot.sessions.length}:${snapshot.active.length}`} />
        </div>
      )}
      {/* regress: end */}

      <div className="sessions-gap">
        <Card title="History">
          <div className="sessions-filters">
            <Field label="Game" htmlFor="sess-game">
              <select id="sess-game" className="input" value={gameId} onChange={(e) => setGameId(e.target.value)}>
                <option value="">All games</option>
                {totals.map((t) => (
                  <option key={t.gameId} value={t.gameId}>
                    {t.gameName}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="When" htmlFor="sess-period">
              <select id="sess-period" className="input" value={period} onChange={(e) => setPeriod(e.target.value as Period)}>
                <option value="all">Everything kept</option>
                <option value="7">Last 7 days</option>
                <option value="30">Last 30 days</option>
              </select>
            </Field>
            <Field label="Restore" htmlFor="sess-restore">
              <select id="sess-restore" className="input" value={restore} onChange={(e) => setRestore(e.target.value as typeof restore)}>
                <option value="all">Any</option>
                <option value="clean">Restored cleanly</option>
                <option value="problems">Problems or recovered</option>
              </select>
            </Field>
            <Field label="What was on" htmlFor="sess-has">
              <select id="sess-has" className="input" value={has} onChange={(e) => setHas(e.target.value as typeof has)}>
                <option value="">Anything</option>
                <option value="bypass">Bypass</option>
                <option value="boost">Game boost</option>
                <option value="gamma">Gamma light</option>
                <option value="crosshair">Crosshair</option>
                <option value="overlay">Overlay</option>
              </select>
            </Field>
          </div>

          <p className="muted small" role="status">
            {shown.length} of {snapshot.sessions.length} sessions, {formatDuration(shownMs)} in total.
            {filtered && (
              <>
                {' '}
                <button
                  type="button"
                  className="btn ghost small"
                  onClick={() => {
                    setGameId('')
                    setPeriod('all')
                    setRestore('all')
                    setHas('')
                  }}
                >
                  Clear filters
                </button>
              </>
            )}
          </p>

          {shown.length === 0 ? (
            snapshot.sessions.length === 0 ? (
              <EmptyState title="No finished sessions yet.">
                This page keeps a history of your play: how long each game ran and what the app changed and put back. Start one of your games and it will appear here.
              </EmptyState>
            ) : (
              <p className="muted small" style={{ margin: 0 }}>
                No session matches these filters.
              </p>
            )
          ) : (
            <ul className="sessions-rows">
              {shown.map((s) => {
                const expanded = open === s.id
                const parts = appliedParts(s.applied)
                return (
                  <li key={s.id} id={`sess-${s.id}`} className="sessions-row">
                    <button type="button" className="sessions-row-head" aria-expanded={expanded} onClick={() => setOpen(expanded ? null : s.id)}>
                      {expanded ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronRight size={16} aria-hidden="true" />}
                      <span className="sessions-game">{s.gameName}</span>
                      <span className="sessions-when muted small">{when(s.startedAt)}</span>
                      <span className="sessions-dur mono">{formatDuration(s.durationMs)}</span>
                      <span className="sessions-on muted small">{parts.length === 0 ? 'Nothing applied' : appliedShort(s.applied).join(', ')}</span>
                      {s.incidents && s.incidents.length > 0 && <Badge tone="warn">{`${s.incidents.length} lag ${s.incidents.length === 1 ? 'event' : 'events'}`}</Badge>} {/* lag */}
                      {restoreBadge(s)}
                    </button>
                    {expanded && <Detail s={s} onShare={setSharingSession} />}
                  </li>
                )
              })}
            </ul>
          )}
        </Card>
      </div>

      {/* blackbox: begin */}
      <div className="sessions-gap">
        {linkProblem && (
          <Notice tone="warn" title="Session not found">
            {linkProblem}
          </Notice>
        )}
        <BlackBoxTimeline
          refreshKey={`${snapshot.sessions.length}:${snapshot.active.length}`}
          onOpenSession={showSession}
          onOpenJournal={() => {
            requestDoctorHistory()
            go('doctor')
          }}
        />
      </div>
      {/* blackbox: end */}
      {sharingSession && <RunCardShare session={sharingSession} onClose={() => setSharingSession(null)} />} {/* runcard */}

      {confirmClear && (
        <Modal
          title="Clear the play history?"
          onClose={() => setConfirmClear(false)}
          footer={
            <>
              <Button onClick={() => setConfirmClear(false)}>Keep it</Button>
              <AsyncButton
                variant="danger"
                onRun={() =>
                  run('Clear history', async () => {
                    setSnapshot(await invoke('sessions:clear'))
                    setConfirmClear(false)
                    setOpen(null)
                  })
                }
              >
                Delete {snapshot.sessions.length} sessions
              </AsyncButton>
            </>
          }
        >
          <p style={{ margin: 0 }}>
            This deletes all {snapshot.sessions.length} finished sessions from this PC. It cannot be undone. Export them as CSV first if you want a copy. A game that is running now keeps being recorded.
          </p>
        </Modal>
      )}
    </div>
  )
}
