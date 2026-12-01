import { useState, type ReactNode } from 'react'
import { Copy, ScanSearch } from 'lucide-react'
import type { LegacyReport, ZapretOverview } from '../../../../shared/zapret'
import { invoke } from '../../api'
import { useApp } from '../../state'
import { useT } from '../../i18n'
import { AsyncButton, Badge, Card, Notice } from '../../components/ui'
import { copyableCommands, legacyHeadline } from './logic'

export function OtherStarters({ overview }: { overview: ZapretOverview | null }): ReactNode {
  const { run } = useApp()
  const t = useT()
  const [report, setReport] = useState<LegacyReport | null>(null)
  const commands = report ? copyableCommands(report.items) : ''

  return (
    <div className="stack">
      <Notice tone="info" title={t('bypass.others.readOnlyTitle')}>
        {t('bypass.others.readOnlyText')}
      </Notice>
      {overview && overview.goodbyeDpiPids.length > 0 && (
        <Notice tone="warn" title={t('bypass.others.goodbyeTitle')}>
          {t('bypass.others.goodbyeText', { pids: overview.goodbyeDpiPids.join(', ') })}
        </Notice>
      )}
      <Card
        title={t('bypass.others.title')}
        icon={ScanSearch}
        actions={
          <AsyncButton
            variant="primary"
            icon={ScanSearch}
            onRun={() =>
              run(t('bypass.others.scanRun'), async () => {
                setReport(await invoke('zapret:legacyScan'))
              })
            }
          >
            {report ? t('bypass.others.scanAgain') : t('bypass.others.scanNow')}
          </AsyncButton>
        }
      >
        {!report ? (
          <p className="muted" style={{ margin: 0 }}>
            {t('bypass.others.intro')}
          </p>
        ) : (
          <div className="stack">
            <p style={{ margin: 0 }}>{legacyHeadline(report.items, t)}</p>
            {report.duplicateWarning && (
              <Notice tone="warn" title={t('bypass.others.twiceTitle')}>
                {report.duplicateWarning}
              </Notice>
            )}
            {report.problems.map((p) => (
              <Notice key={p} tone="danger" title={t('bypass.others.partFailed')}>
                {p}
              </Notice>
            ))}
            {report.items.length > 0 && (
              <table className="table" aria-label={t('bypass.others.tableAria')}>
                <thead>
                  <tr>
                    <th>{t('bypass.others.colKind')}</th>
                    <th>{t('bypass.others.colName')}</th>
                  </tr>
                </thead>
                <tbody>
                  {report.items.map((i) => (
                    <tr key={`${i.kind}-${i.name}`}>
                      <td>
                        <Badge tone={i.ownedByApp ? 'ok' : i.kind === 'process' ? 'accent' : 'warn'}>{t(`bypass.others.kind.${i.kind}`)}</Badge>
                      </td>
                      <td>
                        <div>
                          <strong>{i.name}</strong>
                        </div>
                        <div className="mono small" style={{ wordBreak: 'break-all' }}>
                          {i.detail}
                        </div>
                        <div className="faint small">
                          {i.reason} {i.advice}
                        </div>
                        {i.deleteCommand && <div className="mono small">{i.deleteCommand}</div>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {commands !== '' && (
              <div className="btn-row">
                <AsyncButton
                  icon={Copy}
                  onRun={() => run(t('bypass.others.copyRun'), () => invoke('zapret:copyText', commands), t('bypass.others.copied'))}
                >
                  {t('bypass.others.copy')}
                </AsyncButton>
                <span className="faint small">{t('bypass.others.copyNote')}</span>
              </div>
            )}
          </div>
        )}
      </Card>
    </div>
  )
}
