import { useState, type ReactNode } from 'react'
import { Stethoscope } from 'lucide-react'
import type { DoctorCheck, NetDoctorReport, DoctorSeverity } from '../../../../shared/netq'
import { invoke } from '../../api'
import { AsyncButton, Badge, Button, Card, Notice } from '../../components/ui'
import { useApp } from '../../state'
import './netq.css'

const CHECK_TONE: Record<DoctorCheck['status'], 'ok' | 'warn' | 'danger' | 'default'> = { pass: 'ok', warn: 'warn', fail: 'danger', unknown: 'default' }
const CHECK_LABEL: Record<DoctorCheck['status'], string> = { pass: 'OK', warn: 'Check', fail: 'Failed', unknown: 'Unknown' }
const NOTICE_TONE: Record<DoctorSeverity, 'danger' | 'warn' | 'info' | 'ok'> = { problem: 'danger', warning: 'warn', info: 'info', ok: 'ok' }

export function DoctorTab({ onOpenDns }: { onOpenDns: () => void }): ReactNode {
  const { run } = useApp()
  const [report, setReport] = useState<NetDoctorReport | null>(null)

  return (
    <div className="stack">
      <Card title="Network doctor" icon={Stethoscope}>
        <div className="stack">
          <p className="muted small" style={{ margin: 0 }}>
            Reads, never changes: it finds your router, pings it five times, tries a TCP connection to a neutral internet host, looks up five names with the DNS servers this PC uses, and fetches one neutral page over HTTPS. Then it explains what looks wrong, most important first. It applies nothing; you decide.
          </p>
          <div className="btn-row">
            <AsyncButton variant="primary" icon={Stethoscope} onRun={async () => setReport((await run('Network doctor', () => invoke('netq:doctor'))) ?? report)}>
              {report ? 'Check again' : 'Check my connection'}
            </AsyncButton>
            <span className="faint small">Takes about 10 seconds.</span>
          </div>
        </div>
      </Card>
      {report && (
        <>
          <Card title={`Advice (${new Date(report.at).toLocaleTimeString()})`}>
            <div className="stack">
              {report.suggestions.map((s) => (
                <Notice key={s.id} tone={NOTICE_TONE[s.severity]} title={s.title}>
                  {s.detail}
                </Notice>
              ))}
              {report.suggestions.some((s) => s.id.startsWith('dns-')) && (
                <div className="btn-row">
                  <Button size="small" onClick={onOpenDns}>
                    Open the DNS benchmark
                  </Button>
                </div>
              )}
            </div>
          </Card>
          <Card title="What was checked">
            <table className="table" aria-label="Checks">
              <thead>
                <tr>
                  <th>Check</th>
                  <th>Result</th>
                  <th>Detail</th>
                </tr>
              </thead>
              <tbody>
                {report.checks.map((c) => (
                  <tr key={c.id}>
                    <td style={{ fontWeight: 600 }}>{c.title}</td>
                    <td>
                      <Badge tone={CHECK_TONE[c.status]}>{CHECK_LABEL[c.status]}</Badge>
                    </td>
                    <td className="small">{c.detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="faint small" style={{ margin: '8px 0 0' }}>
              A router that ignores ping shows as "Failed" here even though it is fine; the advice above takes that into account. The HTTPS check does not use the Windows proxy setting.
            </p>
          </Card>
        </>
      )}
    </div>
  )
}
