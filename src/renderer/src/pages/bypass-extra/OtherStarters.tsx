import { useState, type ReactNode } from 'react'
import { Copy, ScanSearch } from 'lucide-react'
import type { LegacyItem, LegacyReport, ZapretOverview } from '../../../../shared/zapret'
import { invoke } from '../../api'
import { useApp } from '../../state'
import { AsyncButton, Badge, Card, Notice } from '../../components/ui'
import { copyableCommands, legacyHeadline } from './logic'

const KIND_LABEL: Record<LegacyItem['kind'], string> = {
  'scheduled-task': 'Scheduled task',
  'startup-item': 'Startup folder',
  'run-key': 'Run key',
  process: 'Running now'
}

export function OtherStarters({ overview }: { overview: ZapretOverview | null }): ReactNode {
  const { run } = useApp()
  const [report, setReport] = useState<LegacyReport | null>(null)
  const commands = report ? copyableCommands(report.items) : ''

  return (
    <div className="stack">
      <Notice tone="info" title="Read-only: the app never removes these">
        This lists things on your PC that start the same bypass outside the app. Two of them at once start it twice: remove the old ones in Task Scheduler once the app's autostart is on. You run any removal yourself.
      </Notice>
      {overview && overview.goodbyeDpiPids.length > 0 && (
        <Notice tone="warn" title="GoodbyeDPI is running">
          GoodbyeDPI uses the same WinDivert driver as winws (PID {overview.goodbyeDpiPids.join(', ')}). Two WinDivert users fight over the same traffic: stop one of them.
        </Notice>
      )}
      <Card
        title="Other bypass starters on this PC"
        icon={ScanSearch}
        actions={
          <AsyncButton
            variant="primary"
            icon={ScanSearch}
            onRun={() =>
              run('Scan', async () => {
                setReport(await invoke('zapret:legacyScan'))
              })
            }
          >
            {report ? 'Scan again' : 'Scan now'}
          </AsyncButton>
        }
      >
        {!report ? (
          <p className="muted" style={{ margin: 0 }}>
            Looks at scheduled tasks, Startup folders, Run keys and running winws.exe programs. Nothing is changed.
          </p>
        ) : (
          <div className="stack">
            <p style={{ margin: 0 }}>{legacyHeadline(report.items)}</p>
            {report.duplicateWarning && (
              <Notice tone="warn" title="These start the same bypass twice">
                {report.duplicateWarning}
              </Notice>
            )}
            {report.problems.map((p) => (
              <Notice key={p} tone="danger" title="Part of the scan did not run">
                {p}
              </Notice>
            ))}
            {report.items.length > 0 && (
              <table className="table" aria-label="Other bypass starters">
                <thead>
                  <tr>
                    <th>Kind</th>
                    <th>Name and what it runs</th>
                  </tr>
                </thead>
                <tbody>
                  {report.items.map((i) => (
                    <tr key={`${i.kind}-${i.name}`}>
                      <td>
                        <Badge tone={i.ownedByApp ? 'ok' : i.kind === 'process' ? 'accent' : 'warn'}>{KIND_LABEL[i.kind]}</Badge>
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
                  onRun={() => run('Copy', () => invoke('zapret:copyText', commands), 'Commands copied. Paste them into an administrator Command Prompt yourself.')}
                >
                  Copy the removal commands
                </AsyncButton>
                <span className="faint small">Run them in an administrator Command Prompt. The app does not run them.</span>
              </div>
            )}
          </div>
        )}
      </Card>
    </div>
  )
}
