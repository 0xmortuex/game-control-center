/**
 * Offers to get something a feature needs (src/shared/deps.ts): a pinned, verified download (Zapret,
 * VB-Cable) or a button to the official page / Windows Settings (Ollama, speech). Mount it where the
 * page already knows the thing is missing; the card itself never downloads or opens anything without a click.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Download, ExternalLink, HeartHandshake, PackageCheck, RefreshCw, Settings2, ShieldAlert, X } from 'lucide-react'
import { DEPS, idleStatus, type DepId, type DepLink, type DepStatus } from '../../../shared/deps'
import { invoke, on } from '../api'
import { useI18n } from '../i18n'
import { useApp } from '../state'
import { AsyncButton, Button, Card, Notice } from './ui'
import { cardActions, formatSize, phaseText, type CardPlace } from './dependency-logic'

export function DependencyCard({ id, place = 'elsewhere', onStatus }: { id: DepId; place?: CardPlace; onStatus?: (s: DepStatus) => void }): ReactNode {
  const i18n = useI18n()
  const { t } = i18n
  const { run, info, go } = useApp()
  const dep = DEPS[id]
  const [s, setS] = useState<DepStatus>(() => idleStatus(id))
  const onStatusRef = useRef(onStatus)
  onStatusRef.current = onStatus

  useEffect(() => {
    let live = true
    const take = (next: DepStatus): void => {
      if (!live || next.id !== id) return
      setS(next)
      onStatusRef.current?.(next)
    }
    const off = on('deps:state', take)
    void run(dep.name, async () => {
      take(await invoke('deps:status', id))
      // VB-Cable: look for the devices once, so a pending restart (or a cable installed meanwhile) is shown at once.
      if (id === 'vbcable' && !info.safeMode) take(await invoke('deps:recheck', id))
    })
    return () => {
      live = false
      off()
    }
  }, [id, dep.name, run, info.safeMode])

  const blocked = info.safeMode
  const blockedTitle = blocked ? t('deps.safeMode') : undefined
  const act = (label: string, fn: () => Promise<DepStatus | undefined>) => () =>
    run(label, async () => {
      const r = await fn()
      if (r) {
        setS(r)
        onStatusRef.current?.(r)
      }
    })
  const open = (link: DepLink): (() => Promise<unknown>) => act(dep.name, async () => {
      await invoke('deps:open', id, link)
      return undefined
    })

  if (s.phase === 'installed') {
    return <Notice tone="ok" title={t('deps.phase.installed', { name: dep.name })} />
  }

  const actions = cardActions(dep, s, place)
  const line = phaseText(dep, s, place)

  return (
    <Card title={t('deps.card.title', { name: dep.name })} icon={dep.kind === 'download' ? Download : dep.kind === 'open-settings' ? Settings2 : ExternalLink}>
      <div className="stack">
        <p className="small" style={{ margin: 0 }}>
          {t(dep.whyKey)}
        </p>
        {dep.warningKey && (
          <Notice tone="warn" title={dep.name}>
            {t(dep.warningKey)}
          </Notice>
        )}
        <p className="small muted" style={{ margin: 0 }}>
          {t(dep.licenceKey)}
          {dep.id === 'vbcable' && <> {t('deps.vbcable.origin')}</>}
        </p>

        {dep.kind === 'download' ? (
          <div className="small muted">
            <div>
              {t('deps.card.version', { version: dep.version })} · {t('deps.card.download', { size: formatSize(dep.sizeBytes, i18n) })}
              {dep.needsAdmin && <> · {t('deps.card.needsAdmin')}</>}
              {dep.needsReboot && <> · {t('deps.card.needsReboot')}</>}
            </div>
            <div>{t('deps.card.source', { url: dep.url })}</div>
            <div>
              {t('deps.card.pinned')}{' '}
              <span className="mono" style={{ wordBreak: 'break-all' }}>
                {dep.sha256}
              </span>
            </div>
          </div>
        ) : (
          <div className="small muted">
            {dep.approxBytes !== null && <div>{t('deps.card.approx', { size: formatSize(dep.approxBytes, i18n) })}</div>}
            <div>{t(dep.id === 'ollama' ? 'deps.ollama.after' : 'deps.speech.after')}</div>
          </div>
        )}

        {line && (
          <p className="small" style={{ margin: 0 }} aria-live="polite">
            {t(line)}
            {s.phase === 'ready' && dep.id === 'zapret' && <> {t('deps.zapret.reviewHint')}</>}
          </p>
        )}
        {s.phase === 'downloading' && (
          <div className="stack" style={{ gap: 4 }}>
            <progress max={s.totalBytes || 1} value={s.receivedBytes} aria-label={t('deps.phase.downloading')} style={{ width: '100%' }} />
            <span className="small muted">
              {t('deps.card.progress', { received: formatSize(s.receivedBytes, i18n), total: formatSize(s.totalBytes, i18n) })}
            </span>
          </div>
        )}

        {s.error && (
          <Notice tone="danger" title={t('deps.error.title')}>
            <div>{t(`deps.error.${s.error.code}`)}</div>
            {s.error.code === 'quarantined' && dep.id === 'zapret' && <div>{t('deps.zapret.quarantineHelp')}</div>}
            {s.error.detail !== '' && (
              <div className="mono small" style={{ wordBreak: 'break-all' }}>
                {s.error.detail}
              </div>
            )}
          </Notice>
        )}

        <div className="btn-row">
          {actions.includes('download') && (
            <AsyncButton variant="primary" icon={Download} disabled={blocked} title={blockedTitle} onRun={act(dep.name, () => invoke('deps:download', id))}>
              {t('deps.button.download')}
            </AsyncButton>
          )}
          {actions.includes('retry') && (
            <AsyncButton variant="primary" icon={RefreshCw} disabled={blocked} title={blockedTitle} onRun={act(dep.name, () => invoke('deps:download', id))}>
              {t('deps.button.retry')}
            </AsyncButton>
          )}
          {actions.includes('cancel') && (
            <AsyncButton icon={X} onRun={act(dep.name, () => invoke('deps:cancel', id))}>
              {t('deps.button.cancel')}
            </AsyncButton>
          )}
          {actions.includes('runInstaller') && (
            <AsyncButton variant="primary" icon={ShieldAlert} disabled={blocked} title={blockedTitle} onRun={act(dep.name, () => invoke('deps:install', id))}>
              {t('deps.button.runInstaller')}
            </AsyncButton>
          )}
          {actions.includes('recheck') && (
            <AsyncButton icon={RefreshCw} disabled={blocked} title={blockedTitle} onRun={act(dep.name, () => invoke('deps:recheck', id))}>
              {t('deps.button.recheck')}
            </AsyncButton>
          )}
          {actions.includes('reviewImport') && (
            <Button variant="primary" icon={PackageCheck} onClick={() => go('bypass')}>
              {t('deps.button.reviewImport')}
            </Button>
          )}
          {actions.includes('openPage') && (
            <AsyncButton variant="primary" icon={ExternalLink} disabled={blocked} title={blockedTitle} onRun={open('page')}>
              {t('deps.button.openPage')}
            </AsyncButton>
          )}
          {actions.includes('openSettings') && (
            <AsyncButton variant="primary" icon={Settings2} disabled={blocked} title={blockedTitle} onRun={open('page')}>
              {t('deps.button.openSettings')}
            </AsyncButton>
          )}
          {dep.kind === 'download' && (
            <AsyncButton variant="ghost" icon={ExternalLink} disabled={blocked} title={blockedTitle} onRun={open('homepage')}>
              {t('deps.button.homepage')}
            </AsyncButton>
          )}
          {dep.kind === 'download' && dep.donateUrl && (
            <AsyncButton variant="ghost" icon={HeartHandshake} disabled={blocked} title={blockedTitle} onRun={open('donate')}>
              {t('deps.button.donate')}
            </AsyncButton>
          )}
        </div>
      </div>
    </Card>
  )
}
