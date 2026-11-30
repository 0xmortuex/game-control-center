import { useEffect, useState, type ReactNode } from 'react'
import { History } from 'lucide-react'
import type { BlackBoxEvents, BlackBoxSnapshot } from '../../../shared/blackbox'
import { describeEvent, kindLabel, LABELLED_KINDS, rangeFor, type RangeChoice } from '../../../shared/blackbox-logic'
import { errorMessage, invoke } from '../api'
import { Badge, Card, EmptyState, Field, Notice, Spinner } from './ui'
import { useI18n } from '../i18n'

/**
 * The Black Box timeline: every recorded event, newest first, one vertical list. A row that points
 * into the session history or the change journal says so and takes you there (the facts stay in
 * those files; the timeline only links to them).
 */
export function BlackBoxTimeline({ refreshKey, onOpenSession, onOpenJournal }: { refreshKey: unknown; onOpenSession: (id: string) => void; onOpenJournal: () => void }): ReactNode {
  const i18n = useI18n()
  const { t, locale } = i18n
  const when = (iso: string): string => new Date(iso).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'medium' })
  const [snap, setSnap] = useState<BlackBoxSnapshot | null>(null)
  const [data, setData] = useState<BlackBoxEvents | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [range, setRange] = useState<RangeChoice>('7')
  const [game, setGame] = useState('')
  const [kind, setKind] = useState('')

  useEffect(() => {
    let alive = true
    const { from, to } = rangeFor(t, range, Date.now())
    Promise.all([invoke('blackbox:get'), invoke('blackbox:events', { from, to, game: game || null, kinds: kind ? [kind] : [], limit: 300 })]).then(
      ([s, e]) => {
        if (!alive) return
        setSnap(s)
        setData(e)
        setError(null)
      },
      (err: unknown) => alive && setError(errorMessage(err))
    )
    return () => {
      alive = false
    }
  }, [t, range, game, kind, refreshKey])

  return (
    <Card title={t('blackbox.tl.title')} icon={History}>
      <p className="muted small" style={{ margin: '0 0 12px' }}>
        {t('blackbox.tl.intro')}
      </p>
      {error && (
        <Notice tone="danger" title={t('blackbox.tl.readError')}>
          {error}
        </Notice>
      )}
      {snap && !snap.settings.enabled && (
        <Notice tone="warn" title={t('blackbox.tl.offTitle')}>
          {t('blackbox.tl.offBody')}
        </Notice>
      )}
      {snap?.writeProblem && (
        <Notice tone="warn" title={t('blackbox.tl.writeProblem')}>
          {snap.writeProblem}
        </Notice>
      )}
      <div className="sessions-filters">
        <Field label={t('blackbox.tl.when')} htmlFor="bb-range">
          <select id="bb-range" className="input" value={range} onChange={(e) => setRange(e.target.value)}>
            <option value="7">{t('blackbox.tl.last7')}</option>
            <option value="30">{t('blackbox.tl.last30')}</option>
            <option value="all">{t('blackbox.tl.everything')}</option>
            {(snap?.days ?? []).slice(0, 30).map((d) => (
              <option key={d} value={d}>
                {t('blackbox.tl.onlyDay', { day: d })}
              </option>
            ))}
          </select>
        </Field>
        <Field label={t('blackbox.tl.game')} htmlFor="bb-game">
          <select id="bb-game" className="input" value={game} onChange={(e) => setGame(e.target.value)}>
            <option value="">{t('blackbox.tl.allGames')}</option>
            {(data?.games ?? []).map((g) => (
              <option key={g} value={g}>
                {g}
              </option>
            ))}
          </select>
        </Field>
        <Field label={t('blackbox.tl.what')} htmlFor="bb-kind">
          <select id="bb-kind" className="input" value={kind} onChange={(e) => setKind(e.target.value)}>
            <option value="">{t('blackbox.tl.everythingKind')}</option>
            {LABELLED_KINDS.map((k) => (
              <option key={k} value={k}>
                {kindLabel(t, k)}
              </option>
            ))}
          </select>
        </Field>
      </div>
      {!data && !error && <Spinner label={t('common.loading')} />}
      {data && data.events.length === 0 && (
        <EmptyState title={t('blackbox.tl.emptyTitle')}>{t('blackbox.tl.emptyBody')}</EmptyState>
      )}
      {data && data.events.length > 0 && (
        <>
          <p className="muted small" role="status">
            {t('blackbox.tl.countLine', {
              n: data.events.length,
              truncated: data.truncated ? t('blackbox.tl.truncated') : '',
              skipped: data.skipped > 0 ? t('blackbox.tl.skipped', { n: data.skipped }) : ''
            })}
          </p>
          <ol className="bb-timeline" aria-label={t('blackbox.tl.listAria')}>
            {data.events.map((e) => {
              const line = describeEvent(i18n, e)
              return (
                <li key={e.id} className={`bb-item bb-${line.tone}`}>
                  <span className="bb-dot" aria-hidden="true" />
                  <div className="bb-body">
                    <div className="bb-head">
                      <span className="bb-title">{line.title}</span>
                      <Badge tone={line.tone === 'default' ? 'default' : line.tone}>{kindLabel(t, e.kind)}</Badge>
                    </div>
                    <div className="muted small">
                      {when(e.t)}
                      {e.src !== 'gcc' ? ` - ${t('blackbox.tl.from', { src: e.src })}` : ''}
                      {line.detail ? ` - ${line.detail}` : ''}
                    </div>
                    {e.ref?.file === 'sessions.json' && (
                      <button type="button" className="btn ghost small" onClick={() => onOpenSession((e.ref as { id: string }).id)}>
                        {t('blackbox.tl.showSession')}
                      </button>
                    )}
                    {e.ref?.file === 'journal.json' && (
                      <button type="button" className="btn ghost small" onClick={onOpenJournal}>
                        {t('blackbox.tl.openJournal')}
                      </button>
                    )}
                  </div>
                </li>
              )
            })}
          </ol>
        </>
      )}
    </Card>
  )
}
