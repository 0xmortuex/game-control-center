// setup: begin
/**
 * The Boost page's "Setup checks": setup mistakes that cost more FPS than any tweak (refresh rate,
 * RAM speed, memory integrity, games on a hard disk). Read-only; a fix button only opens one
 * Windows Settings page through library:openSettingsPage (which also refuses in safe mode).
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { ExternalLink, ListChecks, RefreshCw } from 'lucide-react'
import type { SetupCheck, SetupChecksReport, SetupVerdict } from '../../../shared/setup-checks'
import { errorMessage, invoke } from '../api'
import { useI18n, useT } from '../i18n'
import { useApp } from '../state'
import { AsyncButton, Badge, Card, Notice, Spinner } from './ui'
import '../pages/doctor.css'

const TONE: Record<SetupVerdict, 'ok' | 'warn' | 'default'> = { ok: 'ok', problem: 'warn', unknown: 'default' }

function Row({ check }: { check: SetupCheck }): ReactNode {
  const t = useT()
  const { run } = useApp()
  const uri = check.settingsUri
  return (
    <li className={`doctor-row ${check.status}`}>
      <div className="doctor-status">
        <Badge tone={TONE[check.verdict]}>{t(`boost.setup.card.${check.verdict}`)}</Badge>
      </div>
      <div className="doctor-text">
        <strong>{check.title}</strong>
        <span className="small">{check.detail}</span>
        {check.todo && <span className="small doctor-todo">{t('boost.setup.card.howToFix', { todo: check.todo })}</span>}
        {uri && (
          <div className="btn-row">
            <AsyncButton size="small" icon={ExternalLink} onRun={() => run(t('boost.setup.card.openRun'), () => invoke('library:openSettingsPage', uri))}>
              {t('boost.setup.card.open')}
            </AsyncButton>
          </div>
        )}
      </div>
    </li>
  )
}

export function SetupChecksCard(): ReactNode {
  const { t, fmt } = useI18n()
  const [report, setReport] = useState<SetupChecksReport | null>(null)
  const [error, setError] = useState<string | null>(null)
  const started = useRef(false)

  const load = useCallback(async (channel: 'setup:checks' | 'setup:checksRefresh') => {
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
    void load('setup:checks')
  }, [load])

  return (
    <Card
      title={t('boost.setup.card.title')}
      icon={ListChecks}
      actions={
        <AsyncButton size="small" icon={RefreshCw} onRun={() => load('setup:checksRefresh')}>
          {t('boost.setup.card.refresh')}
        </AsyncButton>
      }
    >
      <div className="stack">
        <p className="small muted" style={{ margin: 0 }}>
          {t('boost.setup.card.intro')}
        </p>
        {error !== null && <Notice tone="danger">{t('boost.setup.unreadable', { error })}</Notice>}
        {report === null && error === null && <Spinner label={t('boost.setup.card.reading')} />}
        {report && (
          <>
            <ul className="doctor-list" aria-label={t('boost.setup.card.title')}>
              {report.checks.map((c) => (
                <Row key={c.id} check={c} />
              ))}
            </ul>
            <p className="small muted" style={{ margin: 0 }}>
              {t('boost.setup.card.checkedAt', { time: fmt.time(new Date(report.at), { hour: '2-digit', minute: '2-digit', second: '2-digit' }) })}
            </p>
          </>
        )}
      </div>
    </Card>
  )
}
// setup: end
