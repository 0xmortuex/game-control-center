import type { ReactNode } from 'react'
import type { Translate } from '../../../shared/i18n'
import type { BypassStatus, HelperStatus } from '../../../shared/types'
import { useT } from '../i18n'
import { Badge } from './ui'

export function BypassBadge({ s }: { s: BypassStatus }): ReactNode {
  const t = useT()
  switch (s.state) {
    case 'running':
      return (
        <Badge tone="ok" live>
          {t('common.bypass.running')}
        </Badge>
      )
    case 'external':
      return <Badge tone="accent">{t('common.bypass.external')}</Badge>
    case 'starting':
      return <Badge tone="warn">{t('common.bypass.starting')}</Badge>
    case 'stopping':
      return <Badge tone="warn">{t('common.bypass.stopping')}</Badge>
    case 'error':
      return <Badge tone="danger">{t('common.bypass.error')}</Badge>
    case 'stopped':
      return <Badge>{t('common.bypass.stopped')}</Badge>
  }
}

export function helperLabel(h: HelperStatus, t: Translate): string {
  switch (h.state) {
    case 'safe-mode':
      return t('common.helper.safeMode')
    case 'not-installed':
      return t('common.helper.notInstalled')
    case 'installed':
      return t('common.helper.installed')
    case 'starting':
      return t('common.helper.starting')
    case 'connected':
      return t('common.helper.connected')
    case 'error':
      return t('common.helper.error')
  }
}

export function HelperBadge({ h }: { h: HelperStatus }): ReactNode {
  const t = useT()
  const tone = h.state === 'connected' ? 'ok' : h.state === 'error' ? 'danger' : h.state === 'not-installed' ? 'warn' : h.state === 'safe-mode' ? 'accent' : 'default'
  return (
    <Badge tone={tone} live={h.state === 'connected'}>
      {helperLabel(h, t)}
    </Badge>
  )
}
