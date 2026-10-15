// health: begin (the "Hardware health" part of the Doctor page)
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { HeartPulse, RefreshCw } from 'lucide-react'
import { HEALTH_GROUP_LABELS, HEALTH_GROUPS, HEALTH_VERDICT_LABELS, type HealthItem, type HealthReport, type HealthVerdict } from '../../../shared/health'
import { errorMessage, invoke } from '../api'
import { AsyncButton, Badge, Card, Notice, Spinner } from './ui'

const TONE: Record<HealthVerdict, 'ok' | 'warn' | 'danger' | 'default'> = { ok: 'ok', watch: 'warn', act: 'danger', unavailable: 'default' }

function Row({ item }: { item: HealthItem }): ReactNode {
  return (
    <li className={`doctor-row health-row ${item.verdict}`}>
      <div className="doctor-status">
        <Badge tone={TONE[item.verdict]}>{HEALTH_VERDICT_LABELS[item.verdict]}</Badge>
      </div>
      <div className="doctor-text">
        <strong>{item.title}</strong>
        <span className="small">{item.reading}</span>
        {item.verdict !== 'ok' && (
          <span className="small">
            <em>What it means for games:</em> {item.meaning}
          </span>
        )}
        {item.todo && (
          <span className="small doctor-todo">
            <em>What you can do:</em> {item.todo}
          </span>
        )}
        {item.needsAdmin && <span className="small muted">Some readings need administrator rights, so they are missing here.</span>}
      </div>
    </li>
  )
}

export function HealthPanel(): ReactNode {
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
    <Card title="Hardware health" icon={HeartPulse}>
      <p className="small muted">
        Early warnings about things that make games crash or stutter: drive health, wear and free space, hardware errors and unexpected shutdowns in the Windows log (last 30 days), graphics driver resets and battery wear. It only reads, at most once a day, and never fixes anything.
      </p>
      <div className="btn-row">
        <AsyncButton icon={RefreshCw} onRun={() => load('doctor:healthRefresh')}>
          Read again
        </AsyncButton>
      </div>
      {error && (
        <Notice tone="danger" title="The hardware health could not be read">
          {error}
        </Notice>
      )}
      {!report && !error && <Spinner label="Reading the hardware health" />}
      {report && (
        <div className="stack">
          <div className="row doctor-summary">
            <Badge tone="ok">{counts.ok} OK</Badge>
            <Badge tone="warn">{counts.watch} to watch</Badge>
            <Badge tone="danger">{counts.act} to act on soon</Badge>
            <Badge>{counts.unavailable} not available</Badge>
            <span className="small muted">
              {report.at ? `Read ${new Date(report.at).toLocaleString()}` : 'Not read yet'} - {report.daysKept} daily reading{report.daysKept === 1 ? '' : 's'} kept
              {report.source === 'fixture' ? ' - test data (safe mode)' : ''}
            </span>
          </div>
          {report.throttled && <Notice tone="info">{report.throttled}</Notice>}
          {report.fileProblem && (
            <Notice tone="warn" title="The trend file could not be used">
              {report.fileProblem}
            </Notice>
          )}
          {report.notes.length > 0 && (
            <Notice tone="warn" title="Some readings failed">
              <ul className="doctor-list">
                {report.notes.map((n) => (
                  <li key={n}>{n}</li>
                ))}
              </ul>
            </Notice>
          )}
          {report.trend.length > 0 && (
            <Notice tone="info" title="What changed over time">
              <ul className="doctor-list">
                {report.trend.map((n) => (
                  <li key={n}>{n}</li>
                ))}
              </ul>
            </Notice>
          )}
          {grouped.map(({ group, items }) => (
            <div key={group}>
              <h4 className="health-group">{HEALTH_GROUP_LABELS[group]}</h4>
              <ul className="doctor-list" aria-label={HEALTH_GROUP_LABELS[group]}>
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
