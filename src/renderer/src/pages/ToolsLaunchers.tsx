import { useEffect, useState, type ReactNode } from 'react'
import { ExternalLink, Wrench } from 'lucide-react'
import type { LauncherInfo } from '../../../shared/tools'
import { errorMessage, invoke } from '../api'
import { useApp } from '../state'
import { useT } from '../i18n'
import { AsyncButton, Badge, Card, Notice, Spinner } from '../components/ui'

export function LaunchersCard(): ReactNode {
  const t = useT()
  const { run, info } = useApp()
  const [tools, setTools] = useState<LauncherInfo[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    invoke('tools:launchers').then(setTools, (e: unknown) => setError(errorMessage(e)))
  }, [])
  return (
    <Card title={t('tools.launchers.title')} icon={Wrench}>
      {error && <Notice tone="danger">{error}</Notice>}
      {!tools && !error && (
        <div className="row">
          <Spinner /> <span className="muted">{t('tools.launchers.looking')}</span>
        </div>
      )}
      {tools && (
        <div className="grid cols-3">
          {tools.map((l) => (
            <div key={l.id} className="tools-launcher">
              <div className="row between">
                <strong>{l.name}</strong>
                {l.installed ? <Badge tone="ok">{t('tools.launchers.installed')}</Badge> : <Badge>{t('tools.launchers.notInstalled')}</Badge>}
              </div>
              <div className="small muted">{t(`tools.launcher.${l.id}.what`)}</div>
              {l.installed && l.path ? (
                <div className="small muted mono tools-path" title={l.path}>
                  {l.path}
                  {l.source ? ` (${t(`tools.launchers.source.${l.source}`)})` : ''}
                </div>
              ) : (
                <div className="small muted">{t('tools.launchers.notInstalledBy', { vendor: l.vendor })}</div>
              )}
              <AsyncButton
                size="small"
                icon={ExternalLink}
                disabled={!l.installed || info.safeMode}
                aria-label={t('tools.launchers.open', { name: l.name })}
                onRun={() => run(t('tools.launchers.open', { name: l.name }), () => invoke('tools:launch', l.id))}
              >
                {t('tools.launchers.open', { name: l.name })}
              </AsyncButton>
            </div>
          ))}
        </div>
      )}
    </Card>
  )
}
