import { useMemo, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { appliedParts, appliedShort, durationText, filterSessions, gameTotals, longestSession, type SessionFilter } from '../../../shared/sessions-logic'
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
import { useI18n } from '../i18n'
import './Sessions.css'

const DAY = 24 * 60 * 60 * 1000

type Period = 'all' | '7' | '30'

const HAS = ['bypass', 'boost', 'gamma', 'crosshair', 'overlay'] as const

function whenIn(locale: string, iso: string): string {
  return new Date(iso).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })
}

const RESTORE_TONE = { clean: 'ok', recovered: 'warn', problems: 'danger' } as const

function RestoreBadge({ s }: { s: SessionRecord }): ReactNode {
  const t = useI18n().t
  return <Badge tone={RESTORE_TONE[s.restore]}>{t(`sessions.restore.${s.restore}`)}</Badge>
}

/** A translated sentence with one value shown in the monospace font (a file path). */
function monoPart(text: string, part: string): ReactNode {
  const i = text.indexOf(part)
  if (part === '' || i < 0) return text
  return (
    <>
      {text.slice(0, i)}
      <span className="mono">{part}</span>
      {text.slice(i + part.length)}
    </>
  )
}

function Detail({ s, onShare }: { s: SessionRecord; onShare: (s: SessionRecord) => void }): ReactNode {
  const { t, locale } = useI18n()
  const when = (iso: string): string => whenIn(locale, iso)
  const parts = appliedParts(t, s.applied)
  return (
    <div className="sessions-detail">
      <dl className="kv">
        <dt>{t('sessions.started')}</dt>
        <dd>{when(s.startedAt)}</dd>
        <dt>{t('sessions.ended')}</dt>
        <dd>
          {when(s.endedAt)}
          {s.endReason === 'app-quit' && ` ${t('sessions.endedAppQuit')}`}
          {s.endReason === 'recovered' && ` ${t('sessions.endedRecovered')}`}
        </dd>
        <dt>{t('sessions.program')}</dt>
        <dd className="mono">{s.exe}</dd>
        <dt>{t('sessions.whatWasOn')}</dt>
        <dd>{parts.length === 0 ? t('sessions.nothingAppliedLong') : parts.join(', ')}</dd>
      </dl>
      <SummaryBlock summary={s.summary} /> {/* extras */}
      {/* bottleneck: begin */}
      <section className="sessions-gap" aria-label={t('sessions.whyLimited')}>
        <h3 style={{ margin: '0 0 8px', fontSize: 15 }}>{t('sessions.whyLimited')}</h3>
        <BottleneckBody session={s} />
      </section>
      {/* bottleneck: end */}
      <LagIncidentList incidents={s.incidents} sessionId={s.id} /> {/* lag (flight: sessionId for export and the neighbourhood) */}
      {/* throttle: begin */}
      <section className="sessions-gap" aria-label={t('sessions.throttling')}>
        <h3 style={{ margin: '0 0 8px', fontSize: 15 }}>{t('sessions.throttling')}</h3>
        <ThrottleBody session={s} />
      </section>
      {/* throttle: end */}
      {/* runcard: begin */}
      <div className="btn-row sessions-gap">
        <Button onClick={() => onShare(s)}>{t('sessions.shareRun')}</Button>
      </div>
      {/* runcard: end */}
      {s.clockWarning && (
        <Notice tone="warn" title={t('sessions.clockTitle')}>
          {t('sessions.clockBody')}
        </Notice>
      )}
      {s.problems.length > 0 && (
        <Notice tone="danger" title={t('sessions.notPutBack')}>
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
  const { t, locale } = useI18n()
  const when = (iso: string): string => whenIn(locale, iso)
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
      setLinkProblem(t('sessions.linkGone'))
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
        <PageHead title={t('sessions.title')} />
        <Notice tone="danger" title={t('sessions.loadError')}>
          {error}
        </Notice>
      </div>
    )
  }
  if (!snapshot) {
    return (
      <div className="page">
        <PageHead title={t('sessions.title')} />
        <Spinner label={t('common.loading')} />
      </div>
    )
  }

  const filtered = gameId !== '' || period !== 'all' || restore !== 'all' || has !== ''

  return (
    <div className="page">
      <PageHead
        title={t('sessions.title')}
        sub={t('sessions.sub')}
        actions={
          <>
            <AsyncButton
              disabled={snapshot.sessions.length === 0}
              onRun={async () => {
                const path = await run(t('sessions.exportRun'), () => invoke('sessions:export'))
                if (path) setExported(path)
              }}
            >
              {t('sessions.exportCsv')}
            </AsyncButton>
            <Button variant="danger" disabled={snapshot.sessions.length === 0} onClick={() => setConfirmClear(true)}>
              {t('sessions.clearHistory')}
            </Button>
          </>
        }
      />

      {snapshot.loadError && (
        <div className="sessions-gap">
          <Notice tone="danger" title={t('sessions.brokenTitle')}>
            {snapshot.loadError}
            <div className="btn-row" style={{ marginTop: 10 }}>
              <AsyncButton onRun={() => run(t('sessions.historyRun'), async () => setSnapshot(await invoke('sessions:resetBroken')), t('sessions.freshDone'))}>
                {t('sessions.keepCopy')}
              </AsyncButton>
            </div>
          </Notice>
        </div>
      )}

      {exported && (
        <div className="sessions-gap">
          <Notice tone="ok" title={t('sessions.saved')}>
            {monoPart(t('sessions.savedBody', { path: exported }), exported)}
          </Notice>
        </div>
      )}

      {snapshot.active.length > 0 && (
        <div className="sessions-gap">
          <Card title={t('sessions.playingNow')}>
            <ul className="sessions-list">
              {snapshot.active.map((a) => (
                <li key={a.id}>
                  {t('sessions.playingLine', { game: a.gameName, when: when(a.startedAt), dur: durationText(t, now - Date.parse(a.startedAt)) })}
                  {appliedParts(t, a.applied).length > 0 && <span className="muted"> - {appliedParts(t, a.applied).join(', ')}</span>}
                </li>
              ))}
            </ul>
          </Card>
        </div>
      )}

      <div className="grid cols-2">
        <Card title={t('sessions.timePerGame')}>
          {totals.length === 0 ? (
            <p className="muted small" style={{ margin: 0 }}>
              {t('sessions.nothingYet')}
            </p>
          ) : (
            <table className="table sessions-table">
              <thead>
                <tr>
                  <th scope="col">{t('sessions.colGame')}</th>
                  <th scope="col">{t('sessions.colWeek')}</th>
                  <th scope="col">{t('sessions.colMonth')}</th>
                  <th scope="col">{t('sessions.colLongest')}</th>
                  <th scope="col">{t('sessions.colSessions')}</th>
                </tr>
              </thead>
              <tbody>
                {totals.map((g) => (
                  <tr key={g.gameId}>
                    <th scope="row">{g.gameName}</th>
                    <td>{durationText(t, g.weekMs)}</td>
                    <td>{durationText(t, g.monthMs)}</td>
                    <td>{durationText(t, g.longestMs)}</td>
                    <td>{g.sessions}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <p className="faint small" style={{ margin: '10px 0 0' }}>
            {t('sessions.weekNote', { max: snapshot.max })}
          </p>
        </Card>

        <Card title={t('sessions.longestTitle')}>
          {longest ? (
            <div className="stack tight">
              <div className="sessions-big">{durationText(t, longest.durationMs)}</div>
              <div>
                {longest.gameName} <span className="muted">{t('sessions.longestOn', { when: when(longest.startedAt) })}</span>
              </div>
              <div className="muted small">{t('sessions.inHistory', { n: snapshot.sessions.length })}</div>
            </div>
          ) : (
            <p className="muted small" style={{ margin: 0 }}>
              {t('sessions.noSession')}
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
          <WhatChanged games={totals.map((g) => ({ id: g.gameId, name: g.gameName }))} initialGameId={gameId} refreshKey={`${snapshot.sessions.length}:${snapshot.active.length}`} />
        </div>
      )}
      {/* regress: end */}

      <div className="sessions-gap">
        <Card title={t('sessions.historyTitle')}>
          <div className="sessions-filters">
            <Field label={t('sessions.filterGame')} htmlFor="sess-game">
              <select id="sess-game" className="input" value={gameId} onChange={(e) => setGameId(e.target.value)}>
                <option value="">{t('sessions.allGames')}</option>
                {totals.map((g) => (
                  <option key={g.gameId} value={g.gameId}>
                    {g.gameName}
                  </option>
                ))}
              </select>
            </Field>
            <Field label={t('sessions.filterWhen')} htmlFor="sess-period">
              <select id="sess-period" className="input" value={period} onChange={(e) => setPeriod(e.target.value as Period)}>
                <option value="all">{t('sessions.everything')}</option>
                <option value="7">{t('sessions.last7')}</option>
                <option value="30">{t('sessions.last30')}</option>
              </select>
            </Field>
            <Field label={t('sessions.filterRestore')} htmlFor="sess-restore">
              <select id="sess-restore" className="input" value={restore} onChange={(e) => setRestore(e.target.value as typeof restore)}>
                <option value="all">{t('sessions.any')}</option>
                <option value="clean">{t('sessions.restore.clean')}</option>
                <option value="problems">{t('sessions.problemsOrRecovered')}</option>
              </select>
            </Field>
            <Field label={t('sessions.whatWasOn')} htmlFor="sess-has">
              <select id="sess-has" className="input" value={has} onChange={(e) => setHas(e.target.value as typeof has)}>
                <option value="">{t('sessions.anything')}</option>
                {HAS.map((h) => (
                  <option key={h} value={h}>
                    {t(`sessions.has.${h}`)}
                  </option>
                ))}
              </select>
            </Field>
          </div>

          <p className="muted small" role="status">
            {t('sessions.countLine', { shown: shown.length, total: snapshot.sessions.length, dur: durationText(t, shownMs) })}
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
                  {t('sessions.clearFilters')}
                </button>
              </>
            )}
          </p>

          {shown.length === 0 ? (
            snapshot.sessions.length === 0 ? (
              <EmptyState title={t('sessions.emptyTitle')}>{t('sessions.emptyBody')}</EmptyState>
            ) : (
              <p className="muted small" style={{ margin: 0 }}>
                {t('sessions.noMatch')}
              </p>
            )
          ) : (
            <ul className="sessions-rows">
              {shown.map((s) => {
                const expanded = open === s.id
                const parts = appliedParts(t, s.applied)
                return (
                  <li key={s.id} id={`sess-${s.id}`} className="sessions-row">
                    <button type="button" className="sessions-row-head" aria-expanded={expanded} onClick={() => setOpen(expanded ? null : s.id)}>
                      {expanded ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronRight size={16} aria-hidden="true" />}
                      <span className="sessions-game">{s.gameName}</span>
                      <span className="sessions-when muted small">{when(s.startedAt)}</span>
                      <span className="sessions-dur mono">{durationText(t, s.durationMs)}</span>
                      <span className="sessions-on muted small">{parts.length === 0 ? t('sessions.nothingApplied') : appliedShort(t, s.applied).join(', ')}</span>
                      {s.incidents && s.incidents.length > 0 && <Badge tone="warn">{t('sessions.lagEvents', { count: s.incidents.length })}</Badge>} {/* lag */}
                      <RestoreBadge s={s} />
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
          <Notice tone="warn" title={t('sessions.notFound')}>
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
          title={t('sessions.confirmTitle')}
          onClose={() => setConfirmClear(false)}
          footer={
            <>
              <Button onClick={() => setConfirmClear(false)}>{t('sessions.keepIt')}</Button>
              <AsyncButton
                variant="danger"
                onRun={() =>
                  run(t('sessions.clearHistory'), async () => {
                    setSnapshot(await invoke('sessions:clear'))
                    setConfirmClear(false)
                    setOpen(null)
                  })
                }
              >
                {t('sessions.deleteN', { n: snapshot.sessions.length })}
              </AsyncButton>
            </>
          }
        >
          <p style={{ margin: 0 }}>
            {t('sessions.confirmBody', { n: snapshot.sessions.length })}
          </p>
        </Modal>
      )}
    </div>
  )
}
