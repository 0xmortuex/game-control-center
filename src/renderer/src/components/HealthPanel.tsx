// health: begin (the "Hardware health" part of the Doctor page)
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { HeartPulse, RefreshCw } from 'lucide-react'
import { HEALTH_GROUPS, type HealthItem, type HealthReport, type HealthVerdict } from '../../../shared/health'
import { errorMessage, invoke } from '../api'
import { useI18n, useT } from '../i18n'
import { AsyncButton, Badge, Card, Notice, Spinner } from './ui'

const TONE: Record<HealthVerdict, 'ok' | 'warn' | 'danger' | 'default'> = { ok: 'ok', watch: 'warn', act: 'danger', unavailable: 'default' }

function Row({ item }: { item: HealthItem }): ReactNode {
  const t = useT()
  return (
    <li className={`doctor-row health-row ${item.verdict}`}>
      <div className="doctor-status">
        <Badge tone={TONE[item.verdict]}>{t(`doctor.health.verdict.${item.verdict}`)}</Badge>
      </div>
      <div className="doctor-text">
        <strong>{item.title}</strong>
        <span className="small">{item.reading}</span>
        {item.verdict !== 'ok' && (
          <span className="small">
            <em>{t('doctor.health.meaning')}</em> {item.meaning}
          </span>
        )}
        {item.todo && (
          <span className="small doctor-todo">
            <em>{t('doctor.health.todo')}</em> {item.todo}
          </span>
        )}
        {item.needsAdmin && <span className="small muted">{t('doctor.health.needsAdmin')}</span>}
      </div>
    </li>
  )
}

export function HealthPanel(): ReactNode {
  const { t, fmt } = useI18n()
  const [report, setReport] = useState<HealthReport | null>(null)
  const [error, setError] = useState<string | null>(null)
  const started = useRef(false)

  const load = useCallback(async (channel: 'doctor:health' | 'doctor:healthRefresh') => {
    try {
      setReport(await invoke(channel))
      setError(null)
    } catch (e) {
      setError(errorMessage(e))
    }
  }, [])

  useEffect(() => {
    if (started.current) return
    started.current = true
    void load('doctor:health')
  }, [load])

  const grouped = HEALTH_GROUPS.map((g) => ({ group: g, items: report?.items.filter((i) => i.group === g) ?? [] })).filter((g) => g.items.length > 0)
  const counts = { ok: 0, watch: 0, act: 0, unavailable: 0 }
  for (const i of report?.items ?? []) counts[i.verdict] += 1

  return (
    <Card title={t('doctor.health.title')} icon={HeartPulse}>
      <p className="small muted">{t('doctor.health.intro')}</p>
      <div className="btn-row">
        <AsyncButton icon={RefreshCw} onRun={() => load('doctor:healthRefresh')}>
          {t('doctor.health.readAgain')}
        </AsyncButton>
      </div>
      {error && (
        <Notice tone="danger" title={t('doctor.health.couldNotRead')}>
          {error}
        </Notice>
      )}
      {!report && !error && <Spinner label={t('doctor.health.reading')} />}
      {report && (
        <div className="stack">
          <div className="row doctor-summary">
            <Badge tone="ok">{t('doctor.health.countOk', { count: counts.ok })}</Badge>
            <Badge tone="warn">{t('doctor.health.countWatch', { count: counts.watch })}</Badge>
            <Badge tone="danger">{t('doctor.health.countAct', { count: counts.act })}</Badge>
            <Badge>{t('doctor.health.countUnavailable', { count: counts.unavailable })}</Badge>
            <span className="small muted">
              {report.at
                ? t('doctor.health.readAt', { at: fmt.date(new Date(report.at), { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) })
                : t('doctor.health.notRead')}{' '}
              - {t('doctor.health.daysKept', { count: report.daysKept })}
              {report.source === 'fixture' ? ` - ${t('doctor.health.fixture')}` : ''}
            </span>
          </div>
          {report.throttled && <Notice tone="info">{report.throttled}</Notice>}
          {report.fileProblem && (
            <Notice tone="warn" title={t('doctor.health.fileProblem')}>
              {report.fileProblem}
            </Notice>
          )}
          {report.notes.length > 0 && (
            <Notice tone="warn" title={t('doctor.health.someFailed')}>
              <ul className="doctor-list">
                {report.notes.map((n) => (
                  <li key={n}>{n}</li>
                ))}
              </ul>
            </Notice>
          )}
          {report.trend.length > 0 && (
            <Notice tone="info" title={t('doctor.health.trend')}>
              <ul className="doctor-list">
                {report.trend.map((n) => (
                  <li key={n}>{n}</li>
                ))}
              </ul>
            </Notice>
          )}
          {grouped.map(({ group, items }) => (
            <div key={group}>
              <h4 className="health-group">{t(`doctor.health.group.${group}`)}</h4>
              <ul className="doctor-list" aria-label={t(`doctor.health.group.${group}`)}>
                {items.map((i) => (
                  <Row key={i.id} item={i} />
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}
    </Card>
  )
}
// health: end
