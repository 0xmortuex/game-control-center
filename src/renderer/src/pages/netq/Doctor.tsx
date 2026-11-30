import { useState, type ReactNode } from 'react'
import { Stethoscope } from 'lucide-react'
import type { DoctorCheck, NetDoctorReport, DoctorSeverity } from '../../../../shared/netq'
import { invoke } from '../../api'
import { AsyncButton, Badge, Button, Card, Notice } from '../../components/ui'
import { useApp } from '../../state'
import { useI18n } from '../../i18n'
import './netq.css'

const CHECK_TONE: Record<DoctorCheck['status'], 'ok' | 'warn' | 'danger' | 'default'> = { pass: 'ok', warn: 'warn', fail: 'danger', unknown: 'default' }
const NOTICE_TONE: Record<DoctorSeverity, 'danger' | 'warn' | 'info' | 'ok'> = { problem: 'danger', warning: 'warn', info: 'info', ok: 'ok' }

export function DoctorTab({ onOpenDns }: { onOpenDns: () => void }): ReactNode {
  const { run } = useApp()
  const { t, fmt } = useI18n()
  const [report, setReport] = useState<NetDoctorReport | null>(null)

  return (
    <div className="stack">
      <Card title={t('network.doc.title')} icon={Stethoscope}>
        <div className="stack">
          <p className="muted small" style={{ margin: 0 }}>
            {t('network.doc.intro')}
          </p>
          <div className="btn-row">
            <AsyncButton variant="primary" icon={Stethoscope} onRun={async () => setReport((await run(t('network.doc.title'), () => invoke('netq:doctor'))) ?? report)}>
              {report ? t('network.doc.again') : t('network.doc.run')}
            </AsyncButton>
            <span className="faint small">{t('network.doc.duration')}</span>
          </div>
        </div>
      </Card>
      {report && (
        <>
          <Card title={t('network.doc.advice', { time: fmt.time(report.at, { hour: '2-digit', minute: '2-digit', second: '2-digit' }) })}>
            <div className="stack">
              {report.suggestions.map((s) => (
                <Notice key={s.id} tone={NOTICE_TONE[s.severity]} title={s.title}>
                  {s.detail}
                </Notice>
              ))}
              {report.suggestions.some((s) => s.id.startsWith('dns-')) && (
                <div className="btn-row">
                  <Button size="small" onClick={onOpenDns}>
                    {t('network.doc.openBench')}
                  </Button>
                </div>
              )}
            </div>
          </Card>
          <Card title={t('network.doc.checked')}>
            <table className="table" aria-label={t('network.doc.checksAria')}>
              <thead>
                <tr>
                  <th>{t('network.doc.colCheck')}</th>
                  <th>{t('network.doc.colResult')}</th>
                  <th>{t('network.doc.colDetail')}</th>
                </tr>
              </thead>
              <tbody>
                {report.checks.map((c) => (
                  <tr key={c.id}>
                    <td style={{ fontWeight: 600 }}>{c.title}</td>
                    <td>
                      <Badge tone={CHECK_TONE[c.status]}>{t(`network.doc.status.${c.status}`)}</Badge>
                    </td>
                    <td className="small">{c.detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="faint small" style={{ margin: '8px 0 0' }}>
              {t('network.doc.foot')}
            </p>
          </Card>
        </>
      )}
    </div>
  )
}
