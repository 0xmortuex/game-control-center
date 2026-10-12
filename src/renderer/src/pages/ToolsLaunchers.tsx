import { useEffect, useState, type ReactNode } from 'react'
import { ExternalLink, Wrench } from 'lucide-react'
import type { LauncherInfo } from '../../../shared/tools'
import { errorMessage, invoke } from '../api'
import { useApp } from '../state'
import { AsyncButton, Badge, Card, Notice, Spinner } from '../components/ui'

const SOURCE_LABEL: Record<NonNullable<LauncherInfo['source']>, string> = {
  'fixed-path': 'found in its usual folder',
  registry: 'found through Windows installed programs',
  'start-menu': 'found through a Start menu shortcut'
}

export function LaunchersCard(): ReactNode {
  const { run, info } = useApp()
  const [tools, setTools] = useState<LauncherInfo[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    invoke('tools:launchers').then(setTools, (e: unknown) => setError(errorMessage(e)))
  }, [])
  return (
    <Card title="Your installed tools" icon={Wrench}>
      {error && <Notice tone="danger">{error}</Notice>}
      {!tools && !error && (
        <div className="row">
          <Spinner /> <span className="muted">Looking for installed tools</span>
        </div>
      )}
      {tools && (
        <div className="grid cols-3">
          {tools.map((t) => (
            <div key={t.id} className="tools-launcher">
              <div className="row between">
                <strong>{t.name}</strong>
                {t.installed ? <Badge tone="ok">Installed</Badge> : <Badge>Not installed</Badge>}
              </div>
              <div className="small muted">{t.what}</div>
              {t.installed && t.path ? (
                <div className="small muted mono tools-path" title={t.path}>
                  {t.path}
                  {t.source ? ` (${SOURCE_LABEL[t.source]})` : ''}
                </div>
              ) : (
                <div className="small muted">Not installed. It is made by {t.vendor}.</div>
              )}
              <AsyncButton
                size="small"
                icon={ExternalLink}
                disabled={!t.installed || info.safeMode}
                aria-label={`Open ${t.name}`}
                onRun={() => run(`Open ${t.name}`, () => invoke('tools:launch', t.id))}
              >
                Open {t.name}
              </AsyncButton>
            </div>
          ))}
        </div>
      )}
    </Card>
  )
}
